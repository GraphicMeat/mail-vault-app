//! Billing's code sign-in: which mail is MailVault's own sign-in mail, where
//! a server keeps its Spam, and whether a mail is the one just asked for.
//! The daemon's watch (`src-daemon/src/signin_watch.rs`) polls with these.

use serde_json::Value;

/// The subject of the sign-in mail in each language it is sent in
/// (website/api/signin-code-email.js; website/__tests__/signin-code-fixture.test.js
/// keeps the two in step).
pub const SIGNIN_SUBJECTS: &[&str] = &[
    "Your MailVault sign-in code",
    "Dein MailVault-Anmeldecode",
    "Votre code de connexion MailVault",
    "Tu código de acceso de MailVault",
    "Il tuo codice di accesso MailVault",
    "MailVaultのログインコード",
    "MailVault 로그인 코드",
    "你的 MailVault 登录验证码",
    "Seu código de acesso do MailVault",
];

/// How long a code works, and so how long the watch looks for it.
pub const CODE_TTL_MS: i64 = 10 * 60 * 1000;
/// A mail clock a little behind ours still counts.
pub const CLOCK_SLACK_MS: i64 = 2 * 60 * 1000;

/// MailVault's sign-in mail, also when a spam filter tagged its subject
/// (`[SPAM] …`, `***SPAM*** …`).
pub fn is_signin_mail(subject: &str) -> bool {
    use unicode_normalization::UnicodeNormalization;
    let subject: String = subject.nfc().collect();
    SIGNIN_SUBJECTS.iter().any(|s| subject.contains(&s.nfc().collect::<String>()))
}

/// A header's time in epoch ms: RFC 3339 or RFC 2822, else 0.
pub fn sent_at_ms(date: &str) -> i64 {
    let date = date.trim();
    chrono::DateTime::parse_from_rfc3339(date)
        .or_else(|_| chrono::DateTime::parse_from_rfc2822(date))
        .map(|d| d.timestamp_millis())
        .unwrap_or(0)
}

/// Sent after the request (a little clock skew allowed) and not dated ahead of now.
pub fn in_window(at_ms: i64, since_ms: i64, now_ms: i64) -> bool {
    at_ms >= since_ms - CLOCK_SLACK_MS && at_ms <= now_ms + CLOCK_SLACK_MS
}

fn spam_named(path: &str) -> bool {
    let last = path.rsplit(['/', '.']).next().unwrap_or("").trim().to_lowercase();
    let squashed: String = last.chars().filter(|c| *c != ' ' && *c != '-').collect();
    matches!(squashed.as_str(), "spam" | "junk" | "junkemail" | "bulkmail")
}

fn walk<'a>(boxes: &'a Value, out: &mut Vec<&'a Value>) {
    for b in boxes.as_array().into_iter().flatten() {
        out.push(b);
        walk(&b["children"], out);
    }
}

/// The Spam folder in an `imap_get_mailboxes` tree: the one marked `\Junk`,
/// else one named like it. Never INBOX.
pub fn junk_path(mailboxes: &Value) -> Option<String> {
    let mut all = Vec::new();
    walk(mailboxes, &mut all);
    let path = |b: &Value| b["path"].as_str().map(str::to_string);
    let selectable = |b: &&&Value| !b["noselect"].as_bool().unwrap_or(false) && b["path"] != "INBOX";
    all.iter()
        .filter(selectable)
        .find(|b| b["specialUse"].as_str().is_some_and(|u| u.eq_ignore_ascii_case("\\Junk")))
        .or_else(|| all.iter().filter(selectable).find(|b| b["path"].as_str().is_some_and(spam_named)))
        .and_then(|b| path(b))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const MAILS: &str = include_str!("../tests/fixtures/signin-code-mails.json");

    #[test]
    fn every_sent_subject_is_known() {
        let mails: Value = serde_json::from_str(MAILS).unwrap();
        for m in mails.as_array().unwrap() {
            assert!(is_signin_mail(m["subject"].as_str().unwrap()), "{}", m["lang"]);
        }
    }

    #[test]
    fn a_spam_tagged_subject_still_counts_and_others_do_not() {
        assert!(is_signin_mail("[SPAM] Your MailVault sign-in code"));
        assert!(is_signin_mail("***SPAM*** MailVaultのログインコード "));
        assert!(!is_signin_mail("Your MailVault receipt"));
        assert!(!is_signin_mail(""));
    }

    #[test]
    fn dates_parse_in_both_header_forms() {
        assert_eq!(sent_at_ms("2026-11-29T10:00:00Z"), 1_795_946_400_000);
        assert_eq!(sent_at_ms("Sun, 29 Nov 2026 10:00:00 +0000"), 1_795_946_400_000);
        assert_eq!(sent_at_ms("nonsense"), 0);
    }

    #[test]
    fn window_takes_skew_but_not_older_mail() {
        let since = 1_000_000_000;
        assert!(in_window(since - 60_000, since, since));
        assert!(!in_window(since - 3 * 60_000, since, since));
        assert!(!in_window(since + 10 * 60_000, since, since));
    }

    #[test]
    fn junk_is_the_marked_folder_else_the_named_one_at_any_depth() {
        let marked = json!([{"path": "INBOX", "children": []},
            {"path": "[Gmail]", "noselect": true, "children": [{"path": "[Gmail]/Spam", "specialUse": "\\Junk", "children": []}]}]);
        assert_eq!(junk_path(&marked).as_deref(), Some("[Gmail]/Spam"));
        let named = json!([{"path": "INBOX", "children": [{"path": "INBOX.Junk E-mail", "children": []}]}]);
        assert_eq!(junk_path(&named).as_deref(), Some("INBOX.Junk E-mail"));
        assert_eq!(junk_path(&json!([{"path": "INBOX", "specialUse": "\\Junk"}])), None);
    }
}

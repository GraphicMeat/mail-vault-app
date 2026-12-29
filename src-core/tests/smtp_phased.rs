//! Staged (compose) and frozen (Scheduled Send) bytes over SMTP, driven step
//! by step: a connection cut after the server took the payload is
//! `MayHaveSent`, a refusal before it is `NotSent`, and the server gets the
//! bytes exactly once either way.

use mailvault_core::imap::ImapConfig;
use mailvault_core::send::classify::{classify, SendVerdict};
use mailvault_core::smtp::{self, FrozenEnvelope, OutgoingEmail, SendPhase};
use mock_imap::state::{Mailbox, Message};
use mock_imap::{MockImap, Scenario};

fn rt() -> tokio::runtime::Runtime {
    tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap()
}

fn account(server: &MockImap) -> ImapConfig {
    std::env::set_var("MAILVAULT_SMTP_PLAINTEXT", "1");
    std::env::set_var("MAILVAULT_IMAP_PLAINTEXT", "1");
    serde_json::from_value(serde_json::json!({
        "email": "luke@mock.test",
        "password": "hunter2",
        "imapHost": server.host(),
        "imapPort": server.port(),
        "smtpHost": server.host(),
        "smtpPort": server.smtp_port(),
        "smtpSecure": false,
    }))
    .expect("ImapConfig")
}

fn email(to: &str, body: &str) -> OutgoingEmail {
    serde_json::from_value(serde_json::json!({
        "to": to,
        "subject": "Phased",
        "text": body,
        "messageId": "<phased@mock.test>",
    }))
    .expect("OutgoingEmail")
}

fn staged(acc: &ImapConfig, mail: &OutgoingEmail) -> Vec<u8> {
    smtp::build_mime(acc, mail).expect("built").raw_rfc2822
}

fn envelope(to: &str) -> FrozenEnvelope {
    FrozenEnvelope { from: "luke@mock.test".into(), to: to.into(), cc: String::new(), ..Default::default() }
}

#[test]
fn staged_bytes_go_out_once_as_they_are() {
    let server = MockImap::start(Scenario::new());
    let acc = account(&server);
    let mail = email("bob@example.test", "plain body");
    let raw = staged(&acc, &mail);
    let sent = rt().block_on(smtp::send_staged_phased(&acc, &mail, raw.clone())).expect("sent");
    assert_eq!(sent.raw_rfc2822, raw);
    let got = server.sent_messages();
    assert_eq!(got.len(), 1);
    assert!(String::from_utf8_lossy(&got[0]).contains("plain body"));
}

#[test]
fn a_staged_send_cut_off_after_data_may_have_sent() {
    let server = MockImap::start(Scenario::new().smtp_drop_after_data("CUT-AFTER-DATA"));
    let acc = account(&server);
    let mail = email("bob@example.test", "CUT-AFTER-DATA");
    let err = rt().block_on(smtp::send_staged_phased(&acc, &mail, staged(&acc, &mail))).err().expect("no reply is no success");
    assert_eq!(err.phase, SendPhase::MayHaveSent, "{err:?}");
    assert_eq!(classify(Err(&err)), SendVerdict::MayHaveSent);
    assert_eq!(server.sent_messages().len(), 1, "the server took it once");
}

#[test]
fn a_staged_send_refused_at_rcpt_is_not_sent() {
    let server = MockImap::start(Scenario::new().smtp_refuse("nobody"));
    let acc = account(&server);
    let mail = email("nobody@example.test", "refused");
    let err = rt().block_on(smtp::send_staged_phased(&acc, &mail, staged(&acc, &mail))).err().expect("refused");
    assert_eq!(err.phase, SendPhase::NotSent, "{err:?}");
    assert!(err.permanent, "a 550 is a permanent answer: {err:?}");
    // Whose address it was, not "the connection failed".
    assert!(err.message.starts_with("E_RECIPIENT_REFUSED: The server refused the recipient nobody@example.test: 550"), "{}", err.message);
    assert!(server.sent_messages().is_empty());
}

#[test]
fn frozen_bytes_go_out_once_as_they_are() {
    let server = MockImap::start(Scenario::new());
    let acc = account(&server);
    let mail = email("bob@example.test", "frozen body");
    let raw = staged(&acc, &mail);
    rt().block_on(smtp::send_raw_phased(&acc, &envelope("bob@example.test"), raw.clone())).expect("sent");
    // DATA's closing CRLF is the message's last line ending (RFC 5321 §4.1.1.4).
    let mut stored = raw.clone();
    if !stored.ends_with(b"\r\n") { stored.extend_from_slice(b"\r\n"); }
    assert_eq!(server.sent_messages(), vec![stored]);
}

#[test]
fn a_frozen_send_cut_off_after_data_may_have_sent() {
    let server = MockImap::start(Scenario::new().smtp_drop_after_data("CUT-AFTER-DATA"));
    let acc = account(&server);
    let mail = email("bob@example.test", "CUT-AFTER-DATA");
    let err = rt()
        .block_on(smtp::send_raw_phased(&acc, &envelope("bob@example.test"), staged(&acc, &mail)))
        .err()
        .expect("no reply is no success");
    assert_eq!(err.phase, SendPhase::MayHaveSent, "{err:?}");
    assert_eq!(server.sent_messages().len(), 1);
}

#[test]
fn a_frozen_send_refused_at_rcpt_or_with_no_recipient_is_not_sent() {
    let server = MockImap::start(Scenario::new().smtp_refuse("nobody"));
    let acc = account(&server);
    let mail = email("nobody@example.test", "refused");
    let err = rt()
        .block_on(smtp::send_raw_phased(&acc, &envelope("nobody@example.test"), staged(&acc, &mail)))
        .err()
        .expect("refused");
    assert_eq!(err.phase, SendPhase::NotSent, "{err:?}");
    let err = rt().block_on(smtp::send_raw_phased(&acc, &envelope(""), b"x".to_vec())).err().expect("no recipients");
    assert_eq!(err.phase, SendPhase::NotSent);
    assert!(err.message.contains("no recipients"), "{}", err.message);
    assert!(server.sent_messages().is_empty());
}

#[test]
fn a_connection_lost_before_the_mail_left_is_tried_again() {
    let server = MockImap::start(Scenario::new().smtp_drop_at_mail(2));
    let acc = account(&server);
    let mail = email("bob@example.test", "third time lucky");
    rt().block_on(smtp::send_staged_phased(&acc, &mail, staged(&acc, &mail))).expect("sent");
    assert_eq!(server.sent_messages().len(), 1, "delivered once");
}

#[test]
fn a_connection_lost_every_time_is_not_sent_and_ends() {
    let server = MockImap::start(Scenario::new().smtp_drop_at_mail(99));
    let acc = account(&server);
    let mail = email("bob@example.test", "never");
    let err = rt().block_on(smtp::send_staged_phased(&acc, &mail, staged(&acc, &mail))).err().expect("no connection held");
    assert_eq!(classify(Err(&err)), SendVerdict::Transient, "{err:?}");
    assert_eq!(server.smtp_commands().iter().filter(|c| c.starts_with("MAIL")).count(), 3);
    assert!(server.sent_messages().is_empty());
}

/// Gmail files what its SMTP server takes: a copy in Sent proves the send whose answer was lost.
#[test]
fn a_send_cut_off_after_data_that_the_server_filed_is_sent() {
    let mut sent = Mailbox::new("Sent");
    sent.add(Message::new(1, "Message-ID: <phased@mock.test>\r\n\r\nCUT\r\n"));
    let server = MockImap::start(Scenario::new().mailbox(sent).smtp_drop_after_data("CUT"));
    let acc = account(&server);
    let mail = email("bob@example.test", "CUT");
    let result = rt().block_on(smtp::send_staged_phased(&acc, &mail, staged(&acc, &mail))).expect("it is in Sent");
    assert!(result.server_saved_sent, "a second copy must not be filed");
    assert_eq!(server.sent_messages().len(), 1, "sent once");
}

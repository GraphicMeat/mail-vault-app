//! The golden corpus: every answer the app's JS gave (tests/fixtures/body-scan-cases.json),
//! given the same way here, field for field and the HTML byte for byte.

use super::*;
use serde_json::{json, Value};

const CASES: &str = include_str!("../../tests/fixtures/body-scan-cases.json");

fn fixture() -> Value {
    serde_json::from_str(CASES).expect("fixture parses")
}

fn texts(f: &Value, locale: &str) -> Texts {
    Texts::from_value(f["texts"].get(locale))
}

fn locale(case: &Value) -> &str {
    case["locale"].as_str().unwrap_or("en")
}

fn report(wrong: Vec<String>, total: usize, what: &str) {
    assert!(wrong.is_empty(), "{} of {total} {what} cases differ from the JS:\n{}", wrong.len(), wrong.join("\n"));
}

#[test]
fn the_table_is_the_one_the_app_shipped() {
    let f = fixture();
    let ours: Vec<Value> = tracker_list::CURATED
        .iter()
        .chain(tracker_list::UGLY_EMAIL)
        .chain(tracker_list::MTB)
        .map(|(label, src)| json!([label, src, "i"]))
        .collect();
    assert_eq!(Value::Array(ours), f["patterns"]);
    assert_eq!(tracker_pattern_count(), f["patterns"].as_array().unwrap().len());
    // Every rule compiles, one by one too (a set hides which one is wrong).
    for (_, src) in tracker_list::CURATED.iter().chain(tracker_list::UGLY_EMAIL).chain(tracker_list::MTB) {
        compile_i(src);
    }
}

#[test]
fn trackers_match_the_js() {
    let f = fixture();
    let cases = f["trackers"].as_array().unwrap();
    let mut wrong = Vec::new();
    for case in cases {
        let html = case["html"].as_str().unwrap();
        let got = scan_trackers(html, &texts(&f, locale(case)));
        let got = json!({
            "trackers": got.trackers,
            "count": got.trackers.len(),
            "https": got.https,
            "cleanedBodyHtml": got.cleaned.as_deref().unwrap_or(html),
        });
        if got != case["expected"] {
            wrong.push(format!("{} [{}]:\n  got  {got}\n  want {}", case["name"], locale(case), case["expected"]));
        }
    }
    report(wrong, cases.len(), "tracker");
}

#[test]
fn links_match_the_js() {
    let f = fixture();
    let cases = f["links"].as_array().unwrap();
    let mut wrong = Vec::new();
    for case in cases {
        let html = case["html"].as_str().unwrap();
        let got = scan_links(html, &texts(&f, locale(case)));
        let got = json!({
            "alerts": got.alerts,
            "modifiedBodyHtml": got.html,
            "maxAlertLevel": got.max_level,
            "styled": !got.alerts.is_empty(),
        });
        if got != case["expected"] {
            wrong.push(format!("{} [{}]:\n  got  {got}\n  want {}", case["name"], locale(case), case["expected"]));
        }
    }
    report(wrong, cases.len(), "link");
}

#[test]
fn classify_matches_the_js() {
    let f = fixture();
    let cases = f["classify"].as_array().unwrap();
    let mut wrong = Vec::new();
    for case in cases {
        let got = serde_json::to_value(classify_link(case["href"].as_str().unwrap(), case["text"].as_str().unwrap(), &texts(&f, locale(case)))).unwrap();
        if got != case["expected"] {
            wrong.push(format!("{} / {} [{}]:\n  got  {got}\n  want {}", case["href"], case["text"], locale(case), case["expected"]));
        }
    }
    report(wrong, cases.len(), "classify");
}

#[test]
fn scannable_matches_the_js() {
    let f = fixture();
    for case in f["scannable"].as_array().unwrap() {
        let href = case["href"].as_str().unwrap();
        assert_eq!(Value::Bool(is_scannable_href(href)), case["expected"], "{href:?}");
    }
}

#[test]
fn the_reader_pipeline_matches_the_js() {
    let f = fixture();
    let t = texts(&f, "en");
    let cases = f["pipeline"].as_array().unwrap();
    let mut wrong = Vec::new();
    for case in cases {
        let html = case["html"].as_str().unwrap();
        let ans = scan_body(html, tracker_policy(case["blocking"].as_bool().unwrap()), case["links"].as_bool().unwrap(), &t);
        let got = json!({
            "trackers": ans["trackers"],
            "count": ans["count"],
            "https": ans["https"],
            "html": ans["html"].as_str().unwrap_or(html),
            "alerts": ans["alerts"],
            "maxAlertLevel": ans["maxAlertLevel"],
        });
        if got != case["expected"] {
            wrong.push(format!("{}:\n  got  {got}\n  want {}", case["name"], case["expected"]));
        }
        assert_eq!(ans["summary"]["count"].as_u64().unwrap_or(0), ans["count"].as_u64().unwrap(), "{}", case["name"]);
    }
    report(wrong, cases.len(), "pipeline");
}

#[derive(serde::Deserialize)]
struct TrackerIn {
    vendor: String,
}

impl TrackerIn {
    fn into_tracker(self) -> Tracker {
        Tracker { vendor: self.vendor, known: false, domain: String::new(), url: String::new(), reason: String::new() }
    }
}

#[test]
fn row_alerts_match_the_js() {
    let f = fixture();
    let cases = f["rows"].as_array().unwrap();
    let mut wrong = Vec::new();
    for case in cases {
        let settings = match case.get("settings") {
            Some(s) => RowSettings::from_state(s),
            None => RowSettings { link_safety_enabled: case["linkSafetyEnabled"].as_bool().unwrap(), ..Default::default() },
        };
        let row = &case["row"];
        let got = Value::Object(row_alerts(row, row.get("_key").and_then(Value::as_str), &settings));
        if got != case["expected"] {
            wrong.push(format!("{}:\n  got  {got}\n  want {}", case["name"], case["expected"]));
        }
    }
    report(wrong, cases.len(), "row");
}

#[test]
fn summaries_match_the_js() {
    let f = fixture();
    for case in f["summaries"].as_array().unwrap() {
        let trackers: Vec<Tracker> = serde_json::from_value::<Vec<TrackerIn>>(case["trackers"].clone()).unwrap().into_iter().map(TrackerIn::into_tracker).collect();
        assert_eq!(serde_json::to_value(summarize(&trackers)).unwrap(), case["expected"]);
    }
}

#[test]
fn numbers_are_written_as_javascript_writes_them() {
    for (n, s) in [(1.0, "1"), (1.5, "1.5"), (0.25, "0.25"), (0.0, "0"), (1e-7, "1e-7"), (1.5e-7, "1.5e-7"), (0.000001, "0.000001"), (3.0, "3"), (1e21, "1e+21"), (1e20, "100000000000000000000")] {
        assert_eq!(js_number(n), s);
    }
}

#[test]
fn templates_fill_like_the_apps_t() {
    let t = Texts::from_value(Some(&json!({"k": "{{a}} and {{b}} {{{a}}} {{missing}} {{ a }}"})));
    assert_eq!(t.t("k", &[("a", "1"), ("b", "{{a}}")]), "1 and {{a}} {1} {{missing}} {{ a }}");
    assert_eq!(t.t("absent", &[]), "absent");
}

#[test]
fn decode_is_as_strict_as_decode_uri_component() {
    assert_eq!(decode_uri_component("a%20b+c").as_deref(), Some("a b+c"));
    assert_eq!(decode_uri_component("%E2%82%AC").as_deref(), Some("\u{20AC}"));
    for bad in ["%zz", "%C3%28", "%", "%E2%82", "%ED%A0%80", "%C0%AF"] {
        assert_eq!(decode_uri_component(bad), None, "{bad}");
    }
}

/// `remote` decides whether the reader offers "Load external content": it counts
/// what a frame would fetch if let, and nothing a click could not bring in.
#[test]
fn remote_counts_what_a_frame_would_fetch() {
    let cases = [
        (r#"<img src="https://a.test/x.png">"#, 1),
        (r#"<img src="HTTPS://a.test/x.png">"#, 1),
        (r#"<img src=" https://a.test/x.png">"#, 1),
        (r#"<img srcset="https://a.test/1.png 1x, https://a.test/2.png 2x">"#, 1),
        (r#"<picture><source srcset="https://a.test/1.webp"><img src="data:image/png;base64,AA"></picture>"#, 1),
        (r#"<input type="image" src="https://a.test/b.png">"#, 1),
        (r#"<table background="https://a.test/bg.png"><tr><td>x</td></tr></table>"#, 1),
        (r#"<video poster="https://a.test/p.png"></video>"#, 1),
        (r#"<svg><image href="https://a.test/i.png"></image></svg>"#, 1),
        (r#"<svg><image xlink:href="https://a.test/i.png"></image></svg>"#, 1),
        (r#"<div style="background:url('https://a.test/bg.png')">x</div>"#, 1),
        (r#"<style>.a{background-image:url( "https://a.test/bg.png" )}.b{background:URL(https://a.test/c.png)}</style>"#, 2),
        (r#"<img src="https://a.test/x.png"><div style="background:url(https://a.test/y.png)">x</div>"#, 2),
        // Never leaves the machine.
        (r#"<img src="cid:logo"><img src="data:image/png;base64,AA"><img src="blob:x">"#, 0),
        (r#"<div style="background:url(data:image/png;base64,AA)">x</div>"#, 0),
        // The app's CSP and the Blitz worker refuse these whatever the answer, so a click brings nothing.
        (r#"<img src="http://a.test/x.png">"#, 0),
        (r#"<img src="//a.test/x.png">"#, 0),
        (r#"<link rel="stylesheet" href="https://a.test/s.css">"#, 0),
        (r#"<style>@import url(https://a.test/s.css);@font-face{font-family:X;src:url(https://a.test/x.woff2)}</style>"#, 0),
        (r#"<iframe src="https://a.test/"></iframe><video src="https://a.test/v.mp4"></video>"#, 0),
        // Not content at all.
        (r#"<a href="https://a.test/">go</a><p>url(https://a.test/x.png) is text</p>"#, 0),
        ("<p>plain</p>", 0),
        ("", 0),
    ];
    let mut wrong = Vec::new();
    for (html, want) in cases {
        let ans = scan_body(html, TrackerPolicy::Keep, false, &Texts::default());
        if ans["remote"] != json!(want) {
            wrong.push(format!("{html}: got {} want {want}", ans["remote"]));
        }
    }
    assert!(wrong.is_empty(), "{}", wrong.join("\n"));
}

#[test]
fn remote_counts_the_body_tracker_blocking_leaves() {
    let beacon = r#"<img src="https://u1.ct.sendgrid.net/wf/open?upn=abc" width="1" height="1">"#;
    let image = r#"<img src="https://a.test/x.png">"#;
    let both = format!("{beacon}{image}");
    assert_eq!(scan_body(&both, TrackerPolicy::Keep, false, &Texts::default())["remote"], 2);
    assert_eq!(scan_body(&both, TrackerPolicy::StripPixels, false, &Texts::default())["remote"], 1);
    assert_eq!(scan_body(beacon, TrackerPolicy::StripPixels, false, &Texts::default())["remote"], 0);
}

#[test]
fn counting_remote_content_leaves_the_body_alone() {
    let body = r#"<p>Hi<b>unclosed<img src="https://a.test/x.png">"#;
    assert_eq!(scan_body(body, TrackerPolicy::Keep, false, &Texts::default())["html"], Value::Null);
}

#[test]
fn an_unchanged_body_is_not_rewritten() {
    let body = "<p>Hi<b>unclosed";
    let ans = scan_body(body, TrackerPolicy::StripPixels, false, &Texts::default());
    assert_eq!(ans["html"], Value::Null);
    assert_eq!(ans["count"], 0);
}

#[test]
fn stripping_pixels_is_premium() {
    assert_eq!(tracker_policy(true), TrackerPolicy::StripPixels);
    assert_eq!(tracker_policy(false), TrackerPolicy::Keep);
    // Free: detected and counted, the body left as it came.
    let beacon = r#"<p>Hi</p><img src="https://u1.ct.sendgrid.net/wf/open?upn=abc" width="1" height="1">"#;
    let free = scan_body(beacon, tracker_policy(false), false, &Texts::default());
    assert_eq!(free["count"], 1);
    assert_eq!(free["html"], Value::Null);
    assert_eq!(free["remote"], 1);
    let premium = scan_body(beacon, tracker_policy(true), false, &Texts::default());
    assert_eq!(premium["count"], 1);
    assert!(!premium["html"].as_str().unwrap().contains("sendgrid"));
    assert_eq!(premium["remote"], 0);
}

/// A link whose host is a bare IP address goes nowhere a sender would name:
/// the 2026-11 bank phish wore plain words ("Pasirasyti dokumenta") over
/// `http://[0000:...:FFFF:D93C:ED6F]/`, an IPv4 address dressed as IPv6.
#[test]
fn a_link_to_a_bare_ip_address_is_red() {
    let t = Texts::from_value(Some(&json!({"linkSafety.reason.ipAddress": "goes to {{ip}}"})));
    let phish = "http://[0000:0000:0000:0000:0000:FFFF:D93C:ED6F]/nbf-p0f?lang=lt";
    for (href, ip) in [
        (phish, "217.60.237.111"),
        ("http://217.60.237.111/login", "217.60.237.111"),
        ("http://3644648815/login", "217.60.237.111"),
        ("https://[2001:db8::1]/x", "[2001:db8::1]"),
    ] {
        let got = classify_link(href, "Pasirasyti dokumenta", &t);
        assert_eq!((got.level, got.reason.as_str()), (Some("red"), format!("goes to {ip}").as_str()), "{href}");
    }
    let scan = scan_links(&format!(r#"<p><a href="{phish}">Pasirasyti dokumenta</a></p>"#), &t);
    assert_eq!(scan.max_level, Some("red"));
    assert!(scan.html.contains(r#"data-link-alert="red""#), "{}", scan.html);
    // A link that shows its own address hides nothing; a named site is not an IP.
    assert_eq!(classify_link("http://1.2.3.4/", "http://1.2.3.4/", &t).level, None);
    assert_eq!(classify_link("https://www.luminor.lt/", "konsultantui", &t).level, None);
}

/// The app sends the templates it lists in `BODY_TEXT_KEYS`; a key only one
/// side knows reaches the reader as its raw catalog key.
#[test]
fn the_app_sends_every_template_a_scan_writes_with() {
    let js = include_str!("../../../src/services/bodyScan.js");
    let list = js.split("export const BODY_TEXT_KEYS = [").nth(1).and_then(|r| r.split("];").next()).expect("BODY_TEXT_KEYS in bodyScan.js");
    let keys: Vec<&str> = list.split('\'').skip(1).step_by(2).collect();
    assert_eq!(keys, TEXT_KEYS);
}

// A Reply-To cached before the header parser was anchored holds the tail of a
// DKIM-Signature ("Message-ID:Content-Type; i=reply@…; bh=…"). Header syntax
// is no address: no warning off it.
#[test]
fn a_reply_to_that_is_header_syntax_raises_no_mismatch() {
    let row = json!({
        "from": {"address": "reply@txn-email.playstation.com"},
        "replyTo": {"address": "Message-ID:Content-Type; i=reply@txn-email.playstation.com; bh=IBQY="},
    });
    assert_eq!(reply_to_mismatch(&row), None);
}

// The same shape cannot hide a foreign domain, and a colon in a quoted local
// part is no reason to stay quiet.
#[test]
fn header_syntax_around_a_foreign_domain_still_warns() {
    let row = json!({
        "from": {"address": "a@bank.test"},
        "replyTo": {"address": "x; i=reply@evil.test; bh=AAA="},
    });
    assert_eq!(reply_to_mismatch(&row).unwrap()["replyToDomain"], "evil.test");
    let row = json!({"from": {"address": "a@bank.test"}, "replyTo": {"address": "\"a:b\"@evil.test"}});
    assert_eq!(reply_to_mismatch(&row).unwrap()["replyToDomain"], "evil.test");
    // The sender's domain inside a quoted local part is not the domain.
    let row = json!({"from": {"address": "a@bank.test"}, "replyTo": {"address": "\"x@bank.test;\"@evil.test"}});
    assert_eq!(reply_to_mismatch(&row).unwrap()["replyToDomain"], "evil.test");
    // A later address of the sender's cannot hide an earlier foreign one.
    let row = json!({"from": {"address": "a@bank.test"}, "replyTo": {"address": "x@evil.test; i=y@bank.test"}});
    assert_eq!(reply_to_mismatch(&row).unwrap()["replyToDomain"], "evil.test");
    // An '@' followed by no hostname (an IP literal) is not skipped.
    let row = json!({"from": {"address": "a@bank.test"}, "replyTo": {"address": "y@bank.test; z@[192.0.2.1]"}});
    assert!(reply_to_mismatch(&row).is_some());
    // A sender-domain prefix of a longer host is not the sender's host.
    let row = json!({"from": {"address": "a@bank.test"}, "replyTo": {"address": "x;y@bank.test_evil.test"}});
    assert!(reply_to_mismatch(&row).is_some());
    // Nothing that reads as a hostname after the '@': still a warning.
    let row = json!({"from": {"address": "a@bank.test"}, "replyTo": {"address": "x@;bank.test"}});
    assert!(reply_to_mismatch(&row).is_some());
}

#[test]
fn image_map_and_svg_links_are_checked_like_any_other() {
    for html in [
        r#"<map name="m"><area href="http://203.0.113.9/x" alt="Your bank"></map>"#,
        r#"<svg><a href="http://203.0.113.9/x"><text>Your bank</text></a></svg>"#,
        r#"<svg><a xlink:href="http://203.0.113.9/x"><text>Your bank</text></a></svg>"#,
    ] {
        let scan = scan_links(html, &Texts::default());
        assert_eq!(scan.max_level, Some("red"), "{html}");
        assert_eq!((scan.alerts[0].text_content.as_str(), scan.alerts[0].actual_url.as_str()), ("Your bank", "http://203.0.113.9/x"));
        assert!(scan.html.contains(r#"data-link-alert="red""#), "{}", scan.html);
    }
}

#[test]
fn a_senders_title_cannot_name_another_address() {
    let shown = |title: &str| scan_links(&format!(r#"<a href="https://evil.test/x" title="{title}">Log in</a>"#), &Texts::default()).html;
    for lie in ["https://bank.test/login", " www.bank.test", "Go to https://bank.test"] {
        assert!(shown(lie).contains(r#"title="https://evil.test/x""#), "{}", shown(lie));
    }
    assert!(shown("Our newsletter").contains(r#"title="Our newsletter""#));
}

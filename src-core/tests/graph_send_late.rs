//! Microsoft cannot be reached for a moment: the send waits and goes out once. A file of its own,
//! because the Graph address is read once per process.

use mailvault_core::{imap::ImapConfig, smtp};
use std::io::{Read, Write};
use std::net::TcpListener;
use std::time::Duration;

#[tokio::test]
async fn a_send_that_could_not_connect_at_first_goes_out_once() {
    let addr = TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap();
    std::env::set_var("MAILVAULT_GRAPH_BASE", format!("http://{addr}"));
    let server = std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(250));
        let listener = TcpListener::bind(addr).unwrap();
        let (mut conn, _) = listener.accept().unwrap();
        let mut head = Vec::new();
        while !head.windows(4).any(|w| w == b"\r\n\r\n") {
            let mut buf = [0; 4096];
            let n = conn.read(&mut buf).unwrap();
            head.extend_from_slice(&buf[..n]);
        }
        conn.write_all(b"HTTP/1.1 202 Accepted\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").unwrap();
        String::from_utf8_lossy(&head).lines().next().unwrap().to_string()
    });
    let account: ImapConfig = serde_json::from_value(serde_json::json!({
        "email": "me@outlook.test", "imapHost": "outlook.office365.com",
        "authType": "oauth2", "oauth2Transport": "graph", "oauth2AccessToken": "token",
    }))
    .unwrap();
    let mail = serde_json::from_value(serde_json::json!({"to": "a@b.test", "subject": "late", "text": "body"})).unwrap();

    smtp::send_email(&account, &mail).await.expect("sent once Microsoft answers");

    assert_eq!(server.join().unwrap(), "POST /me/sendMail HTTP/1.1");
}

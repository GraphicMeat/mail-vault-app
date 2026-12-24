//! A fault aimed at the Subject of a message finds that message's body fetch, whatever uid the
//! server gave it: a spec that APPENDs its own mail to a shared server cannot know the uid.
use mock_imap::state::Mailbox;
use mock_imap::{Action, Message, MockImap, Scenario, Trigger};
use std::io::{BufRead, BufReader, Write};
use std::net::TcpStream;

struct Client {
    w: TcpStream,
    r: BufReader<TcpStream>,
}

impl Client {
    /// The tagged reply to one command.
    fn run(&mut self, command: &str) -> String {
        write!(self.w, "a {command}\r\n").unwrap();
        loop {
            let mut line = String::new();
            assert!(self.r.read_line(&mut line).unwrap() > 0, "closed during {command}");
            if line.starts_with("a ") {
                return line.trim_end().to_string();
            }
        }
    }
}

#[test]
fn a_body_fetch_is_matched_on_the_subject_of_its_message_alone() {
    let mut mb = Mailbox::new("INBOX");
    mb.add(Message::new(7, "Subject: other\r\n\r\nslow one, in the body only"));
    mb.add(Message::new(41, "Subject: Slow one 1\r\n\r\nbody"));
    let scenario = Scenario::new().mailbox(mb).fault(Trigger::with("FETCH", "slow one"), Action::RefuseWith("NO".into(), "matched".into()));
    let server = MockImap::start(scenario);
    let w = TcpStream::connect(server.addr()).unwrap();
    w.set_read_timeout(Some(std::time::Duration::from_secs(5))).unwrap();
    let mut client = Client { r: BufReader::new(w.try_clone().unwrap()), w };
    client.run("LOGIN user@example.com hunter2");
    client.run("SELECT INBOX");

    assert_eq!(client.run("UID FETCH 41 (UID FLAGS BODY.PEEK[])"), "a NO matched");
    assert_eq!(client.run("FETCH 2 (BODY.PEEK[])"), "a NO matched", "by sequence number too");
    assert!(client.run("UID FETCH 7 (UID FLAGS BODY.PEEK[])").starts_with("a OK"), "another message");
    assert!(client.run("UID FETCH 41 (UID FLAGS)").starts_with("a OK"), "no body asked for");
    assert!(client.run("UID FETCH 1:* (UID BODY.PEEK[HEADER.FIELDS (SUBJECT)])").starts_with("a OK"), "a header page");
}

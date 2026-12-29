//! Where the window of one mail ("Open in window", src-tauri `open_email_window`) may go: nowhere.
//! It shows a file the shell wrote, under no policy but the mail document's own, so a page it went
//! to would be drawn in a window of the app.

use url::Url;

#[derive(Debug, PartialEq, Eq)]
pub enum Navigation {
    /// Its own file, or an anchor in it.
    Stay,
    /// A link: for the system's browser or mail app.
    HandOut,
    Refuse,
}

/// `file_name` is the window's own document, by name: each platform spells the path its own way.
pub fn navigation(url: &Url, file_name: &str) -> Navigation {
    match url.scheme() {
        "file" if url.path_segments().and_then(|mut s| s.next_back()) == Some(file_name) => Navigation::Stay,
        "about" => Navigation::Stay,
        "http" | "https" | "mailto" => Navigation::HandOut,
        _ => Navigation::Refuse,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_mail_window_shows_its_mail_and_nothing_else() {
        let go = |url: &str| navigation(&Url::parse(url).unwrap(), "email-popup-3.html");
        for own in ["file:///Users/a%20b/popup_cache/email-popup-3.html", "file:///C:/Users/x/popup_cache/email-popup-3.html#part", "about:blank"] {
            assert_eq!(go(own), Navigation::Stay, "{own}");
        }
        for link in ["https://evil.test/", "http://evil.test/email-popup-3.html", "mailto:a@x.test"] {
            assert_eq!(go(link), Navigation::HandOut, "{link}");
        }
        for no in ["file:///etc/passwd", "file:///x/email-popup-4.html", "tauri://localhost/app.html", "smb://evil.test/x", "javascript:1", "data:text/html,x"] {
            assert_eq!(go(no), Navigation::Refuse, "{no}");
        }
    }
}

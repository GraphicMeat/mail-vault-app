//! What a system notification may carry of the text a sender wrote. A control character makes
//! Windows refuse the toast (its XML may not hold one, escaped or not), so a subject could keep the
//! notification of its own mail away. Every platform's banner goes through here.

fn is_line_break(c: char) -> bool {
    matches!(c, '\n' | '\r' | '\u{b}' | '\u{c}' | '\u{85}' | '\u{2028}' | '\u{2029}')
}

/// C0, DEL and C1, plus the two noncharacters XML 1.0 also refuses.
fn is_refused(c: char) -> bool {
    c.is_control() || matches!(c, '\u{fffe}' | '\u{ffff}')
}

/// One line: line breaks and tabs become one space, other control characters go.
pub fn title(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut gap = false;
    for c in text.chars() {
        if is_line_break(c) || c == '\t' {
            gap = true;
        } else if !is_refused(c) && !(gap && c == ' ') {
            if gap && !out.is_empty() && !out.ends_with(' ') {
                out.push(' ');
            }
            gap = false;
            out.push(c);
        }
    }
    out
}

/// Line breaks (as `\n`) and tabs stay, other control characters go.
pub fn body(text: &str) -> String {
    text.replace("\r\n", "\n")
        .chars()
        .map(|c| if is_line_break(c) { '\n' } else { c })
        .filter(|&c| matches!(c, '\n' | '\t') || !is_refused(c))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_title_is_one_line_with_no_control_characters() {
        assert_eq!(title("Tom & <b>\r\nJo\u{1b}\u{7}"), "Tom & <b> Jo");
        assert_eq!(title("In\u{7}voi\u{9b}ce\u{0}"), "Invoice");
        assert_eq!(title("\ra\r\r\n\t b\n"), "a b");
        assert_eq!(title("two  spaces, \u{e9}\u{1f600}"), "two  spaces, \u{e9}\u{1f600}", "the rest is as written");
    }

    #[test]
    fn a_body_keeps_its_lines_and_loses_the_other_control_characters() {
        assert_eq!(body("Hi\r\nthere\ryou\u{85}all\n\nbye\u{7}\u{1b}[0m\u{7f}"), "Hi\nthere\nyou\nall\n\nbye[0m");
        assert_eq!(body("a\tb  c"), "a\tb  c");
    }

    /// Not control characters, and still not allowed in XML.
    #[test]
    fn neither_carries_a_noncharacter_xml_refuses() {
        assert_eq!(title("a\u{fffe}b\u{ffff}"), "ab");
        assert_eq!(body("a\u{fffe}b\u{ffff}"), "ab");
    }
}

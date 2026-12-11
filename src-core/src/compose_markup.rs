//! The phone's compose formatting: a plain-text body with light marks (what the phone's compose
//! toolbar writes) as the HTML part of the message. `**bold**`, `_italic_`, `[text](https://..)`
//! links, lines starting `- ` (bullets) or `1. ` (numbers), and `> ` quote lines. Everything else
//! is text: escaped, its line breaks kept. The text part of the message stays as typed.

fn escape(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for ch in s.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            c => out.push(c),
        }
    }
    out
}

/// A link target worth an `href`: http(s) or mailto, nothing that could run.
fn safe_url(url: &str) -> bool {
    let u = url.trim().to_ascii_lowercase();
    (u.starts_with("https://") || u.starts_with("http://") || u.starts_with("mailto:")) && !url.contains(char::is_whitespace)
}

/// The marks inside one line, escaped.
fn inline(line: &str) -> String {
    let chars: Vec<char> = line.chars().collect();
    let mut out = String::new();
    let mut i = 0;
    let rest = |from: usize| chars[from..].iter().collect::<String>();
    while i < chars.len() {
        // [text](url)
        if chars[i] == '[' {
            let tail = rest(i + 1);
            if let Some(close) = tail.find("](") {
                let text = &tail[..close];
                let after = &tail[close + 2..];
                if let Some(end) = after.find(')') {
                    let url = &after[..end];
                    if !text.is_empty() && safe_url(url) {
                        out.push_str(&format!("<a href=\"{}\">{}</a>", escape(url.trim()), inline(text)));
                        i += 1 + text.chars().count() + 2 + url.chars().count() + 1;
                        continue;
                    }
                }
            }
        }
        // **bold**
        if chars[i] == '*' && chars.get(i + 1) == Some(&'*') {
            let tail = rest(i + 2);
            if let Some(end) = tail.find("**") {
                let inner = &tail[..end];
                if !inner.trim().is_empty() {
                    out.push_str(&format!("<strong>{}</strong>", inline(inner)));
                    i += 2 + inner.chars().count() + 2;
                    continue;
                }
            }
        }
        // _italic_, at a word's edge only (snake_case stays as it is)
        if chars[i] == '_' && (i == 0 || !chars[i - 1].is_alphanumeric()) {
            let tail = rest(i + 1);
            if let Some(end) = tail.find('_') {
                let inner = &tail[..end];
                let next = tail[end + 1..].chars().next();
                if !inner.trim().is_empty() && next.is_none_or(|c| !c.is_alphanumeric()) {
                    out.push_str(&format!("<em>{}</em>", inline(inner)));
                    i += 1 + inner.chars().count() + 1;
                    continue;
                }
            }
        }
        out.push_str(&escape(&chars[i].to_string()));
        i += 1;
    }
    out
}

#[derive(PartialEq, Clone, Copy)]
enum Block {
    Text,
    Bullets,
    Numbers,
    Quote,
}

fn kind(line: &str) -> (Block, &str) {
    if let Some(r) = line.strip_prefix("- ").or_else(|| line.strip_prefix("• ")) {
        return (Block::Bullets, r);
    }
    let digits = line.chars().take_while(char::is_ascii_digit).count();
    if digits > 0 && line[digits..].starts_with(". ") {
        return (Block::Numbers, &line[digits + 2..]);
    }
    if let Some(r) = line.strip_prefix("> ").or_else(|| (line == ">").then_some("")) {
        return (Block::Quote, r);
    }
    (Block::Text, line)
}

/// The body as HTML.
pub fn to_html(text: &str) -> String {
    let mut out = String::from("<div>");
    let mut open: Option<Block> = None;
    let mut first_text = true;
    let close = |out: &mut String, b: Option<Block>| match b {
        Some(Block::Bullets) => out.push_str("</ul>"),
        Some(Block::Numbers) => out.push_str("</ol>"),
        Some(Block::Quote) => out.push_str("</blockquote>"),
        _ => {}
    };
    for line in text.replace("\r\n", "\n").split('\n') {
        let (b, body) = kind(line);
        if Some(b) != open {
            close(&mut out, open);
            match b {
                Block::Bullets => out.push_str("<ul>"),
                Block::Numbers => out.push_str("<ol>"),
                Block::Quote => {
                    out.push_str("<blockquote>");
                    first_text = true;
                }
                Block::Text => first_text = true,
            }
            open = Some(b);
        }
        match b {
            Block::Bullets | Block::Numbers => out.push_str(&format!("<li>{}</li>", inline(body))),
            Block::Quote | Block::Text => {
                if !first_text {
                    out.push_str("<br>");
                }
                first_text = false;
                out.push_str(&inline(body));
            }
        }
    }
    close(&mut out, open);
    out.push_str("</div>");
    out
}

/// A body typed without marks as HTML: escaped, its line breaks kept, nothing read as a mark
/// (a plain body next to a signature with pictures).
pub fn plain_to_html(text: &str) -> String {
    let lines: Vec<String> = text.replace("\r\n", "\n").split('\n').map(escape).collect();
    format!("<div>{}</div>", lines.join("<br>"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn plain_text_is_only_escaped() {
        assert_eq!(plain_to_html("**a** <b>\nnext"), "<div>**a** &lt;b&gt;<br>next</div>");
    }

    #[test]
    fn marks_become_html_and_the_rest_is_escaped() {
        assert_eq!(to_html("Hi **Ada**, see _this_ <now>"), "<div>Hi <strong>Ada</strong>, see <em>this</em> &lt;now&gt;</div>");
        assert_eq!(to_html("a\nb"), "<div>a<br>b</div>");
        assert_eq!(to_html("snake_case_name"), "<div>snake_case_name</div>");
        assert_eq!(to_html("[site](https://ex.test/a?b=1&c=2)"), "<div><a href=\"https://ex.test/a?b=1&amp;c=2\">site</a></div>");
        assert_eq!(to_html("[x](javascript:alert(1))"), "<div>[x](javascript:alert(1))</div>", "no script links");
    }

    #[test]
    fn lists_and_quotes_are_blocks() {
        assert_eq!(to_html("Todo:\n- one\n- **two**\nend"), "<div>Todo:<ul><li>one</li><li><strong>two</strong></li></ul>end</div>");
        assert_eq!(to_html("1. a\n2. b"), "<div><ol><li>a</li><li>b</li></ol></div>");
        assert_eq!(to_html("ok\n> said\n> more"), "<div>ok<blockquote>said<br>more</blockquote></div>");
    }
}

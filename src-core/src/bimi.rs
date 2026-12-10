//! BIMI sender logos: the checks the desktop daemon (`handlers/unsubscribe.rs`) and the phone engine
//! (`src-mobile-engine/src/bimi.rs`) share before and after fetching a domain's logo.

use base64::Engine as _;

/// The longest logo kept (bytes).
pub const MAX_BYTES: usize = 64 * 1024;
/// How long a found logo is kept, and how long a "no logo" answer is.
pub const TTL_MS: i64 = 7 * crate::clock::DAY_MS;
pub const NEGATIVE_TTL_MS: i64 = crate::clock::DAY_MS;

/// Is this a response body a sender logo may be? SVG only (an `<img>` never runs its scripts),
/// under the cap.
pub fn svg_ok(content_type: &str, len: usize) -> bool {
    content_type.split(';').next().unwrap_or("").trim().eq_ignore_ascii_case("image/svg+xml") && len <= MAX_BYTES
}

/// A plain DNS name worth a lookup.
pub fn valid_domain(domain: &str) -> bool {
    !domain.is_empty()
        && domain.len() <= 253
        && domain.contains('.')
        && domain.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '.')
}

/// The logo as the `<img>` source the apps accept.
pub fn data_uri(svg: &[u8]) -> String {
    format!("data:image/svg+xml;base64,{}", base64::engine::general_purpose::STANDARD.encode(svg))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_small_svgs_and_plain_domains() {
        assert!(svg_ok("image/svg+xml; charset=utf-8", MAX_BYTES));
        assert!(!svg_ok("image/svg+xml", MAX_BYTES + 1));
        assert!(!svg_ok("image/png", 10));
        assert!(valid_domain("brand.test"));
        assert!(!valid_domain("localhost"));
        assert!(!valid_domain("a b.test"));
        assert_eq!(data_uri(b"<svg/>"), "data:image/svg+xml;base64,PHN2Zy8+");
    }
}

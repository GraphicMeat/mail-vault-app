//! Compressed RTF (MS-OXRTFCP) and the HTML or text inside an RTF body
//! (MS-OXRTFEX). The two LZFu vectors are the spec's own examples (section
//! 3.1.1 and 3.1.2, [MS-OXRTFCP] v20250520).

use mailvault_core::mail_import::{lzfu, rtf};

/// MS-OXRTFCP 3.1.1, "Example 1: Simple Compressed RTF".
const EXAMPLE_1: [u8; 49] = [
    0x2d, 0x00, 0x00, 0x00, 0x2b, 0x00, 0x00, 0x00, 0x4c, 0x5a, 0x46, 0x75, 0xf1, 0xc5, 0xc7, 0xa7, //
    0x03, 0x00, 0x0a, 0x00, 0x72, 0x63, 0x70, 0x67, 0x31, 0x32, 0x35, 0x42, 0x32, 0x0a, 0xf3, 0x20, //
    0x68, 0x65, 0x6c, 0x09, 0x00, 0x20, 0x62, 0x77, 0x05, 0xb0, 0x6c, 0x64, 0x7d, 0x0a, 0x80, 0x0f, //
    0xa0,
];

/// MS-OXRTFCP 3.1.2, "Example 2: Reading a Token from the Dictionary that Crosses WritePosition".
const EXAMPLE_2: [u8; 30] = [
    0x1a, 0x00, 0x00, 0x00, 0x1c, 0x00, 0x00, 0x00, 0x4c, 0x5a, 0x46, 0x75, 0xe2, 0xd4, 0x4b, 0x51, //
    0x41, 0x00, 0x04, 0x20, 0x57, 0x58, 0x59, 0x5a, 0x0d, 0x6e, 0x7d, 0x01, 0x0e, 0xb0,
];

#[test]
fn spec_example_1_decompresses() {
    assert_eq!(lzfu::decompress(&EXAMPLE_1).unwrap(), b"{\\rtf1\\ansi\\ansicpg1252\\pard hello world}\r\n".to_vec());
}

#[test]
fn spec_example_2_reads_a_token_across_the_write_position() {
    assert_eq!(lzfu::decompress(&EXAMPLE_2).unwrap(), b"{\\rtf1 WXYZWXYZWXYZWXYZWXYZ}".to_vec());
}

#[test]
fn the_crc_is_the_spec_table_seeded_at_zero() {
    // The headers' CRC fields of the two examples, over their CONTENTS.
    assert_eq!(lzfu::crc32(0, &EXAMPLE_1[16..]), 0xa7c7c5f1);
    assert_eq!(lzfu::crc32(0, &EXAMPLE_2[16..]), 0x514bd4e2);
}

#[test]
fn a_bad_crc_or_unknown_type_is_refused_and_mela_is_copied() {
    let mut broken = EXAMPLE_1;
    broken[20] ^= 0xff;
    assert!(lzfu::decompress(&broken).is_err(), "contents that do not match the CRC");

    let mut unknown = EXAMPLE_1;
    unknown[8..12].copy_from_slice(b"ABCD");
    assert!(lzfu::decompress(&unknown).is_err(), "a COMPTYPE that is neither LZFu nor MELA");

    let raw = b"{\\rtf1 plain}";
    let mut mela = Vec::new();
    mela.extend_from_slice(&((raw.len() + 12) as u32).to_le_bytes());
    mela.extend_from_slice(&(raw.len() as u32).to_le_bytes());
    mela.extend_from_slice(b"MELA");
    mela.extend_from_slice(&0u32.to_le_bytes());
    mela.extend_from_slice(raw);
    assert_eq!(lzfu::decompress(&mela).unwrap(), raw.to_vec());

    assert!(lzfu::decompress(&EXAMPLE_1[..10]).is_err(), "a truncated header");
    assert!(lzfu::decompress(&EXAMPLE_1[..30]).is_err(), "contents cut short");
}

#[test]
fn encapsulated_html_comes_back_out() {
    let rtf = concat!(
        "{\\rtf1\\ansi\\ansicpg1252\\fromhtml1 \\deff0{\\fonttbl{\\f0\\fswiss Arial;}}\r\n",
        "{\\*\\htmltag19 <html>}{\\*\\htmltag34 <body>}\r\n",
        "\\htmlrtf {\\htmlrtf0 {\\*\\htmltag64 <p>}\\htmlrtf {\\htmlrtf0 Caf\\'e9 \\{x\\}{\\*\\htmltag244 <br>}\\par\r\n",
        "line\\htmlrtf\\par\\htmlrtf0 {\\*\\htmltag72 </p>}}}{\\*\\htmltag42 </body>}{\\*\\htmltag27 </html>}}",
    );
    assert_eq!(
        rtf::html_from_rtf(rtf.as_bytes()).as_deref(),
        Some("<html><body><p>Café {x}<br>\r\nline</p></body></html>")
    );
}

#[test]
fn rtf_that_encapsulates_no_html_has_no_html() {
    assert_eq!(rtf::html_from_rtf(b"{\\rtf1\\ansi\\pard Hello\\par}"), None);
    assert_eq!(rtf::html_from_rtf(b"{\\rtf1\\ansi\\fromtext \\pard Hello\\par}"), None);
    assert_eq!(rtf::text_from_rtf(b"{\\rtf1\\ansi\\pard Hello\\par}"), "Hello\r\n", "the same RTF does have text");
}

#[test]
fn plain_text_is_read_from_rtf() {
    let rtf = b"{\\rtf1\\ansi\\ansicpg1252\\deff0{\\fonttbl{\\f0 Arial;}}{\\colortbl;\\red0\\green0\\blue0;}\\pard\\b Hello\\b0  world\\par Second\\'e9\\par {\\*\\generator Riched20;}\\u26519?\\par}";
    assert_eq!(rtf::text_from_rtf(rtf), "Hello world\r\nSecondé\r\n林\r\n");
}

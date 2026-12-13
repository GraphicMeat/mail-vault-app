//! MS-OXRTFCP compressed RTF (`PR_RTF_COMPRESSED`): the LZFu decompressor,
//! written from the spec ([MS-OXRTFCP] v20250520, sections 2.1 and 2.2).

/// The dictionary's initial contents (section 2.1.2.1): 207 bytes.
const INIT_DICT: &[u8] = b"{\\rtf1\\ansi\\mac\\deff0\\deftab720{\\fonttbl;}{\\f0\\fnil \\froman \\fswiss \\fmodern \\fscript \\fdecor MS Sans SerifSymbolArialTimes New RomanCourier{\\colortbl\\red0\\green0\\blue0\r\n\\par \\pard\\plain\\f0\\fs20\\b\\i\\u\\tab\\tx";

const COMPRESSED: u32 = 0x7546_5A4C; // "LZFu"
const UNCOMPRESSED: u32 = 0x414C_454D; // "MELA"

/// Refuse to inflate past this; a header can claim anything.
const MAX_RAW: usize = 256 << 20;

/// The CRC lookup table of section 2.1.2.2.1 (the reflected 0xEDB88320 table).
const fn crc_table() -> [u32; 256] {
    let mut table = [0u32; 256];
    let mut i = 0;
    while i < 256 {
        let mut c = i as u32;
        let mut k = 0;
        while k < 8 {
            c = if c & 1 != 0 { 0xEDB8_8320 ^ (c >> 1) } else { c >> 1 };
            k += 1;
        }
        table[i] = c;
        i += 1;
    }
    table
}

static CRC_TABLE: [u32; 256] = crc_table();

/// MS-OXRTFCP's CRC (section 2.1.3.2) over `data`, continuing from `crc`
/// (zero to start; no final inversion).
pub fn crc32(mut crc: u32, data: &[u8]) -> u32 {
    for &b in data {
        crc = CRC_TABLE[((crc ^ u32::from(b)) & 0xff) as usize] ^ (crc >> 8);
    }
    crc
}

fn le32(b: &[u8]) -> u32 {
    u32::from_le_bytes([b[0], b[1], b[2], b[3]])
}

/// Decompress a `PR_RTF_COMPRESSED` value. A corrupt stream (bad header, CRC
/// mismatch, input ending before the end marker) is an error, never a guess.
pub fn decompress(data: &[u8]) -> Result<Vec<u8>, String> {
    if data.len() < 16 {
        return Err("compressed RTF header truncated".into());
    }
    let comp_size = le32(&data[0..4]) as usize;
    let raw_size = le32(&data[4..8]) as usize;
    let comp_type = le32(&data[8..12]);
    let crc = le32(&data[12..16]);
    // COMPSIZE counts the contents plus the 12 header bytes after it.
    let end = comp_size.saturating_add(4).min(data.len());
    let contents = &data[16..end.max(16)];
    match comp_type {
        UNCOMPRESSED => {
            let n = raw_size.min(contents.len());
            Ok(contents[..n].to_vec())
        }
        COMPRESSED => {
            if crc32(0, contents) != crc {
                return Err("compressed RTF CRC mismatch".into());
            }
            inflate(contents, raw_size.min(MAX_RAW))
        }
        other => Err(format!("unknown compressed RTF type 0x{other:08x}")),
    }
}

fn inflate(input: &[u8], raw_size: usize) -> Result<Vec<u8>, String> {
    let mut dict = [0u8; 4096];
    dict[..INIT_DICT.len()].copy_from_slice(INIT_DICT);
    let mut write = INIT_DICT.len();
    let mut out = Vec::with_capacity(raw_size);
    let mut pos = 0;
    loop {
        let Some(&control) = input.get(pos) else {
            return Err("compressed RTF ended without its end marker".into());
        };
        pos += 1;
        for bit in 0..8 {
            if control & (1 << bit) == 0 {
                let Some(&literal) = input.get(pos) else {
                    return Err("compressed RTF ended inside a run".into());
                };
                pos += 1;
                out.push(literal);
                dict[write] = literal;
                write = (write + 1) % 4096;
            } else {
                let (Some(&hi), Some(&lo)) = (input.get(pos), input.get(pos + 1)) else {
                    return Err("compressed RTF ended inside a reference".into());
                };
                pos += 2;
                let reference = u16::from_be_bytes([hi, lo]);
                let offset = usize::from(reference >> 4);
                let length = usize::from(reference & 0x0f) + 2;
                if offset == write {
                    // RAWSIZE bounds the content (MS-OXRTFCP 2.2.3.1 lets a reader stop there too).
                    out.truncate(raw_size);
                    return Ok(out);
                }
                let mut read = offset;
                for _ in 0..length {
                    let b = dict[read];
                    out.push(b);
                    dict[write] = b;
                    write = (write + 1) % 4096;
                    read = (read + 1) % 4096;
                }
            }
            if out.len() > MAX_RAW {
                return Err("compressed RTF inflates past its limit".into());
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_initial_dictionary_and_crc_table_match_the_spec() {
        assert_eq!(INIT_DICT.len(), 207);
        assert_eq!(INIT_DICT[168..170], *b"\r\n", "nonprintable characters at 168 and 169 (section 3.1.1.3)");
        assert_eq!(CRC_TABLE[1], 0x7707_3096);
        assert_eq!(CRC_TABLE[255], 0x2d02_ef8d);
    }
}

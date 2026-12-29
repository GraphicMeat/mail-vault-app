//! The little ASN.1 that S/MIME needs: a reader that takes the BER mail clients write (indefinite
//! lengths, octet strings in pieces) and a DER writer. Every length comes from a message a stranger
//! sent, so it is checked before it is used, and nesting is bounded.

/// Real CMS nests about ten deep around a certificate.
const MAX_DEPTH: usize = 48;

/// One element: its tag byte, its contents, and all of its bytes.
#[derive(Clone, Copy, Debug)]
pub struct Node<'a> {
    pub tag: u8,
    pub body: &'a [u8],
    pub raw: &'a [u8],
}

pub const INTEGER: u8 = 0x02;
pub const OCTETS: u8 = 0x04;
pub const OID: u8 = 0x06;
pub const SEQUENCE: u8 = 0x30;
pub const SET: u8 = 0x31;

/// The header at the start of `data`: tag, header length, content length (`None`: indefinite).
fn header(data: &[u8]) -> Option<(u8, usize, Option<usize>)> {
    let (&tag, &first) = (data.first()?, data.get(1)?);
    if tag & 0x1f == 0x1f {
        return None; // Multi-byte tags do not occur in CMS.
    }
    match first {
        0x80 => Some((tag, 2, None)),
        n if n < 0x80 => Some((tag, 2, Some(n as usize))),
        n => {
            let count = (n & 0x7f) as usize;
            if count > 4 {
                return None;
            }
            let len = data.get(2..2 + count)?.iter().fold(0usize, |acc, b| (acc << 8) | *b as usize);
            Some((tag, 2 + count, Some(len)))
        }
    }
}

/// The first element of `data` (definite length, as [`to_der`] leaves everything) and what follows.
pub fn read(data: &[u8]) -> Option<(Node<'_>, &[u8])> {
    let (tag, head, len) = header(data)?;
    let end = head.checked_add(len?)?;
    Some((Node { tag, body: data.get(head..end)?, raw: &data[..end] }, &data[end..]))
}

/// Every element in `data`, back to back.
pub fn read_all(mut data: &[u8]) -> Option<Vec<Node<'_>>> {
    let mut out = Vec::new();
    while !data.is_empty() {
        let (node, rest) = read(data)?;
        out.push(node);
        data = rest;
    }
    Some(out)
}

impl<'a> Node<'a> {
    pub fn children(&self) -> Option<Vec<Node<'a>>> {
        read_all(self.body)
    }

    /// The bytes of an octet string, whole or (an implicitly tagged one) still in pieces.
    pub fn octets(&self) -> Option<Vec<u8>> {
        if self.tag & 0x20 == 0 {
            return Some(self.body.to_vec());
        }
        let mut out = Vec::with_capacity(self.body.len());
        for piece in self.children()? {
            out.extend_from_slice(piece.body);
        }
        Some(out)
    }
}

pub fn tlv(tag: u8, parts: &[&[u8]]) -> Vec<u8> {
    let len: usize = parts.iter().map(|p| p.len()).sum();
    let mut out = Vec::with_capacity(len + 6);
    out.push(tag);
    if len < 0x80 {
        out.push(len as u8);
    } else {
        let bytes = len.to_be_bytes();
        let skip = bytes.iter().take_while(|b| **b == 0).count();
        out.push(0x80 | (bytes.len() - skip) as u8);
        out.extend_from_slice(&bytes[skip..]);
    }
    for part in parts {
        out.extend_from_slice(part);
    }
    out
}

/// The first element of `ber` with every length definite and every octet string whole. Contents of
/// primitive elements are copied as they are, so a DER certificate inside comes out unchanged.
/// Anything after the element (padding some gateways add) is dropped.
pub fn to_der(ber: &[u8]) -> Option<Vec<u8>> {
    convert(ber, 0).map(|(der, _)| der)
}

fn convert(data: &[u8], depth: usize) -> Option<(Vec<u8>, usize)> {
    if depth > MAX_DEPTH {
        return None;
    }
    let (tag, head, len) = header(data)?;
    let constructed = tag & 0x20 != 0;
    if !constructed {
        let end = head.checked_add(len?)?;
        return Some((tlv(tag, &[data.get(head..end)?]), end));
    }
    let mut at = head;
    let limit = match len {
        Some(len) => {
            let end = head.checked_add(len)?;
            data.get(..end)?;
            Some(end)
        }
        None => None,
    };
    let mut body = Vec::new();
    loop {
        match limit {
            Some(end) if at == end => break,
            Some(end) if at > end => return None,
            None if data.get(at..at + 2)? == [0, 0] => {
                at += 2;
                break;
            }
            _ => {}
        }
        let (child, used) = convert(&data[at..limit.unwrap_or(data.len())], depth + 1)?;
        if tag == OCTETS | 0x20 {
            body.extend_from_slice(read(&child)?.0.body);
        } else {
            body.extend_from_slice(&child);
        }
        at += used;
    }
    let tag = if tag == OCTETS | 0x20 { OCTETS } else { tag };
    Some((tlv(tag, &[&body]), at))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn indefinite_lengths_and_split_octets_become_der() {
        // SEQUENCE (indefinite) { OCTET STRING (indefinite, "ab" "c"), INTEGER 5 }
        let ber = [0x30, 0x80, 0x24, 0x80, 4, 2, b'a', b'b', 4, 1, b'c', 0, 0, 2, 1, 5, 0, 0, 0xff];
        assert_eq!(to_der(&ber).unwrap(), [0x30, 8, 4, 3, b'a', b'b', b'c', 2, 1, 5]);
    }

    #[test]
    fn long_lengths_round_trip() {
        for len in [0, 127, 128, 255, 256, 70_000] {
            let made = tlv(OCTETS, &[&vec![7u8; len]]);
            assert_eq!(read(&made).unwrap().0.body.len(), len);
            assert_eq!(to_der(&made).unwrap(), made);
        }
    }

    #[test]
    fn hostile_input_is_refused_not_a_panic() {
        assert!(to_der(&[]).is_none());
        assert!(to_der(&[0x30]).is_none());
        assert!(to_der(&[0x30, 0x84, 0xff, 0xff, 0xff, 0xff]).is_none());
        assert!(to_der(&[0x04, 0x80, 0, 0]).is_none(), "a primitive cannot be indefinite");
        assert!(to_der(&[0x30, 3, 4, 5, 1]).is_none(), "a child longer than its parent");
        assert!(to_der(&[0x30, 0x80].repeat(5000)).is_none(), "endless nesting");
        for n in 0..300usize {
            let bytes: Vec<u8> = (0..n).map(|i| (i * 31 + n * 7) as u8).collect();
            let _ = to_der(&bytes);
            let _ = read_all(&bytes);
        }
    }
}

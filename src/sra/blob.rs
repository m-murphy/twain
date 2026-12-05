//! One blob's payload after the checksum trailer: v2 framing, the transform chain (`BlobHeaders`)
//! and the row map (`PageMap`).
//!
//! Source: `ncbi-vdb` `libs/vdb/blob.c` (`VBlobCreateFromData_v2`, `decode_header_byte_v2`,
//! `decode_header_v2_{0..3}`, `VBlobCreateFromData_v1`, `VBlobSerialize`), `libs/vdb/blob-headers.c` (`BlobHeadersCreateFromData`,
//! `deserialize_v0`), `libs/kdb/page-map.c` (`PageMapDeserialize`, `PageMapDeserialize_v0`,
//! `PageMapDeserialize_v1`), `libs/klib/vlen-encode.c` (`vlen_decode1`, `vlen_decodeU1`).
//!
//! Framing byte 0 is `10 vv b aaa`: `vv` selects how wide the header/map size fields are
//! (`0x80` u8/u8, `0x90` u8/u16, `0xA0` u8/u32, `0xB0` u32/u32), `b` is the data byte order and
//! `aaa` the number of valid bits in the last data byte (0 = all 8). The page map maps rows to
//! *data records*: identical neighbouring rows may share one stored record (`data_run`), so the
//! data holds one copy per record, not per row.
//!
//! Byte 0 with the top bit clear is legacy v1 framing, which current loaders still write
//! (`VBlobSerialize`) for a blob with no transform headers whose rows all have their own data of
//! one fixed length, e.g. a raw READ column of equal-length spots: `0 ll aaa bb`, where `bb` is the
//! byte order (`VByteOrder`: 2 little, 3 big endian), `aaa` the padding bits of the last data byte
//! and `ll` the row-length code (0/1/2: the row length follows in 1/2/4 little-endian bytes; 3: rows
//! of one element, no length bytes). No headers or page map follow; the data starts right after.

use super::SraError;
use flate2::{Decompress, FlushDecompress, Status};

/// One transform frame of `BlobHeaders`, in decode order (the first frame belongs to the last
/// encoder, which is the first decoder).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct Frame {
    pub(crate) flags: u8,
    pub(crate) version: u8,
    /// Decoded size in bytes of this stage's output.
    pub(crate) osize: u64,
    pub(crate) ops: Vec<u8>,
    pub(crate) args: Vec<i64>,
}

impl Frame {
    /// The encoder skipped this stage: its output is its input, unchanged.
    pub(crate) fn skipped(&self) -> bool {
        self.flags & 1 != 0
    }
}

/// A v2-framed blob, borrowing its data from the payload.
#[derive(Debug)]
pub(crate) struct Framed<'a> {
    pub(crate) frames: Vec<Frame>,
    /// `None` when the blob has no page map.
    pub(crate) page_map: Option<PageMap>,
    pub(crate) data: &'a [u8],
    /// Bits of `data` that are elements (the rest is padding in the last byte).
    pub(crate) data_bits: u64,
    pub(crate) big_endian: bool,
    /// Legacy v1 framing: no transform headers, so only a raw column can decode it (NCBI hands
    /// decoders a version-0 dummy header, which every codec rejects).
    pub(crate) v1: bool,
}

/// Rows of one blob as run-length `(length, rows)` pairs, plus optional data runs: record `j` is
/// shared by the next `data_run[j]` rows. Without data runs every row has its own record.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct PageMap {
    pub(crate) lengths: Vec<(u64, u64)>,
    pub(crate) data_run: Option<Vec<u64>>,
}

impl PageMap {
    /// Every row holds its own `row_len` elements (used for blobs without a page map).
    pub(crate) fn fixed(row_len: u64, rows: u64) -> PageMap {
        PageMap { lengths: vec![(row_len, rows)], data_run: None }
    }

    /// Calls `f(record_len, rows_sharing_it)` for every data record in order, checking that the
    /// runs cover `rows` exactly and never straddle a change of row length.
    pub(crate) fn for_each_record(
        &self,
        rows: u64,
        column: &str,
        mut f: impl FnMut(u64, u64),
    ) -> Result<(), SraError> {
        let bad = |d: String| SraError::corrupt(column, format!("page map: {d}"));
        let total: u64 = self.lengths.iter().map(|&(_, r)| r).sum();
        if total != rows {
            return Err(bad(format!("row lengths cover {total} rows, the blob holds {rows}")));
        }
        match &self.data_run {
            None => {
                for &(len, run) in &self.lengths {
                    for _ in 0..run {
                        f(len, 1);
                    }
                }
            }
            Some(runs) => {
                let mut runs = runs.iter().copied();
                for &(len, mut left) in &self.lengths {
                    while left > 0 {
                        let run = runs.next().ok_or_else(|| bad("data runs end early".into()))?;
                        if run == 0 || run > left {
                            return Err(bad("a data run straddles a change of row length".into()));
                        }
                        f(len, run);
                        left -= run;
                    }
                }
                if runs.next().is_some() {
                    return Err(bad("more data runs than rows".into()));
                }
            }
        }
        Ok(())
    }
}

/// Parses the payload of a blob holding `rows` rows of `elem_bits`-bit elements.
pub(crate) fn parse<'a>(payload: &'a [u8], rows: u64, elem_bits: u64, column: &str) -> Result<Framed<'a>, SraError> {
    let bad = |d: &str| SraError::corrupt(column, d.to_string());
    let Some(&b0) = payload.first() else { return Err(bad("empty blob")) };
    if b0 & 0x80 == 0 {
        return parse_v1(payload, rows, elem_bits, column);
    }
    if b0 >> 6 != 2 {
        return Err(bad(&format!("bad blob header byte {b0:#04x}")));
    }
    let adjust = u64::from((8 - (b0 & 7)) & 7);
    let big_endian = b0 & 0x08 != 0;
    let u = |at: usize, n: usize| -> Result<usize, SraError> {
        let b = payload.get(at..at + n).ok_or_else(|| bad("truncated blob header"))?;
        Ok(b.iter().rev().fold(0usize, |acc, &x| acc << 8 | x as usize))
    };
    let (hsize, msize, off) = match (b0 >> 4) & 3 {
        0 => (u(1, 1)?, u(2, 1)?, 3usize),
        1 => (u(1, 1)?, u(2, 2)?, 4),
        2 => (u(1, 1)?, u(2, 4)?, 6),
        _ => (u(1, 4)?, u(5, 4)?, 9),
    };
    let data_at = off
        .checked_add(hsize)
        .and_then(|x| x.checked_add(msize))
        .filter(|&x| x <= payload.len())
        .ok_or_else(|| bad("blob headers and page map run past the blob"))?;
    let frames = if hsize > 0 { parse_headers(&payload[off..off + hsize], column)? } else { Vec::new() };
    let page_map = if msize > 0 { Some(parse_page_map(&payload[off + hsize..data_at], rows, column)?) } else { None };
    let data = &payload[data_at..];
    let data_bits =
        (data.len() as u64 * 8).checked_sub(adjust).ok_or_else(|| bad("padding bits but no data"))?;
    Ok(Framed { frames, page_map, data, data_bits, big_endian, v1: false })
}

/// `VBlobCreateFromData_v1`: a fixed row length and the data, no headers or page map.
fn parse_v1<'a>(payload: &'a [u8], rows: u64, elem_bits: u64, column: &str) -> Result<Framed<'a>, SraError> {
    let bad = |d: &str| SraError::corrupt(column, d.to_string());
    let b0 = payload[0];
    let adjust = u64::from((b0 >> 2) & 7);
    let len_bytes = [1usize, 2, 4, 0][usize::from((b0 >> 5) & 3)];
    let row_len = match len_bytes {
        0 => 1,
        n => {
            let b = payload.get(1..1 + n).ok_or_else(|| bad("truncated v1 blob header"))?;
            b.iter().rev().fold(0u64, |acc, &x| acc << 8 | u64::from(x))
        }
    };
    let data = &payload[1 + len_bytes..];
    let data_bits =
        (data.len() as u64 * 8).checked_sub(adjust).ok_or_else(|| bad("padding bits but no data"))?;
    let elems = data_bits / elem_bits.max(1);
    // A 4-byte row length that disagrees with the data is "badly formed"; NCBI re-derives it from
    // the element and row counts.
    let row_len = if len_bytes == 4 && row_len.checked_mul(rows) != Some(elems) && rows != 0 {
        elems / rows
    } else {
        row_len
    };
    Ok(Framed {
        frames: Vec::new(),
        page_map: Some(PageMap::fixed(row_len, rows)),
        data,
        data_bits,
        big_endian: b0 & 3 == 3,
        v1: true,
    })
}

/// Signed vlen (`vlen_decode1`): first byte `C S xxxxxx`, then 7-bit groups, big-endian.
fn svl(b: &[u8], p: &mut usize) -> Option<i64> {
    let x = *b.get(*p)?;
    *p += 1;
    let neg = x & 0x40 != 0;
    let mut y = u64::from(x & 0x3F);
    let mut more = x & 0x80 != 0;
    let mut n = 1;
    while more {
        let x = *b.get(*p)?;
        *p += 1;
        n += 1;
        if n > 10 {
            return None;
        }
        y = y << 7 | u64::from(x & 0x7F);
        more = x & 0x80 != 0;
    }
    let y = y as i64;
    Some(if neg { y.wrapping_neg() } else { y })
}

/// Unsigned vlen (`vlen_decodeU1`): 7-bit groups, big-endian, bit 7 = more follow.
fn uvl(b: &[u8], p: &mut usize) -> Option<u64> {
    let mut y = 0u64;
    for n in 0..10 {
        let x = *b.get(*p)?;
        *p += 1;
        y = y << 7 | u64::from(x & 0x7F);
        if x & 0x80 == 0 {
            return Some(y);
        }
        if n == 9 {
            break;
        }
    }
    None
}

fn parse_headers(b: &[u8], column: &str) -> Result<Vec<Frame>, SraError> {
    let bad = || SraError::corrupt(column, "malformed blob headers");
    if b[0] != 0 {
        return Err(SraError::UnsupportedCodec {
            column: column.to_string(),
            codec: format!("blob headers version {}", b[0]),
        });
    }
    let mut p = 1;
    let mut frames = Vec::new();
    while p < b.len() {
        let (flags, version) = (*b.get(p).ok_or_else(bad)?, *b.get(p + 1).ok_or_else(bad)?);
        p += 2;
        let mut next = || svl(b, &mut p).ok_or_else(bad);
        let _fmt = next()?;
        let osize = next()? as u32 as u64;
        let (nops, nargs) = (next()?, next()?);
        let nops = usize::try_from(nops).ok().filter(|&n| n <= b.len()).ok_or_else(bad)?;
        let ops = b.get(p..p + nops).ok_or_else(bad)?.to_vec();
        p += nops;
        let nargs = usize::try_from(nargs).ok().filter(|&n| n <= b.len()).ok_or_else(bad)?;
        let args = (0..nargs).map(|_| svl(b, &mut p).ok_or_else(bad)).collect::<Result<_, _>>()?;
        frames.push(Frame { flags, version, osize, ops, args });
    }
    Ok(frames)
}

fn parse_page_map(b: &[u8], rows: u64, column: &str) -> Result<PageMap, SraError> {
    let bad = |d: &str| SraError::corrupt(column, format!("page map: {d}"));
    let (version, variant) = (b[0] >> 2, b[0] & 3);
    match version {
        0 | 1 => {}
        2 => {
            return Err(SraError::UnsupportedCodec {
                column: column.to_string(),
                codec: "random-access page map".into(),
            })
        }
        v => return Err(bad(&format!("unknown version {v}"))),
    }
    // Plain header fields: variant 0 `row_len`, 1 `row_len, data_recs`, 2 `leng_recs`,
    // 3 `leng_recs, data_recs`. In version 1 the arrays after them are one raw-DEFLATE stream.
    let mut p = 1;
    let mut field = || uvl(b, &mut p).ok_or_else(|| bad("truncated header"));
    let (a, c) = match variant {
        0 | 2 => (field()?, 0),
        _ => (field()?, field()?),
    };
    let inflated;
    let (arrays, mut q) = if version == 1 && variant != 0 {
        // Each array entry is at most 5 bytes (`PageMapDeserialize_v1`).
        let entries = match variant {
            1 => c,
            2 => 2 * a,
            _ => 2 * a + c,
        };
        let cap = entries.checked_mul(5).filter(|&n| n <= 1 << 31).ok_or_else(|| bad("too many entries"))?;
        inflated = inflate_bounded(&b[p..], cap as usize, column)?;
        (inflated.as_slice(), 0)
    } else {
        (b, p)
    };
    let mut array = |n: u64| -> Result<Vec<u64>, SraError> {
        if n > arrays.len() as u64 {
            return Err(bad("array longer than the page map"));
        }
        (0..n).map(|_| uvl(arrays, &mut q).ok_or_else(|| bad("truncated array"))).collect()
    };
    let pm = match variant {
        0 => PageMap { lengths: vec![(a, rows)], data_run: None },
        1 => PageMap { lengths: vec![(a, rows)], data_run: Some(array(c)?) },
        _ => {
            let lens = array(a)?;
            let runs = array(a)?;
            let data_run = if variant == 3 { Some(array(c)?) } else { None };
            PageMap { lengths: lens.into_iter().zip(runs).collect(), data_run }
        }
    };
    Ok(pm)
}

/// Raw-DEFLATE `input` (which must end the stream) into a new buffer of at most `cap` bytes.
fn inflate_bounded(input: &[u8], cap: usize, column: &str) -> Result<Vec<u8>, SraError> {
    let mut out = Vec::with_capacity(cap + 1);
    let status = Decompress::new(false)
        .decompress_vec(input, &mut out, FlushDecompress::Finish)
        .map_err(|e| SraError::corrupt(column, format!("page map DEFLATE: {e}")))?;
    if status != Status::StreamEnd || out.len() > cap {
        return Err(SraError::corrupt(column, "page map DEFLATE stream is malformed or too long"));
    }
    Ok(out)
}

/// Raw-DEFLATE `input` into `out` (cleared, allocation reused), which must come to exactly
/// `osize` bytes and end the stream. Returns the input bytes consumed.
pub(crate) fn inflate_exact(
    z: &mut Decompress,
    input: &[u8],
    osize: usize,
    out: &mut Vec<u8>,
    column: &str,
) -> Result<usize, SraError> {
    z.reset(false);
    out.clear();
    // One spare byte so an over-long stream shows up as output, not as a full buffer.
    out.reserve(osize + 1);
    let status = z
        .decompress_vec(input, out, FlushDecompress::Finish)
        .map_err(|e| SraError::corrupt(column, format!("DEFLATE: {e}")))?;
    if status != Status::StreamEnd || out.len() != osize {
        return Err(SraError::corrupt(
            column,
            format!("DEFLATE gave {} bytes{}, the blob header says {osize}", out.len(), match status {
                Status::StreamEnd => "",
                _ => " without ending",
            }),
        ));
    }
    Ok(z.total_in() as usize)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn vlen_examples() {
        // notes §7: `83 24` = 3*128 + 36 = 420.
        let mut p = 0;
        assert_eq!(svl(&[0x83, 0x24], &mut p), Some(420));
        let mut p = 0;
        assert_eq!(svl(&[0x41], &mut p), Some(-1));
        let mut p = 0;
        assert_eq!(uvl(&[0x81, 0x00], &mut p), Some(128));
        let mut p = 0;
        assert_eq!(uvl(&[0x80; 11], &mut p), None);
    }

    #[test]
    fn real_altread_blob_header() {
        // notes §7: ALTREAD blob 0 of SRR33216516 starts `80 08 14 | 00 00 01 00 83 24 00 00`.
        let mut payload = vec![0x80, 0x08, 0x14, 0x00, 0x00, 0x01, 0x00, 0x83, 0x24, 0x00, 0x00];
        payload.extend([0u8; 20]);
        let hdr = parse_headers(&payload[3..11], "ALTREAD").unwrap();
        assert_eq!(hdr, vec![Frame { flags: 0, version: 1, osize: 420, ops: vec![], args: vec![] }]);
    }

    #[test]
    fn data_runs_must_not_straddle_lengths() {
        let pm = PageMap { lengths: vec![(3, 2), (5, 2)], data_run: Some(vec![1, 2, 1]) };
        assert!(pm.for_each_record(4, "C", |_, _| {}).is_err());
        let pm = PageMap { lengths: vec![(3, 2), (5, 2)], data_run: Some(vec![2, 1, 1]) };
        let mut recs = Vec::new();
        pm.for_each_record(4, "C", |l, r| recs.push((l, r))).unwrap();
        assert_eq!(recs, [(3, 2), (5, 1), (5, 1)]);
        assert!(pm.for_each_record(5, "C", |_, _| {}).is_err());
    }

    #[test]
    fn v1_framing_row_length_codes() {
        let rows_of = |f: &Framed| {
            let mut v = Vec::new();
            let rows = f.page_map.as_ref().unwrap().lengths.iter().map(|l| l.1).sum();
            f.page_map.as_ref().unwrap().for_each_record(rows, "C", |l, r| v.push((l, r))).unwrap();
            v
        };
        // Real READ blob byte 0 of SRR33216370: 0x22 = little endian, no padding, 2-byte row length.
        let mut p = vec![0x22, 0x2E, 0x01];
        p.extend([0u8; 302]); // 4 rows x 302 2na bases
        let f = parse(&p, 4, 2, "READ").unwrap();
        assert!(f.v1 && f.frames.is_empty() && !f.big_endian);
        assert_eq!((rows_of(&f), f.data_bits), (vec![(302, 1); 4], 302 * 4 * 2));
        // 0x32 (SRR33216511): 4 padding bits in the last byte (2 rows x 3 bases = 12 bits).
        let f = parse(&[0x32, 3, 0, 0xAB, 0xC0], 2, 2, "READ").unwrap();
        assert_eq!((rows_of(&f), f.data_bits), (vec![(3, 1); 2], 12));
        // Code 3: rows of one element, no length bytes; byte order 3 = big endian.
        let f = parse(&[0x63 | 0x0, 1, 2, 3, 4], 4, 8, "C").unwrap();
        assert_eq!((rows_of(&f), f.data, f.big_endian), (vec![(1, 1); 4], &[1u8, 2, 3, 4][..], true));
        // Code 2: a 4-byte row length that disagrees with the data is re-derived from it.
        let f = parse(&[0x42, 9, 0, 0, 0, 1, 2, 3, 4, 5, 6, 7, 8], 4, 8, "C").unwrap();
        assert_eq!(rows_of(&f), vec![(2, 1); 4]);
        assert!(matches!(parse(&[0x22, 0x2E], 4, 2, "READ"), Err(SraError::Corrupt { .. })));
        assert!(matches!(parse(&[0x1C], 4, 2, "READ"), Err(SraError::Corrupt { .. })));
    }
}

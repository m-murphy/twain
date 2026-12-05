//! Blob-at-a-time column cursor: holds one column's current blob, decoded, and slices rows out
//! of it. Each column has its own cursor because blob boundaries differ between columns.
//!
//! Decode chains follow `ncbi-vdb` `interfaces/vdb/vdb.vschema` (`physical` encodings):
//! raw (no `expr`), `zip_encoding` (`libs/vxf/unzip.c`: `unzip_func_v1`, `unzip_func_v2`) and
//! `delta_average_zip_encoding` (`unzip`, then `libs/vdb/delta_average.c`: `undelta_average`).
//! `izip_encoding` (`libs/vxf/irzip.c`, `iunzip.c`) is in [`super::izip`].

use super::blob::{self, Frame, PageMap};
use super::column::{Codec, Column};
use super::izip;
use super::{ReadAt, SraError};
use flate2::Decompress;

/// One row: `len` elements starting at element `off` of `data`.
pub(crate) struct Row<'a> {
    pub(crate) data: &'a [u8],
    pub(crate) off: u64,
    pub(crate) len: u64,
}

impl<'a> Row<'a> {
    /// The row's bytes, for byte-aligned elements of `elem_bytes` bytes.
    pub(crate) fn bytes(&self, elem_bytes: usize) -> &'a [u8] {
        let start = self.off as usize * elem_bytes;
        &self.data[start..start + self.len as usize * elem_bytes]
    }

    /// The row's bytes, for one-byte elements.
    pub(crate) fn into_bytes(self) -> &'a [u8] {
        self.bytes(1)
    }
}

pub(crate) struct ColumnCursor {
    elem_bits: u64,
    /// Loaded blob index and its row range.
    blob: Option<usize>,
    start_id: i64,
    end_id: i64,
    /// The stored payload (checksum stripped).
    raw: Vec<u8>,
    /// Decoded data, unless the column is raw (then the data stays in `raw` at `raw_data`).
    decoded: Vec<u8>,
    scratch: Vec<u8>,
    raw_data: Option<(usize, usize)>,
    /// Per row of the blob: (element offset, element count).
    rows: Vec<(u64, u64)>,
    z: Decompress,
    /// Blobs whose checksum was verified.
    pub(crate) verified: u64,
}

impl ColumnCursor {
    pub(crate) fn new(col: &Column) -> Result<ColumnCursor, SraError> {
        let elem_bits = super::elem_bits(&col.elem_type)
            .ok_or_else(|| SraError::layout(format!("{} holds {:?}", col.name, col.elem_type)))?
            as u64;
        Ok(ColumnCursor {
            elem_bits,
            blob: None,
            start_id: 0,
            end_id: 0,
            raw: Vec::new(),
            decoded: Vec::new(),
            scratch: Vec::new(),
            raw_data: None,
            rows: Vec::new(),
            z: Decompress::new(false),
            verified: 0,
        })
    }

    /// Bytes held in this cursor's buffers (allocated capacity).
    pub(crate) fn retained_bytes(&self) -> usize {
        self.raw.capacity()
            + self.decoded.capacity()
            + self.scratch.capacity()
            + self.rows.capacity() * std::mem::size_of::<(u64, u64)>()
    }

    /// Row `row` of `col`, loading and decoding its blob if the current one doesn't hold it.
    pub(crate) fn row<R: ReadAt + ?Sized>(&mut self, col: &Column, r: &R, row: i64) -> Result<Row<'_>, SraError> {
        if self.blob.is_none() || row < self.start_id || row >= self.end_id {
            let next = self.blob.map(|b| b + 1).filter(|&b| b < col.blobs.len() && col.blobs[b].start_id == row);
            let i = next
                .or_else(|| col.blob_for_row(row))
                .ok_or_else(|| SraError::corrupt(&col.name, format!("no blob holds row {row}")))?;
            self.load(col, r, i)?;
        }
        let (off, len) = self.rows[(row - self.start_id) as usize];
        let data = match self.raw_data {
            Some((a, b)) => &self.raw[a..b],
            None => &self.decoded[..],
        };
        Ok(Row { data, off, len })
    }

    fn load<R: ReadAt + ?Sized>(&mut self, col: &Column, r: &R, i: usize) -> Result<(), SraError> {
        self.blob = None;
        let loc = col.blobs[i];
        if col.read_blob(r, i, &mut self.raw)? {
            self.verified += 1;
        }
        let name = col.name.as_str();
        let framed = blob::parse(&self.raw, loc.rows, self.elem_bits, name)?;
        if framed.v1 && col.codec != Codec::Raw {
            let codec = "v1 blob framing of an encoded column".to_string();
            return Err(SraError::UnsupportedCodec { column: name.to_string(), codec });
        }
        let page_map = match framed.page_map {
            Some(pm) => pm,
            None => match col.row_len {
                Some(n) => PageMap::fixed(n, loc.rows),
                None => return Err(SraError::corrupt(name, "blob without a page map in a variable-length column")),
            },
        };
        if framed.big_endian && self.elem_bits > 8 {
            return Err(SraError::UnsupportedCodec { column: name.to_string(), codec: "big-endian blob data".into() });
        }
        let unsupported = |codec: String| SraError::UnsupportedCodec { column: name.to_string(), codec };
        let mut frames = framed.frames.iter();
        let mut next_frame = || frames.next().ok_or_else(|| SraError::corrupt(name, "blob lacks a transform header"));

        let data_bits = match col.codec {
            Codec::Raw => {
                let at = self.raw.len() - framed.data.len();
                self.raw_data = Some((at, self.raw.len()));
                framed.data_bits
            }
            Codec::Zip | Codec::DeltaAverageZip => {
                self.raw_data = None;
                let zip = next_frame()?;
                let bits = unzip(&mut self.z, zip, framed.data, framed.data_bits, &mut self.decoded, name)?;
                if col.codec == Codec::DeltaAverageZip {
                    let frame = next_frame()?;
                    if !frame.skipped() && frame.args.first().is_some_and(|&n| n > 0) {
                        std::mem::swap(&mut self.decoded, &mut self.scratch);
                        undelta_average(frame, &page_map, loc.rows, &self.scratch, &mut self.decoded, name)?;
                    }
                }
                bits
            }
            Codec::Izip => {
                self.raw_data = None;
                let frame = next_frame()?;
                let elem_bytes = (self.elem_bits / 8) as usize;
                if !self.elem_bits.is_multiple_of(8) {
                    return Err(unsupported(format!("izip_encoding on {}-bit elements", self.elem_bits)));
                }
                izip::iunzip(&mut self.z, frame, framed.data, framed.data_bits, elem_bytes, &mut self.decoded, &mut self.scratch, name)?
            }
        };

        self.rows.clear();
        let mut off = 0u64;
        let rows = &mut self.rows;
        page_map.for_each_record(loc.rows, name, |len, run| {
            for _ in 0..run {
                rows.push((off, len));
            }
            off = off.saturating_add(len);
        })?;
        if off.checked_mul(self.elem_bits) != Some(data_bits) {
            return Err(SraError::corrupt(
                name,
                format!("blob at row {} holds {data_bits} data bits, its page map needs {off} elements", loc.start_id),
            ));
        }
        self.start_id = loc.start_id;
        self.end_id = loc.end_id();
        self.blob = Some(i);
        Ok(())
    }
}

/// `unzip`: frame version 1 (byte-aligned output) or 2 (`args[0]` = valid bits of the last
/// byte). A skipped frame passes the data through. Returns the decoded data bits.
fn unzip(
    z: &mut Decompress,
    frame: &Frame,
    data: &[u8],
    data_bits: u64,
    out: &mut Vec<u8>,
    column: &str,
) -> Result<u64, SraError> {
    if frame.skipped() {
        out.clear();
        out.extend_from_slice(data);
        return Ok(data_bits);
    }
    let trailing = match frame.version {
        1 => 0,
        2 => frame.args.first().copied().unwrap_or(0),
        v => {
            return Err(SraError::UnsupportedCodec { column: column.to_string(), codec: format!("zip_encoding v{v}") })
        }
    };
    if !(0..8).contains(&trailing) {
        return Err(SraError::corrupt(column, format!("zip trailing bits {trailing}")));
    }
    let osize = usize::try_from(frame.osize).map_err(|_| SraError::corrupt(column, "oversized blob"))?;
    blob::inflate_exact(z, data, osize, out, column)?;
    let bits = osize as u64 * 8;
    Ok(if trailing == 0 { bits } else { bits.saturating_sub(8 - trailing as u64) })
}

/// `undelta_average` (frame version 1, `args = [max_rl_bytes, elem_bytes]`, `ops` = the
/// per-position averages): every stored data record's byte `k` is `avg[k] - stored`. Walks data
/// records in page-map order, not rows: a record shared by a run of rows counts once.
fn undelta_average(
    frame: &Frame,
    page_map: &PageMap,
    rows: u64,
    input: &[u8],
    out: &mut Vec<u8>,
    column: &str,
) -> Result<(), SraError> {
    let bad = |d: &str| SraError::corrupt(column, format!("delta_average: {d}"));
    if frame.version != 1 || frame.args.len() < 2 {
        return Err(SraError::UnsupportedCodec {
            column: column.to_string(),
            codec: format!("delta_average v{} with {} args", frame.version, frame.args.len()),
        });
    }
    let (max_rl, elem_bytes) = (frame.args[0] as u64, frame.args[1]);
    let avg = &frame.ops;
    if avg.len() as u64 != max_rl || !(1..=8).contains(&elem_bytes) {
        return Err(bad("header doesn't match its averages"));
    }
    out.clear();
    out.reserve(input.len());
    let mut p = 0usize;
    let mut err = None;
    page_map.for_each_record(rows, column, |len, _| {
        let n = len.saturating_mul(elem_bytes as u64);
        if err.is_some() {
            return;
        }
        if n > max_rl || p as u64 + n > input.len() as u64 {
            err = Some(bad("record longer than its averages or the data"));
            return;
        }
        let n = n as usize;
        out.extend(input[p..p + n].iter().zip(avg).map(|(&s, &a)| a.wrapping_sub(s)));
        p += n;
    })?;
    if let Some(e) = err {
        return Err(e);
    }
    if p != input.len() {
        return Err(bad("records don't cover the data"));
    }
    Ok(())
}

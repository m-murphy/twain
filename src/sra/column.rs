//! Physical columns: metadata, block index and checksummed blob reads.
//!
//! Source: `ncbi-vdb` `libs/kdb/colfmt.h` (`KColumnHdr`, `KColLocDesc`, block types),
//! `libs/kdb/rcolumn.c`, `rcolidx.c`, `rcolidx0.c` (`KRColumnIdx0Inflate`), `rcolidx1.c`,
//! `rcolidx2.c`, `ridxblk.c` (`KColIdxBlockInit`, `KColBlockLocEntryCount`),
//! `libs/kdb/RColumnBlob.cpp` (`openRead`), `libs/kdb/ColumnBlob.hpp` (`validateCRC32`,
//! `validateMD5`), `libs/vdb/phys-load.c` (column `schema@type`/`schema@expr`).
//!
//! A column directory holds `idx` (v2/v3 header), `idx1` (block locators), `idx0` (directly
//! indexed blobs), `idx2` (blocks of blob locations), `data` (the blobs) and `md/cur`. Index files
//! may carry trailing bytes (an append-mode MD5 context), so every read is bounded by the header's
//! counts and `*_eof` fields, never by file size.

use super::bytes::{byte_order, Cursor};
use super::kar::Kar;
use super::meta::Metadata;
use super::{crc32, md5, ReadAt, SraError};

/// Per-blob checksum trailer, from the `idx` header.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Checksum {
    None,
    Crc32,
    Md5,
}

impl Checksum {
    pub(crate) fn trailer_len(self) -> u64 {
        match self {
            Checksum::None => 0,
            Checksum::Crc32 => 4,
            Checksum::Md5 => 16,
        }
    }
}

/// The physical encoding named by the column's `schema@expr`, as a decode chain
/// (`interfaces/vdb/vdb.vschema`). Decoders arrive with the row cursor.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Codec {
    /// No `expr`: the framed data are the elements.
    Raw,
    /// `zip_encoding`: raw DEFLATE.
    Zip,
    /// `delta_average_zip_encoding`: unzip, then undo the per-position delta-average.
    DeltaAverageZip,
    /// `izip_encoding`: `iunzip` (izip v0, irzip v1..3).
    Izip,
}

impl Codec {
    /// Parses `<T>name#ver<args>`; `Err` carries the unrecognised encoding name.
    fn from_expr(expr: Option<&str>) -> Result<Codec, String> {
        let Some(expr) = expr else { return Ok(Codec::Raw) };
        let mut s = expr.trim();
        if let Some(rest) = s.strip_prefix('<') {
            s = rest.split_once('>').map_or("", |(_, r)| r);
        }
        let name = s.split(['#', '<', ' ']).next().unwrap_or("").trim();
        match name {
            "zip_encoding" => Ok(Codec::Zip),
            "delta_average_zip_encoding" => Ok(Codec::DeltaAverageZip),
            "izip_encoding" => Ok(Codec::Izip),
            _ => Err(expr.to_string()),
        }
    }
}

/// Where one blob lives and which rows it holds.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct BlobLoc {
    pub(crate) start_id: i64,
    pub(crate) rows: u64,
    /// Offset in the column's `data` file.
    pub(crate) offset: u64,
    /// Stored size, including the checksum trailer.
    pub(crate) size: u64,
}

impl BlobLoc {
    pub(crate) fn end_id(&self) -> i64 {
        self.start_id + self.rows as i64
    }
}

// `codec`, `swap`, `data_pos`, `blob_for_row` and `read_blob` serve the blob-at-a-time row cursor.
#[cfg_attr(not(test), allow(dead_code))]
#[derive(Debug)]
pub(crate) struct Column {
    pub(crate) name: String,
    /// Element type from `schema@type`, e.g. `INSDC:2na:packed`.
    pub(crate) elem_type: String,
    pub(crate) codec: Codec,
    /// Fixed row length in elements (`row-len`), when the column has one.
    pub(crate) row_len: Option<u64>,
    pub(crate) checksum: Checksum,
    /// Byte order of multi-byte index fields and the CRC trailer.
    pub(crate) swap: bool,
    /// Absolute position of the `data` file in the archive.
    data_pos: u64,
    /// Sorted, contiguous blob locations.
    pub(crate) blobs: Vec<BlobLoc>,
}

/// One directory's `md5` file (`"<hex32> *<name>\n"` lines, `KMD5SumFmt`), used to check the
/// small files read whole: metadata and index. Blob data has its own per-blob checksums.
pub(crate) struct Md5Sums {
    dir: String,
    sums: Vec<(String, String)>,
}

impl Md5Sums {
    pub(crate) fn load<R: ReadAt + ?Sized>(kar: &Kar, r: &R, dir: &str) -> Result<Md5Sums, SraError> {
        let path = join(dir, "md5");
        let mut sums = Vec::new();
        if let Some(buf) = kar.read_file(r, &path)? {
            for line in String::from_utf8_lossy(&buf).lines() {
                let Some((hex, name)) = line.split_once(' ') else { continue };
                let name = name.strip_prefix('*').unwrap_or(name);
                if hex.len() == 32 {
                    sums.push((name.to_string(), hex.to_ascii_lowercase()));
                }
            }
        }
        Ok(Md5Sums { dir: dir.to_string(), sums })
    }

    /// Reads `name` in this directory, verifying its MD5 when the `md5` file lists it.
    pub(crate) fn read<R: ReadAt + ?Sized>(&self, kar: &Kar, r: &R, name: &str) -> Result<Option<Vec<u8>>, SraError> {
        let path = join(&self.dir, name);
        let Some(buf) = kar.read_file(r, &path)? else { return Ok(None) };
        if let Some((_, want)) = self.sums.iter().find(|(n, _)| n == name) {
            if md5::hex(&md5::md5(&buf)) != *want {
                return Err(SraError::corrupt(path, "MD5 mismatch"));
            }
        }
        Ok(Some(buf))
    }
}

pub(crate) fn join(dir: &str, name: &str) -> String {
    if dir.is_empty() {
        name.to_string()
    } else {
        format!("{dir}/{name}")
    }
}

/// Fields of the column header (`KColumnHdr`).
struct Header {
    swap: bool,
    version: u32,
    data_eof: u64,
    idx2_eof: u64,
    idx0_count: Option<u32>,
    num_blocks: u32,
    page_size: u32,
    checksum: Checksum,
}

impl Column {
    /// Opens column `name` of the table at `table_dir`: its metadata and full blob index.
    pub(crate) fn open<R: ReadAt + ?Sized>(kar: &Kar, r: &R, table_dir: &str, name: &str) -> Result<Column, SraError> {
        let dir = join(table_dir, &format!("col/{name}"));
        let sums = Md5Sums::load(kar, r, &dir)?;
        let missing = |f: &str| SraError::corrupt(name, format!("missing {f}"));

        let md = sums.read(kar, r, "md/cur")?.ok_or_else(|| missing("md/cur"))?;
        let md = Metadata::parse(&md, name)?;
        let schema = md.get("schema").ok_or_else(|| SraError::UnsupportedCodec {
            column: name.to_string(),
            codec: "pre-v2 column schema (no schema node)".to_string(),
        })?;
        let elem_type = schema.attr_str("type").unwrap_or_default();
        let expr = schema.attr_str("expr");
        let codec = Codec::from_expr(expr.as_deref())
            .map_err(|codec| SraError::UnsupportedCodec { column: name.to_string(), codec })?;
        let row_len = md.get("row-len").and_then(|n| md.uint(n));

        let idx1 = sums.read(kar, r, "idx1")?.ok_or_else(|| missing("idx1"))?;
        let (hdr, blocks_at) = read_header(kar, r, &sums, name, &idx1)?;
        if hdr.page_size == 0 {
            return Err(SraError::corrupt(name, "page size 0"));
        }

        let (data_pos, data_size) = kar.file(&join(&dir, "data"), r.len())?.unwrap_or((0, 0));
        if hdr.data_eof > data_size {
            return Err(SraError::corrupt(
                name,
                format!("truncated: data holds {data_size} bytes, index expects {}", hdr.data_eof),
            ));
        }

        let mut idx2_blobs = Vec::new();
        if hdr.num_blocks > 0 {
            let idx2 = sums.read(kar, r, "idx2")?.unwrap_or_default();
            if hdr.idx2_eof > idx2.len() as u64 {
                return Err(SraError::corrupt(name, "idx2 shorter than its recorded end"));
            }
            let idx2 = &idx2[..hdr.idx2_eof as usize];
            let mut c = Cursor::new(&idx1, hdr.swap, name);
            c.bytes(blocks_at)?;
            for _ in 0..hdr.num_blocks {
                let loc = LocDesc::read(&mut c)?;
                decode_block(name, idx2, &loc, hdr.swap, &mut idx2_blobs)?;
            }
        }

        let mut idx0_blobs = Vec::new();
        let idx0 = sums.read(kar, r, "idx0")?.unwrap_or_default();
        let idx0_count = match hdr.idx0_count {
            Some(n) => n as usize,
            None if hdr.version == 1 => idx0.len() / 24,
            None => 0,
        };
        let mut c = Cursor::new(&idx0, hdr.swap, name);
        for _ in 0..idx0_count {
            let loc = LocDesc::read(&mut c)?;
            if loc.gen >> 31 != 0 {
                return Err(SraError::corrupt(name, "idx0 entry flagged as removed"));
            }
            let blob = BlobLoc {
                start_id: loc.start_id,
                rows: loc.id_range as u64,
                offset: loc.pg,
                size: (loc.gen & 0x7FFF_FFFF) as u64,
            };
            // Journal semantics: a later entry for the same rows replaces the earlier location.
            match idx0_blobs.iter_mut().find(|b: &&mut BlobLoc| b.start_id == blob.start_id) {
                Some(b) if b.rows == blob.rows => *b = blob,
                Some(_) => return Err(SraError::corrupt(name, "idx0 entries overlap")),
                None => idx0_blobs.push(blob),
            }
        }

        // idx0 is consulted before idx1/idx2 (`KRColumnIdxLocateBlob`).
        idx2_blobs.retain(|b| !idx0_blobs.iter().any(|o| o.start_id == b.start_id && o.rows == b.rows));
        let mut blobs: Vec<BlobLoc> = idx2_blobs
            .into_iter()
            .chain(idx0_blobs)
            .map(|mut b| {
                b.offset = b.offset.saturating_mul(hdr.page_size as u64);
                b
            })
            .collect();
        blobs.sort_by_key(|b| b.start_id);

        let trailer = hdr.checksum.trailer_len();
        for (i, b) in blobs.iter().enumerate() {
            if b.rows == 0 || b.rows > u32::MAX as u64 {
                return Err(SraError::corrupt(name, format!("blob at row {} holds {} rows", b.start_id, b.rows)));
            }
            if b.size < trailer {
                return Err(SraError::corrupt(name, format!("blob at row {} is smaller than its checksum", b.start_id)));
            }
            if b.offset.checked_add(b.size).is_none_or(|end| end > hdr.data_eof) {
                return Err(SraError::corrupt(name, format!("blob at row {} lies past the end of data", b.start_id)));
            }
            if let Some(prev) = i.checked_sub(1).map(|p| blobs[p]) {
                if prev.end_id() != b.start_id {
                    return Err(SraError::corrupt(
                        name,
                        format!(
                            "blob index has a gap or overlap at row {} (previous blob ends at {})",
                            b.start_id,
                            prev.end_id()
                        ),
                    ));
                }
            }
        }

        Ok(Column {
            name: name.to_string(),
            elem_type,
            codec,
            row_len,
            checksum: hdr.checksum,
            swap: hdr.swap,
            data_pos,
            blobs,
        })
    }

    /// First row id and one-past-last row id (equal when the column is empty).
    pub(crate) fn row_range(&self) -> (i64, i64) {
        match (self.blobs.first(), self.blobs.last()) {
            (Some(f), Some(l)) => (f.start_id, l.end_id()),
            _ => (1, 1),
        }
    }

    /// Index of the blob holding `row`.
    #[cfg_attr(not(test), allow(dead_code))]
    pub(crate) fn blob_for_row(&self, row: i64) -> Option<usize> {
        let i = self.blobs.partition_point(|b| b.end_id() <= row);
        (i < self.blobs.len() && self.blobs[i].start_id <= row).then_some(i)
    }

    /// Reads blob `i` into `out` (reusing its allocation), verifies its checksum trailer and
    /// strips it, leaving the framed payload. Returns whether a checksum was verified.
    #[cfg_attr(not(test), allow(dead_code))]
    pub(crate) fn read_blob<R: ReadAt + ?Sized>(&self, r: &R, i: usize, out: &mut Vec<u8>) -> Result<bool, SraError> {
        let b = self.blobs[i];
        out.clear();
        out.resize(b.size as usize, 0);
        r.read_exact_at(self.data_pos + b.offset, out)?;
        let body_len = (b.size - self.checksum.trailer_len()) as usize;
        if body_len == 0 {
            // Empty blobs carry no meaningful checksum (`ColumnBlob.hpp`).
            out.clear();
            return Ok(false);
        }
        let (body, trailer) = out.split_at(body_len);
        let ok = match self.checksum {
            Checksum::None => {
                return Ok(false);
            }
            Checksum::Crc32 => {
                let stored = Cursor::new(trailer, self.swap, &self.name).u32()?;
                crc32::crc32(body) == stored
            }
            Checksum::Md5 => md5::md5(body) == trailer,
        };
        if !ok {
            let kind = if self.checksum == Checksum::Crc32 { "CRC-32" } else { "MD5" };
            return Err(SraError::corrupt(&self.name, format!("{kind} mismatch in the blob at row {}", b.start_id)));
        }
        out.truncate(body_len);
        Ok(true)
    }
}

/// Reads the column header: from `idx` for v2/v3 columns, from `idx1` for v1. Returns it and the
/// offset of the first block locator in `idx1`.
fn read_header<R: ReadAt + ?Sized>(
    kar: &Kar,
    r: &R,
    sums: &Md5Sums,
    name: &str,
    idx1: &[u8],
) -> Result<(Header, usize), SraError> {
    let marker = |buf: &[u8], file: &str| {
        buf.get(..4)
            .and_then(|m| byte_order(m.try_into().expect("4 bytes")))
            .ok_or_else(|| SraError::corrupt(name, format!("{file}: bad byte-order marker")))
    };
    let swap = marker(idx1, "idx1")?;
    let mut c1 = Cursor::new(idx1, swap, name);
    c1.u32()?;
    let version = c1.u32()?;
    let checksum = |v: u8| match v {
        0 => Ok(Checksum::None),
        1 => Ok(Checksum::Crc32),
        2 => Ok(Checksum::Md5),
        v => Err(SraError::corrupt(name, format!("unknown checksum mode {v}"))),
    };
    match version {
        1 => {
            let data_eof = c1.u64()?;
            let idx2_eof = c1.u64()?;
            let num_blocks = c1.u32()?;
            let page_size = c1.u32()?;
            let cs = checksum(c1.u8()?)?;
            c1.bytes(7)?;
            let hdr = Header { swap, version, data_eof, idx2_eof, idx0_count: None, num_blocks, page_size, checksum: cs };
            Ok((hdr, c1.pos()))
        }
        2 | 3 => {
            let idx = sums.read(kar, r, "idx")?.ok_or_else(|| SraError::corrupt(name, "missing idx"))?;
            let idx_swap = marker(&idx, "idx")?;
            let mut c = Cursor::new(&idx, idx_swap, name);
            c.u32()?;
            if idx_swap != swap || c.u32()? != version {
                return Err(SraError::corrupt(name, "idx and idx1 headers disagree"));
            }
            let data_eof = c.u64()?;
            let idx2_eof = c.u64()?;
            let idx0_count = c.u32()?;
            let num_blocks = c.u32()?;
            let page_size = c.u32()?;
            let cs = checksum(c.u8()?)?;
            let idx0_count = Some(if version == 2 { 0 } else { idx0_count });
            let hdr = Header { swap, version, data_eof, idx2_eof, idx0_count, num_blocks, page_size, checksum: cs };
            Ok((hdr, 8))
        }
        v => Err(SraError::UnsupportedCodec { column: name.to_string(), codec: format!("column index version {v}") }),
    }
}

/// `KColLocDesc`: 24 bytes.
struct LocDesc {
    pg: u64,
    gen: u32,
    id_range: u32,
    start_id: i64,
}

impl LocDesc {
    fn read(c: &mut Cursor) -> Result<LocDesc, SraError> {
        Ok(LocDesc { pg: c.u64()?, gen: c.u32()?, id_range: c.u32()?, start_id: c.i64()? })
    }
}

/// Block types for row ids and blob positions (`btypeRandom..btypePredictable`).
const RANDOM: u32 = 0;
const UNIFORM: u32 = 1;
const MAGNITUDE: u32 = 2;
const PREDICTABLE: u32 = 3;

/// Expands one `idx2` block (`KColIdxBlockInit`, `KColBlockLocEntryCount`). Layout:
/// `[id header][pg header][id u64 x count][pg u64 x count][id u32 x count][pg u32 x count]`, with
/// sections present per block type (see `notes/ncbi-vdb-format.md` §4.4).
fn decode_block(name: &str, idx2: &[u8], loc: &LocDesc, swap: bool, out: &mut Vec<BlobLoc>) -> Result<(), SraError> {
    let bad = |d: String| SraError::corrupt(name, d);
    let size = (loc.gen & 0x07FF_FFFF) as usize;
    let id_type = (loc.gen >> 27) & 3;
    let pg_type = (loc.gen >> 29) & 3;
    if loc.gen >> 31 != 0 {
        return Err(SraError::UnsupportedCodec { column: name.to_string(), codec: "compressed idx2 block".to_string() });
    }
    // (header bytes, has u64 per entry, has u32 per entry)
    let (id_hdr, id_d, id_s) = [(0, true, true), (4, true, false), (8, false, true), (0, false, false)][id_type as usize];
    let (pg_hdr, pg_d, pg_s) = [(0, true, true), (4, true, false), (8, false, true), (12, false, false)][pg_type as usize];
    let per_entry = 8 * (id_d as usize + pg_d as usize) + 4 * (id_s as usize + pg_s as usize);
    let (count, block_len) = if per_entry == 0 {
        (size, 12)
    } else {
        let body = size.checked_sub(id_hdr + pg_hdr).ok_or_else(|| bad(format!("idx2 block of {size} bytes")))?;
        if body % per_entry != 0 {
            return Err(bad(format!("idx2 block of {size} bytes doesn't hold whole entries")));
        }
        (body / per_entry, size)
    };
    let start = usize::try_from(loc.pg).ok().filter(|&s| s.checked_add(block_len).is_some_and(|e| e <= idx2.len()));
    let start = start.ok_or_else(|| bad(format!("idx2 block at {} lies past the end of idx2", loc.pg)))?;
    if count == 0 {
        return if loc.id_range == 0 { Ok(()) } else { Err(bad("empty idx2 block covers rows".to_string())) };
    }
    let mut c = Cursor::new(&idx2[start..start + block_len], swap, name);

    let id_header = match id_type {
        UNIFORM => c.u32()? as u64,
        MAGNITUDE => c.u64()?,
        _ => 0,
    };
    let (pg_header, pg_size_header) = match pg_type {
        UNIFORM => (0, c.u32()? as u64),
        MAGNITUDE => (c.u64()?, 0),
        PREDICTABLE => (c.u64()?, c.u32()? as u64),
        _ => (0, 0),
    };
    let read_u64s = |c: &mut Cursor, present: bool| -> Result<Vec<u64>, SraError> {
        if present { (0..count).map(|_| c.u64()).collect() } else { Ok(Vec::new()) }
    };
    let id_d_vals = read_u64s(&mut c, id_d)?;
    let pg_d_vals = read_u64s(&mut c, pg_d)?;
    let read_u32s = |c: &mut Cursor, present: bool| -> Result<Vec<u64>, SraError> {
        if present { (0..count).map(|_| c.u32().map(u64::from)).collect() } else { Ok(Vec::new()) }
    };
    let id_s_vals = read_u32s(&mut c, id_s)?;
    let pg_s_vals = read_u32s(&mut c, pg_s)?;
    if c.remaining() != 0 {
        return Err(bad("idx2 block has trailing bytes".to_string()));
    }

    let per_blob_rows = loc.id_range as u64 / count as u64;
    if id_type == PREDICTABLE && per_blob_rows * count as u64 != loc.id_range as u64 {
        return Err(bad("predictable idx2 block doesn't divide its rows evenly".to_string()));
    }
    let mut next_id = id_header as i64;
    let mut next_pg = pg_header;
    let first = out.len();
    for i in 0..count {
        let (start_id, rows) = match id_type {
            RANDOM => (id_d_vals[i] as i64, id_s_vals[i]),
            UNIFORM => (id_d_vals[i] as i64, id_header),
            MAGNITUDE => {
                let s = next_id;
                next_id += id_s_vals[i] as i64;
                (s, id_s_vals[i])
            }
            _ => (loc.start_id + (i as u64 * per_blob_rows) as i64, per_blob_rows),
        };
        let (pg, size) = match pg_type {
            RANDOM => (pg_d_vals[i], pg_s_vals[i]),
            UNIFORM => (pg_d_vals[i], pg_size_header),
            MAGNITUDE => {
                let p = next_pg;
                next_pg += pg_s_vals[i];
                (p, pg_s_vals[i])
            }
            _ => (pg_header + pg_size_header * i as u64, pg_size_header),
        };
        out.push(BlobLoc { start_id, rows, offset: pg, size });
    }
    // The block's blobs must tile exactly the rows its locator claims.
    let covered: u64 = out[first..].iter().map(|b| b.rows).sum();
    if out[first].start_id != loc.start_id || covered != loc.id_range as u64 {
        return Err(bad(format!("idx2 block for rows {}+{} doesn't match its blobs", loc.start_id, loc.id_range)));
    }
    Ok(())
}

//! Test-only synthetic `.sra` builder. Not a writer feature: it emits just enough of the KAR, KDB
//! and VDB formats (raw and `zip_encoding` v2-framed blobs, version-0 page maps) for tests to
//! build tiny archives for every typed error and edge case.
//!
//! Layers, lowest first: [`Archive`] (KAR from a file list), [`MetaNode`] (KMetadata),
//! [`ColumnSpec`] (column directory: index, data and metadata), [`frame_blob`]/[`page_map`] (one
//! blob payload), and [`RunSpec`] (a whole unaligned `SEQUENCE` table from spots).

use super::column::Checksum;
use super::{crc32, md5};
use flate2::write::DeflateEncoder;
use flate2::Compression;
use std::collections::BTreeMap;
use std::io::Write as _;

/// Integer writer in little-endian or byte-swapped order.
#[derive(Default)]
struct W {
    buf: Vec<u8>,
    swap: bool,
}

impl W {
    fn new(swap: bool) -> Self {
        W { buf: Vec::new(), swap }
    }
    fn put<const N: usize>(&mut self, mut le: [u8; N]) {
        if self.swap {
            le.reverse();
        }
        self.buf.extend_from_slice(&le);
    }
    fn u8(&mut self, v: u8) {
        self.buf.push(v);
    }
    fn u16(&mut self, v: u16) {
        self.put(v.to_le_bytes());
    }
    fn u32(&mut self, v: u32) {
        self.put(v.to_le_bytes());
    }
    fn u64(&mut self, v: u64) {
        self.put(v.to_le_bytes());
    }
    fn i64(&mut self, v: i64) {
        self.put(v.to_le_bytes());
    }
    fn bytes(&mut self, b: &[u8]) {
        self.buf.extend_from_slice(b);
    }
}

/// Serialises a PBSTree from node payloads (already in key order).
fn pbstree(nodes: &[Vec<u8>], swap: bool) -> Vec<u8> {
    let mut w = W::new(swap);
    w.u32(nodes.len() as u32);
    if nodes.is_empty() {
        return w.buf;
    }
    let data_size: usize = nodes.iter().map(Vec::len).sum();
    w.u32(data_size as u32);
    let mut off = 0usize;
    for n in nodes {
        match data_size {
            0..=256 => w.u8(off as u8),
            257..=65536 => w.u16(off as u16),
            _ => w.u32(off as u32),
        }
        off += n.len();
    }
    for n in nodes {
        w.bytes(n);
    }
    w.buf
}

// ---------------------------------------------------------------------------------------------
// KAR

/// A KAR archive under construction: files by full path. Directories are implied by paths;
/// [`Archive::dir`] adds an empty one.
#[derive(Default, Clone)]
pub(crate) struct Archive {
    pub(crate) files: BTreeMap<String, Vec<u8>>,
    dirs: Vec<String>,
    /// Write every multi-byte header/TOC field byte-swapped (a big-endian writer).
    pub(crate) swap: bool,
}

enum TocNode {
    Dir(BTreeMap<String, TocNode>),
    File(String),
}

fn insert(dir: &mut BTreeMap<String, TocNode>, path: &str, parts: &[&str], is_file: bool) {
    let last = parts.len() == 1;
    let entry = dir.entry(parts[0].to_string()).or_insert_with(|| {
        if last && is_file {
            TocNode::File(path.to_string())
        } else {
            TocNode::Dir(BTreeMap::new())
        }
    });
    match entry {
        TocNode::Dir(children) if !last => insert(children, path, &parts[1..], is_file),
        TocNode::Dir(_) => {}
        TocNode::File(_) => assert!(last, "{path} goes through a file"),
    }
}

impl Archive {
    pub(crate) fn file(&mut self, path: &str, bytes: Vec<u8>) -> &mut Self {
        self.files.insert(path.to_string(), bytes);
        self
    }

    pub(crate) fn dir(&mut self, path: &str) -> &mut Self {
        self.dirs.push(path.to_string());
        self
    }

    pub(crate) fn build(&self) -> Vec<u8> {
        let mut root = BTreeMap::new();
        for path in self.files.keys() {
            insert(&mut root, path, &path.split('/').collect::<Vec<_>>(), true);
        }
        for path in &self.dirs {
            insert(&mut root, path, &path.split('/').collect::<Vec<_>>(), false);
        }
        // Lay files out in path order; offsets are relative to the data start.
        let mut offsets = BTreeMap::new();
        let mut data = Vec::new();
        for (path, bytes) in &self.files {
            offsets.insert(path.clone(), (data.len() as u64, bytes.len() as u64));
            data.extend_from_slice(bytes);
        }
        let toc = self.toc(&root, &offsets);
        let file_offset = 24 + toc.len() as u64;
        let mut w = W::new(self.swap);
        w.bytes(b"NCBI.sra");
        w.u32(0x0503_1988);
        w.u32(1);
        w.u64(file_offset);
        w.bytes(&toc);
        w.bytes(&data);
        w.buf
    }

    fn toc(&self, dir: &BTreeMap<String, TocNode>, offsets: &BTreeMap<String, (u64, u64)>) -> Vec<u8> {
        let nodes: Vec<Vec<u8>> = dir
            .iter()
            .map(|(name, node)| {
                let mut w = W::new(self.swap);
                w.u16(name.len() as u16);
                w.bytes(name.as_bytes());
                w.i64(0);
                match node {
                    TocNode::Dir(children) => {
                        w.u32(0o755);
                        w.u8(1);
                        w.bytes(&self.toc(children, offsets));
                    }
                    TocNode::File(path) => {
                        w.u32(0o644);
                        let (off, size) = offsets[path];
                        if size == 0 {
                            w.u8(6);
                        } else {
                            w.u8(2);
                            w.u64(off);
                            w.u64(size);
                        }
                    }
                }
                w.buf
            })
            .collect();
        pbstree(&nodes, self.swap)
    }
}

/// The text of an NCBI `md5` file for `files` (name, contents).
pub(crate) fn md5_file(files: &[(&str, &[u8])]) -> Vec<u8> {
    files.iter().map(|(name, bytes)| format!("{} *{name}\n", md5::hex(&md5::md5(bytes)))).collect::<String>().into_bytes()
}

// ---------------------------------------------------------------------------------------------
// KMetadata

#[derive(Default, Clone)]
pub(crate) struct MetaNode {
    pub(crate) name: String,
    pub(crate) attrs: Vec<(String, Vec<u8>)>,
    pub(crate) children: Vec<MetaNode>,
    pub(crate) value: Vec<u8>,
}

impl MetaNode {
    pub(crate) fn new(name: &str) -> Self {
        MetaNode { name: name.to_string(), ..Default::default() }
    }

    pub(crate) fn value(mut self, v: impl Into<Vec<u8>>) -> Self {
        self.value = v.into();
        self
    }

    pub(crate) fn attr(mut self, name: &str, v: impl Into<Vec<u8>>) -> Self {
        self.attrs.push((name.to_string(), v.into()));
        self
    }

    pub(crate) fn child(mut self, c: MetaNode) -> Self {
        self.children.push(c);
        self
    }

    /// Serialises this node's children as a v2 `md/cur` file.
    pub(crate) fn to_file(&self, swap: bool) -> Vec<u8> {
        let mut w = W::new(swap);
        w.u32(0x0503_1988);
        w.u32(2);
        w.bytes(&children_tree(&self.children, swap));
        w.buf
    }

    fn node_bytes(&self, swap: bool) -> Vec<u8> {
        assert!((1..=64).contains(&self.name.len()), "metadata node name {:?}", self.name);
        let bits = ((self.name.len() as u8 - 1) << 2)
            | (!self.attrs.is_empty()) as u8
            | (((!self.children.is_empty()) as u8) << 1);
        let mut out = vec![bits];
        out.extend_from_slice(self.name.as_bytes());
        if !self.attrs.is_empty() {
            let mut attrs = self.attrs.clone();
            attrs.sort_by(|a, b| a.0.cmp(&b.0));
            let nodes: Vec<Vec<u8>> =
                attrs.iter().map(|(k, v)| [k.as_bytes(), &[0], v.as_slice()].concat()).collect();
            out.extend_from_slice(&pbstree(&nodes, swap));
        }
        if !self.children.is_empty() {
            out.extend_from_slice(&children_tree(&self.children, swap));
        }
        out.extend_from_slice(&self.value);
        out
    }
}

fn children_tree(children: &[MetaNode], swap: bool) -> Vec<u8> {
    let mut sorted: Vec<&MetaNode> = children.iter().collect();
    sorted.sort_by(|a, b| a.name.cmp(&b.name));
    pbstree(&sorted.iter().map(|c| c.node_bytes(swap)).collect::<Vec<_>>(), swap)
}

/// Integer in file byte order.
pub(crate) fn int_bytes(v: u64, width: usize, swap: bool) -> Vec<u8> {
    let mut b = v.to_le_bytes()[..width].to_vec();
    if swap {
        b.reverse();
    }
    b
}

/// `md/cur:/col/<name>`: a static column whose single row applies to `row_count` rows from
/// `start_id`.
pub(crate) fn static_column(name: &str, ty: &str, row: Vec<u8>, start_id: i64, row_count: u64, swap: bool) -> MetaNode {
    MetaNode::new(name)
        .attr("type", ty)
        .child(MetaNode::new("row").value(row))
        .child(MetaNode::new("start_id").value(int_bytes(start_id as u64, 8, swap)))
        .child(MetaNode::new("row_count").value(int_bytes(row_count, 8, swap)))
}

// ---------------------------------------------------------------------------------------------
// Blobs

/// Signed vlen (`vlen_encode1`): first byte `C S xxxxxx`, then 7-bit groups, big-endian.
fn svl(v: i64, out: &mut Vec<u8>) {
    let (neg, mut m) = (v < 0, v.unsigned_abs());
    let mut groups = Vec::new();
    while m >= 0x40 {
        groups.push((m & 0x7F) as u8);
        m >>= 7;
    }
    let cont = if groups.is_empty() { 0 } else { 0x80 };
    out.push(cont | if neg { 0x40 } else { 0 } | m as u8);
    for (i, g) in groups.iter().rev().enumerate() {
        out.push(g | if i + 1 < groups.len() { 0x80 } else { 0 });
    }
}

/// Unsigned vlen (`vlen_encodeU1`): 7-bit groups, big-endian, bit 7 = more follow.
fn uvl(mut v: u64, out: &mut Vec<u8>) {
    let mut groups = vec![(v & 0x7F) as u8];
    v >>= 7;
    while v > 0 {
        groups.push((v & 0x7F) as u8 | 0x80);
        v >>= 7;
    }
    out.extend(groups.iter().rev());
}

/// A version-0 page map (`PageMapDeserialize_v0`): per-row element counts, and optionally data
/// runs (consecutive rows sharing one stored record, which must have equal lengths).
pub(crate) fn page_map(row_lens: &[u64], data_runs: Option<&[u64]>) -> Vec<u8> {
    let mut leng: Vec<(u64, u64)> = Vec::new();
    for &l in row_lens {
        match leng.last_mut() {
            Some((len, run)) if *len == l => *run += 1,
            _ => leng.push((l, 1)),
        }
    }
    if let Some(runs) = data_runs {
        assert_eq!(runs.iter().sum::<u64>(), row_lens.len() as u64, "data runs must cover every row");
    }
    let mut out = Vec::new();
    match (leng.len() == 1, data_runs) {
        (true, None) => {
            out.push(0);
            uvl(leng[0].0, &mut out);
        }
        (true, Some(runs)) => {
            out.push(1);
            uvl(leng[0].0, &mut out);
            uvl(runs.len() as u64, &mut out);
            runs.iter().for_each(|&r| uvl(r, &mut out));
        }
        (false, None) => {
            out.push(2);
            uvl(leng.len() as u64, &mut out);
            leng.iter().for_each(|&(l, _)| uvl(l, &mut out));
            leng.iter().for_each(|&(_, r)| uvl(r, &mut out));
        }
        (false, Some(runs)) => {
            out.push(3);
            uvl(leng.len() as u64, &mut out);
            uvl(runs.len() as u64, &mut out);
            leng.iter().for_each(|&(l, _)| uvl(l, &mut out));
            leng.iter().for_each(|&(_, r)| uvl(r, &mut out));
            runs.iter().for_each(|&r| uvl(r, &mut out));
        }
    }
    out
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Encoding {
    /// No transform (`schema@expr` absent).
    Raw,
    /// `zip_encoding` (raw DEFLATE, frame version 1).
    Zip,
}

impl Encoding {
    pub(crate) fn expr(self, ty: &str) -> Option<String> {
        match self {
            Encoding::Raw => None,
            Encoding::Zip => Some(format!("<{ty}>zip_encoding#1")),
        }
    }
}

/// A v2-framed blob payload (`VBlobCreateFromData_v2`, `encode_header_v2`): header byte, sizes,
/// `BlobHeaders`, page map, data. `data_bits` may end mid-byte for raw bit-packed data (the
/// header's low 3 bits record the valid bits of the last byte).
pub(crate) fn frame_blob(map: &[u8], data: &[u8], data_bits: u64, enc: Encoding) -> Vec<u8> {
    assert_eq!(data.len() as u64, data_bits.div_ceil(8));
    let (headers, body) = match enc {
        Encoding::Raw => (Vec::new(), data.to_vec()),
        Encoding::Zip => {
            assert_eq!(data_bits % 8, 0, "zip frame version 1 needs byte-aligned data");
            let mut z = DeflateEncoder::new(Vec::new(), Compression::default());
            z.write_all(data).unwrap();
            let mut h = vec![0u8, 0, 1]; // headers version, frame flags, frame version
            for v in [0, data.len() as i64, 0, 0] {
                svl(v, &mut h); // fmt, osize, op_count, arg_count
            }
            (h, z.finish().unwrap())
        }
    };
    let trailing = if enc == Encoding::Raw { (data_bits % 8) as u8 } else { 0 };
    let (hs, ms) = (headers.len(), map.len());
    let mut out = Vec::new();
    if hs < 256 && ms < 256 {
        out.extend([0x80 | trailing, hs as u8, ms as u8]);
    } else if hs < 256 && ms < 65536 {
        out.extend([0x90 | trailing, hs as u8]);
        out.extend((ms as u16).to_le_bytes());
    } else if hs < 256 {
        out.extend([0xA0 | trailing, hs as u8]);
        out.extend((ms as u32).to_le_bytes());
    } else {
        out.push(0xB0 | trailing);
        out.extend((hs as u32).to_le_bytes());
        out.extend((ms as u32).to_le_bytes());
    }
    out.extend(headers);
    out.extend(map);
    out.extend(body);
    out
}

/// Packs `ACGT` bases as 2na (2 bits each, MSB-first). Anything else packs as `A` (0), as the
/// loader does before recording it in `ALTREAD`.
pub(crate) fn pack_2na(bases: &[u8]) -> Vec<u8> {
    let mut out = vec![0u8; bases.len().div_ceil(4)];
    for (i, b) in bases.iter().enumerate() {
        let v = match b {
            b'C' => 1,
            b'G' => 2,
            b'T' => 3,
            _ => 0,
        };
        out[i / 4] |= v << (6 - 2 * (i % 4));
    }
    out
}

/// One blob's rows, each a slice of elements of `elem_bits` bits (byte-sized unless 2na).
pub(crate) fn rows_blob(rows: &[Vec<u8>], enc: Encoding) -> Vec<u8> {
    let lens: Vec<u64> = rows.iter().map(|r| r.len() as u64).collect();
    let data: Vec<u8> = rows.concat();
    frame_blob(&page_map(&lens, None), &data, data.len() as u64 * 8, enc)
}

/// A 2na `READ` blob from base strings (one per spot).
pub(crate) fn read_blob(spots: &[Vec<u8>]) -> Vec<u8> {
    let lens: Vec<u64> = spots.iter().map(|s| s.len() as u64).collect();
    let all: Vec<u8> = spots.concat();
    frame_blob(&page_map(&lens, None), &pack_2na(&all), all.len() as u64 * 2, Encoding::Raw)
}

// ---------------------------------------------------------------------------------------------
// Columns

/// How an idx1 block stores row ids or blob positions (`btypeRandom..btypePredictable`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum BlockType {
    Random = 0,
    Uniform = 1,
    Magnitude = 2,
    Predictable = 3,
}

#[derive(Clone)]
pub(crate) struct ColumnSpec {
    pub(crate) elem_type: String,
    pub(crate) expr: Option<String>,
    pub(crate) row_len: Option<u64>,
    pub(crate) checksum: Checksum,
    pub(crate) first_row: i64,
    /// `(rows, payload)` per blob, in row order.
    pub(crate) blobs: Vec<(u64, Vec<u8>)>,
    /// idx1 blocks as `(id type, pg type, blob count)`; empty = one random/random block.
    pub(crate) blocks: Vec<(BlockType, BlockType, usize)>,
    /// Index blobs in `idx0` instead of idx1/idx2.
    pub(crate) in_idx0: bool,
    /// Write a column `md5` file.
    pub(crate) md5: bool,
}

impl ColumnSpec {
    pub(crate) fn new(elem_type: &str, enc: Encoding) -> Self {
        ColumnSpec {
            elem_type: elem_type.to_string(),
            expr: enc.expr(elem_type),
            row_len: None,
            checksum: Checksum::Crc32,
            first_row: 1,
            blobs: Vec::new(),
            blocks: Vec::new(),
            in_idx0: false,
            md5: true,
        }
    }

    /// Files of the column directory, by name relative to it.
    pub(crate) fn files(&self, swap: bool) -> Vec<(String, Vec<u8>)> {
        // data: payload + trailer per blob; locations as (start_id, rows, pg, size).
        let mut data = Vec::new();
        let mut locs = Vec::new();
        let mut row = self.first_row;
        for (rows, payload) in &self.blobs {
            let pg = data.len() as u64;
            data.extend_from_slice(payload);
            match self.checksum {
                Checksum::None => {}
                Checksum::Crc32 => data.extend(int_bytes(crc32::crc32(payload) as u64, 4, swap)),
                Checksum::Md5 => data.extend(md5::md5(payload)),
            }
            locs.push((row, *rows, pg, data.len() as u64 - pg));
            row += *rows as i64;
        }

        let mut idx0 = W::new(swap);
        let mut idx1 = W::new(swap);
        let mut idx2 = W::new(swap);
        idx1.u32(0x0503_1988);
        idx1.u32(3);
        let mut num_blocks = 0u32;
        if self.in_idx0 {
            for &(start, rows, pg, size) in &locs {
                idx0.u64(pg);
                idx0.u32(size as u32);
                idx0.u32(rows as u32);
                idx0.i64(start);
            }
        } else if !locs.is_empty() {
            let mut blocks = self.blocks.clone();
            if blocks.is_empty() {
                blocks.push((BlockType::Random, BlockType::Random, locs.len()));
            }
            assert_eq!(blocks.iter().map(|b| b.2).sum::<usize>(), locs.len(), "blocks must cover every blob");
            let mut at = 0;
            for (id_type, pg_type, n) in blocks {
                let block = &locs[at..at + n];
                at += n;
                let offset = idx2.buf.len() as u64;
                let size = write_block(&mut idx2, block, id_type, pg_type);
                let rows: u64 = block.iter().map(|b| b.1).sum();
                idx1.u64(offset);
                idx1.u32(size | (id_type as u32) << 27 | (pg_type as u32) << 29);
                idx1.u32(rows as u32);
                idx1.i64(block[0].0);
                num_blocks += 1;
            }
        }

        let mut idx = W::new(swap);
        idx.u32(0x0503_1988);
        idx.u32(3);
        idx.u64(data.len() as u64);
        idx.u64(idx2.buf.len() as u64);
        idx.u32(if self.in_idx0 { locs.len() as u32 } else { 0 });
        idx.u32(num_blocks);
        idx.u32(1);
        idx.u8(self.checksum as u8);
        idx.bytes(&[0; 3]);

        let mut schema = MetaNode::new("schema").attr("type", self.elem_type.as_str());
        if let Some(expr) = &self.expr {
            schema = schema.attr("expr", expr.as_str());
        }
        let mut md = MetaNode::new("/").child(schema);
        if let Some(n) = self.row_len {
            md = md.child(MetaNode::new("row-len").value(int_bytes(n, 4, swap)));
        }
        let mut files = vec![
            ("md/cur".to_string(), md.to_file(swap)),
            ("idx".to_string(), idx.buf),
            ("idx0".to_string(), idx0.buf),
            ("idx1".to_string(), idx1.buf),
            ("idx2".to_string(), idx2.buf),
            ("data".to_string(), data),
        ];
        if self.md5 {
            let listed: Vec<(&str, &[u8])> = files.iter().map(|(n, b)| (n.as_str(), b.as_slice())).collect();
            let sums = md5_file(&listed);
            files.push(("md5".to_string(), sums));
        }
        files
    }
}

/// Writes one idx2 block for `(start_id, rows, pg, size)` blob locations; returns the size field
/// for its idx1 locator (the blob count when both types are predictable).
fn write_block(w: &mut W, block: &[(i64, u64, u64, u64)], id: BlockType, pg: BlockType) -> u32 {
    use BlockType::*;
    let start = w.buf.len();
    match id {
        Uniform => {
            assert!(block.iter().all(|b| b.1 == block[0].1));
            w.u32(block[0].1 as u32);
        }
        Magnitude => w.u64(block[0].0 as u64),
        Predictable => assert!(block.iter().all(|b| b.1 == block[0].1), "predictable ids need equal spans"),
        Random => {}
    }
    match pg {
        Uniform => {
            assert!(block.iter().all(|b| b.3 == block[0].3));
            w.u32(block[0].3 as u32);
        }
        Magnitude => w.u64(block[0].2),
        Predictable => {
            assert!(block.iter().all(|b| b.3 == block[0].3), "predictable pages need equal sizes");
            w.u64(block[0].2);
            w.u32(block[0].3 as u32);
        }
        Random => {}
    }
    if matches!(id, Random | Uniform) {
        block.iter().for_each(|b| w.u64(b.0 as u64));
    }
    if matches!(pg, Random | Uniform) {
        block.iter().for_each(|b| w.u64(b.2));
    }
    if matches!(id, Random | Magnitude) {
        block.iter().for_each(|b| w.u32(b.1 as u32));
    }
    if matches!(pg, Random | Magnitude) {
        block.iter().for_each(|b| w.u32(b.3 as u32));
    }
    if id == Predictable && pg == Predictable {
        block.len() as u32
    } else {
        (w.buf.len() - start) as u32
    }
}

// ---------------------------------------------------------------------------------------------
// Whole runs

/// One segment of a spot: bases (`ACGTN`), phred qualities and `READ_TYPE` (bit 0 = biological).
#[derive(Clone, Debug)]
pub(crate) struct Segment {
    pub(crate) bases: Vec<u8>,
    pub(crate) quals: Vec<u8>,
    pub(crate) read_type: u8,
}

pub(crate) const BIOLOGICAL: u8 = 1;
pub(crate) const TECHNICAL: u8 = 0;

/// A synthetic unaligned `SEQUENCE` table. Defaults model a 2025-style load: static spot
/// descriptor, `ORIGINAL_QUALITY`, CRC-32 blob checksums, a database layout.
#[derive(Clone)]
pub(crate) struct RunSpec {
    pub(crate) spots: Vec<Vec<Segment>>,
    /// Rows per blob for every column, unless overridden in `blob_rows_by_column`.
    pub(crate) rows_per_blob: usize,
    pub(crate) blob_rows_by_column: BTreeMap<String, usize>,
    pub(crate) database: bool,
    pub(crate) schema: String,
    pub(crate) quality_column: Option<String>,
    /// Store READ_LEN/READ_START (raw u32/i32) per row instead of static.
    pub(crate) per_row_lengths: bool,
    pub(crate) checksum: Checksum,
    /// Extra tables in the database (e.g. `PRIMARY_ALIGNMENT`).
    pub(crate) extra_tables: Vec<String>,
    /// Columns to leave out (e.g. `READ`) and extra empty column directories (e.g. `CMP_READ`).
    pub(crate) omit_columns: Vec<String>,
    pub(crate) extra_columns: Vec<String>,
    pub(crate) static_read_filter: bool,
    pub(crate) swap: bool,
}

impl RunSpec {
    /// Paired 2 x `len` spots with deterministic bases and qualities.
    pub(crate) fn paired(spots: usize, len: usize) -> RunSpec {
        let mut state = 0x9E37_79B9_7F4A_7C15u64;
        let mut next = move || {
            state ^= state << 13;
            state ^= state >> 7;
            state ^= state << 17;
            state
        };
        let mut segment = |len| {
            let bases: Vec<u8> = (0..len).map(|_| b"ACGT"[(next() % 4) as usize]).collect();
            let quals: Vec<u8> = (0..len).map(|_| 2 + (next() % 39) as u8).collect();
            Segment { bases, quals, read_type: BIOLOGICAL }
        };
        let spots = (0..spots).map(|_| vec![segment(len), segment(len)]).collect();
        RunSpec { spots, ..RunSpec::default() }
    }

    pub(crate) fn build(&self) -> Vec<u8> {
        self.archive().build()
    }

    pub(crate) fn archive(&self) -> Archive {
        let swap = self.swap;
        let dir = if self.database { "tbl/SEQUENCE/" } else { "" };
        let n = self.spots.len() as u64;
        let first = &self.spots[0];
        let mut cols: Vec<(String, ColumnSpec, Vec<Vec<u8>>)> = Vec::new();
        let mut column = |name: &str, ty: &str, enc: Encoding, row_len: Option<u64>, rows: Vec<Vec<u8>>| {
            let mut spec = ColumnSpec::new(ty, enc);
            spec.row_len = row_len;
            spec.checksum = self.checksum;
            cols.push((name.to_string(), spec, rows));
        };

        let spot_bases: Vec<Vec<u8>> =
            self.spots.iter().map(|s| s.iter().flat_map(|g| g.bases.iter().copied()).collect()).collect();
        let fixed_len = spot_bases.iter().all(|b| b.len() == spot_bases[0].len()).then(|| spot_bases[0].len() as u64);
        column("READ", "INSDC:2na:packed", Encoding::Raw, fixed_len, spot_bases.clone());
        let alt: Vec<Vec<u8>> = spot_bases
            .iter()
            .map(|b| {
                let four: Vec<u8> = b.iter().map(|&c| if b"ACGT".contains(&c) { 0 } else { 15 }).collect();
                let lead = four.iter().take_while(|&&v| v == 0).count();
                four[lead..].to_vec()
            })
            .collect();
        column("ALTREAD", "INSDC:4na:bin", Encoding::Zip, None, alt);
        if let Some(q) = &self.quality_column {
            let quals = self.spots.iter().map(|s| s.iter().flat_map(|g| g.quals.iter().copied()).collect()).collect();
            column(q, "INSDC:quality:phred", Encoding::Zip, fixed_len, quals);
        }

        let lens = |s: &Vec<Segment>| s.iter().map(|g| g.bases.len() as u32).collect::<Vec<_>>();
        let starts = |s: &Vec<Segment>| {
            s.iter().scan(0u32, |at, g| Some(std::mem::replace(at, *at + g.bases.len() as u32))).collect::<Vec<_>>()
        };
        let le32 = |v: Vec<u32>| v.iter().flat_map(|x| int_bytes(*x as u64, 4, false)).collect::<Vec<u8>>();
        let mut statics = Vec::new();
        let types: Vec<u8> = first.iter().map(|g| g.read_type).collect();
        statics.push(static_column("READ_TYPE", "INSDC:SRA:xread_type", types.clone(), 1, n, swap));
        if self.static_read_filter {
            statics.push(static_column("RD_FILTER", "INSDC:SRA:read_filter", vec![0; types.len()], 1, n, swap));
        }
        let mstatic = |v: Vec<u32>| v.iter().flat_map(|x| int_bytes(*x as u64, 4, swap)).collect::<Vec<u8>>();
        if self.per_row_lengths {
            let seg = Some(first.len() as u64);
            column("READ_LEN", "INSDC:coord:len", Encoding::Raw, seg, self.spots.iter().map(|s| le32(lens(s))).collect());
            column(
                "READ_START",
                "INSDC:coord:zero",
                Encoding::Raw,
                seg,
                self.spots.iter().map(|s| le32(starts(s))).collect(),
            );
        } else {
            statics.push(static_column("READ_LEN", "INSDC:coord:len", mstatic(lens(first)), 1, n, swap));
            statics.push(static_column("READ_START", "INSDC:coord:zero", mstatic(starts(first)), 1, n, swap));
        }

        let mut ar = Archive { swap, ..Archive::default() };
        for (name, mut spec, rows) in cols {
            if self.omit_columns.contains(&name) {
                continue;
            }
            let per = *self.blob_rows_by_column.get(&name).unwrap_or(&self.rows_per_blob);
            for chunk in rows.chunks(per.max(1)) {
                let payload = if name == "READ" {
                    read_blob(chunk)
                } else {
                    let elem_bytes = if name == "READ_LEN" || name == "READ_START" { 4 } else { 1 };
                    let rows_elems: Vec<u64> = chunk.iter().map(|r| (r.len() / elem_bytes) as u64).collect();
                    let data = chunk.concat();
                    let enc = if spec.expr.is_some() { Encoding::Zip } else { Encoding::Raw };
                    frame_blob(&page_map(&rows_elems, None), &data, data.len() as u64 * 8, enc)
                };
                spec.blobs.push((chunk.len() as u64, payload));
            }
            for (file, bytes) in spec.files(swap) {
                ar.file(&format!("{dir}col/{name}/{file}"), bytes);
            }
        }
        for name in &self.extra_columns {
            ar.dir(&format!("{dir}col/{name}"));
        }

        let md = MetaNode::new("/")
            .child(MetaNode::new("schema").attr("name", self.schema.as_str()).value("version 2;"))
            .child(statics.into_iter().fold(MetaNode::new("col"), MetaNode::child))
            .child(MetaNode::new("STATS").child(
                MetaNode::new("TABLE").child(MetaNode::new("SPOT_COUNT").value(int_bytes(n, 8, swap))),
            ));
        let md = md.to_file(swap);
        let table_md5 = md5_file(&[("md/cur", &md)]);
        ar.file(&format!("{dir}md/cur"), md);
        ar.file(&format!("{dir}md5"), table_md5);
        if self.database {
            ar.file("md/cur", MetaNode::new("/").child(MetaNode::new("schema").attr("name", "NCBI:SRA:db#1")).to_file(swap));
            ar.file("lock", Vec::new());
            for t in &self.extra_tables {
                ar.dir(&format!("tbl/{t}/col"));
            }
        }
        ar
    }
}

impl Default for RunSpec {
    fn default() -> Self {
        RunSpec {
            spots: Vec::new(),
            rows_per_blob: 4,
            blob_rows_by_column: BTreeMap::new(),
            database: true,
            schema: "NCBI:SRA:Illumina:tbl:phred:v2#2".to_string(),
            quality_column: Some("ORIGINAL_QUALITY".to_string()),
            per_row_lengths: false,
            checksum: Checksum::Crc32,
            extra_tables: Vec::new(),
            omit_columns: Vec::new(),
            extra_columns: Vec::new(),
            static_read_filter: true,
            swap: false,
        }
    }
}

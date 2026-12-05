//! SRA reader: reads unaligned paired-end `.sra` files (NCBI KAR/KDB/VDB archives) through a
//! random-access source, without NCBI's toolkit and without holding the file in memory.
//!
//! Written from NCBI's public-domain `ncbi-vdb` sources (each submodule cites the files it
//! follows). There is no schema evaluator: the reader knows a fixed set of physical columns of the
//! `SEQUENCE` table and classifies a file by which of them are stored, never by schema names
//! (2020-era unaligned runs carry `NCBI:align:*` schema names).
//!
//! `open` reads only the table of contents, table and column metadata, and the block indexes of
//! the columns the reads need. Blob data is read later, one blob at a time.
//!
//! Classification (in [`open`]):
//!
//! - `tbl/PRIMARY_ALIGNMENT`, `tbl/SECONDARY_ALIGNMENT` or `tbl/REFERENCE`, or a `SEQUENCE` that
//!   stores `CMP_READ`/`PRIMARY_ALIGNMENT_ID` but no `READ`: [`SraError::AlignedSraNotSupported`].
//! - `READ` must be `INSDC:2na:packed`; quality is `ORIGINAL_QUALITY` if stored, else `QUALITY`
//!   (phred), else [`SraError::NoQualityScores`] (SRA Lite stores neither). A stored column is a
//!   constant placeholder, also [`SraError::NoQualityScores`], when the load-time quality histogram
//!   (`STATS/QUALITY/PHRED_<n>`, written by `libs/sraxf/stats_quality.c` from every stored value)
//!   holds one value only, or only SRA Lite's synthetic values: `NCBI:tbl:phred_quality` in
//!   `interfaces/ncbi/seq.vschema` synthesises qualities as `syn_quality_read<30, 3>` (30 where the
//!   read passes `RD_FILTER`, 3 where it doesn't; `libs/sraxf/syn_quality.c`) or `echo<30>`. Runs
//!   without the histogram (2020-era loads) aren't checked.
//! - The spot descriptor (`READ_LEN`, `READ_START`, `READ_TYPE`) is each read from a stored column
//!   if present, otherwise from the static value in the table metadata. With a static `READ_TYPE`
//!   the biological segment count is checked here (one: [`SraError::SingleEndOnly`]; zero or more
//!   than two: [`SraError::UnsupportedLayout`]), and with a static `READ_LEN` so are zero-length
//!   mates. A per-row `READ_TYPE` or `READ_LEN` can only be checked as rows are read (a stored
//!   `READ_LEN` with a fixed `row-len` is still checked against the static segment count).
//! - A read filter (`RD_FILTER`/`READ_FILTER`) is only reported; filtered reads are kept, as
//!   `fastq-dump` and ENA's FASTQs do (pending confirmation against a run that filters). A stored
//!   filter column is never opened, so its encoding doesn't matter.
//!
//! Integrity: blob checksums (CRC-32 or MD5, per column) are verified on every blob read. Columns
//! of 2025-era loads have no blob checksum, so the metadata and index files read at open are also
//! checked against the archive's per-directory `md5` files when listed there.

mod blob;
mod bytes;
mod column;
mod crc32;
mod cursor;
mod error;
mod io;
mod izip;
mod kar;
mod md5;
mod meta;
mod pbstree;
mod spots;
#[cfg(test)]
pub(crate) mod testkit;
#[cfg(test)]
mod tests;


pub use error::SraError;
#[cfg(feature = "native")]
pub use io::SraFile;
pub use io::ReadAt;
pub use spots::SraPairSource;

use column::{Checksum, Column, Md5Sums};
use kar::Kar;
use meta::Metadata;
use serde::{Deserialize, Serialize};

/// Where the spot descriptor (read lengths, starts and types) comes from.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum SpotDescriptorSource {
    /// All of `READ_LEN`, `READ_START` and `READ_TYPE` are single values in the table metadata.
    Static,
    /// At least one is a stored per-row column.
    PerRow,
}

/// Whether the table has a read filter (`RD_FILTER`), and where it's stored. Filtered reads are
/// kept either way (pending confirmation against a run that filters, as `fastq-dump` does).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ReadFilterSource {
    None,
    Static,
    PerRow,
}

/// Blob checksums of the columns the reads come from (2025-era loads store none).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum BlobChecksum {
    None,
    Crc32,
    Md5,
    /// Columns disagree.
    Mixed,
}

/// Whether the archive is a database holding `tbl/SEQUENCE` or a bare table.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ArchiveLayout {
    Database,
    Table,
}

/// What `twain sra-info`, `probe_sra_meta` and provenance report about a readable `.sra`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SraMeta {
    pub layout: ArchiveLayout,
    /// `SEQUENCE` table schema name with version, e.g. `NCBI:SRA:Illumina:tbl:phred:v2#2`.
    pub schema: String,
    pub spot_count: u64,
    pub first_row_id: i64,
    /// Biological read lengths when `READ_LEN` is static; `None` when it's stored per row.
    pub read_lengths: Option<Vec<u32>>,
    /// `ORIGINAL_QUALITY` or `QUALITY`.
    pub quality_column: String,
    pub spot_descriptor: SpotDescriptorSource,
    pub read_filter: ReadFilterSource,
    pub blob_checksum: BlobChecksum,
}

/// One spot-descriptor field: a stored column, or one value for every row from table metadata.
#[derive(Debug)]
pub(crate) enum SpotField<T> {
    Static(Vec<T>),
    PerRow(Column),
}

impl<T> SpotField<T> {
    fn source(&self) -> SpotDescriptorSource {
        match self {
            SpotField::Static(_) => SpotDescriptorSource::Static,
            SpotField::PerRow(_) => SpotDescriptorSource::PerRow,
        }
    }

    fn column(&self) -> Option<&Column> {
        match self {
            SpotField::PerRow(c) => Some(c),
            SpotField::Static(_) => None,
        }
    }

    fn map<U>(self, f: impl Fn(T) -> U) -> SpotField<U> {
        match self {
            SpotField::Static(v) => SpotField::Static(v.into_iter().map(f).collect()),
            SpotField::PerRow(c) => SpotField::PerRow(c),
        }
    }
}

/// The `SEQUENCE` columns the reads are built from.
#[derive(Debug)]
pub(crate) struct SequenceTable {
    pub(crate) read: Column,
    pub(crate) altread: Option<Column>,
    pub(crate) quality: Column,
    pub(crate) read_len: SpotField<u32>,
    pub(crate) read_start: SpotField<i32>,
    pub(crate) read_type: SpotField<u8>,
}

impl SequenceTable {
    fn columns(&self) -> impl Iterator<Item = &Column> {
        [Some(&self.read), self.altread.as_ref(), Some(&self.quality)]
            .into_iter()
            .chain([self.read_len.column(), self.read_start.column(), self.read_type.column()])
            .flatten()
    }
}

/// An opened, classified `.sra` run.
pub struct SraRun<R: ReadAt> {
    pub(crate) reader: R,
    pub(crate) table: SequenceTable,
    meta: SraMeta,
}

impl<R: ReadAt> std::fmt::Debug for SraRun<R> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SraRun").field("meta", &self.meta).finish_non_exhaustive()
    }
}

impl<R: ReadAt> SraRun<R> {
    pub fn meta(&self) -> &SraMeta {
        &self.meta
    }
}

/// Parses the container, locates and classifies the `SEQUENCE` table, and loads the block index
/// of every column the reads need. Fails early, with a typed error, for anything twain can't read.
pub fn open<R: ReadAt>(reader: R) -> Result<SraRun<R>, SraError> {
    let kar = Kar::read(&reader)?;
    let (layout, dir) = locate_table(&kar)?;
    let has_col = |name: &str| kar.is_dir(&column::join(&dir, &format!("col/{name}")));

    if !has_col("READ") {
        if has_col("CMP_READ") || has_col("PRIMARY_ALIGNMENT_ID") {
            return Err(SraError::AlignedSraNotSupported {
                detail: "SEQUENCE stores CMP_READ (bases rebuilt from alignments) instead of READ".into(),
            });
        }
        return Err(SraError::layout("SEQUENCE has no READ column (colour-space or a legacy layout)"));
    }
    let quality_name = ["ORIGINAL_QUALITY", "QUALITY"]
        .into_iter()
        .find(|n| has_col(n))
        .ok_or(SraError::NoQualityScores)?;

    let sums = Md5Sums::load(&kar, &reader, &dir)?;
    let md_path = column::join(&dir, "md/cur");
    let md = sums.read(&kar, &reader, "md/cur")?.ok_or_else(|| SraError::corrupt(&md_path, "missing"))?;
    let md = Metadata::parse(&md, &md_path)?;
    let schema = md.get("schema").and_then(|n| n.attr_str("name")).unwrap_or_default();
    if placeholder_quality(&md) {
        return Err(SraError::NoQualityScores);
    }

    let open_col = |name: &str| Column::open(&kar, &reader, &dir, name);
    let read = open_col("READ")?;
    if read.elem_type != "INSDC:2na:packed" {
        return Err(SraError::layout(format!("READ holds {:?}, not 2na bases", read.elem_type)));
    }
    let altread = if has_col("ALTREAD") { Some(open_col("ALTREAD")?) } else { None };
    if let Some(alt) = &altread {
        if alt.elem_type != "INSDC:4na:bin" {
            return Err(SraError::layout(format!("ALTREAD holds {:?}, not 4na", alt.elem_type)));
        }
    }
    let quality = open_col(quality_name)?;
    if quality.elem_type != "INSDC:quality:phred" {
        return Err(SraError::layout(format!("{quality_name} holds {:?}, not phred scores", quality.elem_type)));
    }

    let field = |name: &str, width: usize| -> Result<Option<SpotField<u64>>, SraError> {
        if has_col(name) {
            let col = open_col(name)?;
            if elem_bits(&col.elem_type) != Some(width * 8) {
                return Err(SraError::layout(format!("{name} holds {:?}", col.elem_type)));
            }
            return Ok(Some(SpotField::PerRow(col)));
        }
        static_values(&md, &md_path, name, width).map(|v| v.map(SpotField::Static))
    };
    let required = |name: &str, width| {
        field(name, width)?.ok_or_else(|| SraError::layout(format!("no {name} (neither a column nor a static value)")))
    };
    let read_len = required("READ_LEN", 4)?.map(|v| v as u32);
    let read_start = required("READ_START", 4)?.map(|v| v as u32 as i32);
    let read_type = required("READ_TYPE", 1)?.map(|v| v as u8);
    let mut read_filter = ReadFilterSource::None;
    for name in ["RD_FILTER", "READ_FILTER"] {
        if has_col(name) {
            read_filter = ReadFilterSource::PerRow;
            break;
        }
        if static_values(&md, &md_path, name, 1)?.is_some() {
            read_filter = ReadFilterSource::Static;
            break;
        }
    }

    let table = SequenceTable { read, altread, quality, read_len, read_start, read_type };
    let read_lengths = check_spot_descriptor(&table)?;

    let (first_row_id, end_row) = table.read.row_range();
    for col in table.columns() {
        let (first, end) = col.row_range();
        if end_row > first_row_id && (first > first_row_id || end < end_row) {
            return Err(SraError::corrupt(
                &col.name,
                format!("covers rows {first}..{end}, READ covers {first_row_id}..{end_row}"),
            ));
        }
    }
    check_static_ranges(&md, &md_path, first_row_id, end_row)?;

    let checksums: Vec<Checksum> = table.columns().map(|c| c.checksum).collect();
    let blob_checksum = match checksums[0] {
        _ if checksums.iter().any(|&c| c != checksums[0]) => BlobChecksum::Mixed,
        Checksum::None => BlobChecksum::None,
        Checksum::Crc32 => BlobChecksum::Crc32,
        Checksum::Md5 => BlobChecksum::Md5,
    };
    let meta = SraMeta {
        layout,
        schema,
        spot_count: (end_row - first_row_id) as u64,
        first_row_id,
        read_lengths,
        quality_column: quality_name.to_string(),
        spot_descriptor: if [&table.read_len.source(), &table.read_start.source(), &table.read_type.source()]
            .contains(&&SpotDescriptorSource::PerRow)
        {
            SpotDescriptorSource::PerRow
        } else {
            SpotDescriptorSource::Static
        },
        read_filter,
        blob_checksum,
    };
    Ok(SraRun { reader, table, meta })
}

/// Whether the table's quality histogram says its stored qualities are a placeholder (see the
/// module docs): one value only, or only SRA Lite's `syn_quality<30, 3>` values.
fn placeholder_quality(md: &Metadata) -> bool {
    let Some(hist) = md.get("STATS/QUALITY") else { return false };
    let values: Vec<u32> = hist
        .children()
        .iter()
        .filter(|n| md.uint(n).is_some_and(|c| c > 0))
        .filter_map(|n| n.name.strip_prefix("PHRED_")?.parse().ok())
        .collect();
    !values.is_empty() && (values.len() == 1 || values.iter().all(|v| [3, 30].contains(v)))
}

/// Finds the `SEQUENCE` table: `tbl/SEQUENCE` in a database, or a bare table at the root.
fn locate_table(kar: &Kar) -> Result<(ArchiveLayout, String), SraError> {
    if kar.is_dir("tbl") {
        if let Some(t) =
            ["PRIMARY_ALIGNMENT", "SECONDARY_ALIGNMENT", "REFERENCE"].into_iter().find(|t| kar.is_dir(&format!("tbl/{t}")))
        {
            return Err(SraError::AlignedSraNotSupported { detail: format!("the database has a {t} table") });
        }
        if !kar.is_dir("tbl/SEQUENCE") {
            let tables = kar.children("tbl").join(", ");
            return Err(SraError::layout(format!("no SEQUENCE table (tables: {tables})")));
        }
        return Ok((ArchiveLayout::Database, "tbl/SEQUENCE".to_string()));
    }
    if kar.is_dir("col") {
        return Ok((ArchiveLayout::Table, String::new()));
    }
    if kar.is_dir("db") {
        return Err(SraError::layout("nested databases are not supported"));
    }
    Err(SraError::layout("the archive holds neither a database nor a table"))
}

/// Element width in bits of the column and static types the reader knows.
fn elem_bits(ty: &str) -> Option<usize> {
    Some(match ty {
        "INSDC:coord:len" | "INSDC:coord:zero" | "INSDC:coord:one" | "INSDC:coord:val" | "U32" | "I32" => 32,
        "INSDC:SRA:xread_type" | "INSDC:SRA:read_type" | "INSDC:SRA:read_filter" | "U8" | "I8" => 8,
        "U16" | "I16" => 16,
        "INSDC:2na:packed" => 2,
        "INSDC:4na:bin" | "INSDC:quality:phred" | "ascii" => 8,
        _ => return None,
    })
}

/// A static column's single row (`md/cur:/col/<NAME>/row`, `VPhysicalFinishStatic`), as unsigned
/// elements of `width` bytes.
fn static_values(md: &Metadata, md_path: &str, name: &str, width: usize) -> Result<Option<Vec<u64>>, SraError> {
    let Some(node) = md.get(&format!("col/{name}")) else { return Ok(None) };
    let part = format!("{md_path}:col/{name}");
    if let Some(ty) = node.attr_str("type") {
        if elem_bits(&ty) != Some(width * 8) {
            return Err(SraError::layout(format!("static {name} holds {ty:?}")));
        }
    }
    let row = node.get("row").map(|n| n.value.as_slice()).unwrap_or_default();
    let bits = match node.get("size") {
        Some(n) => md.uint(n).ok_or_else(|| SraError::corrupt(&part, "bad size"))?,
        None => row.len() as u64 * 8,
    };
    if bits % (width as u64 * 8) != 0 || bits > row.len() as u64 * 8 {
        return Err(SraError::corrupt(&part, format!("{bits}-bit row in {} bytes", row.len())));
    }
    let n = (bits / 8) as usize / width;
    let values = row[..n * width]
        .chunks_exact(width)
        .map(|c| bytes::uint(c, md.swap()).expect("width is 1, 2, 4 or 8"))
        .collect();
    Ok(Some(values))
}

/// Static columns must cover every spot they describe.
fn check_static_ranges(md: &Metadata, md_path: &str, first: i64, end: i64) -> Result<(), SraError> {
    let Some(cols) = md.get("col") else { return Ok(()) };
    for name in ["READ_LEN", "READ_START", "READ_TYPE", "RD_FILTER"] {
        let Some(node) = cols.get(name) else { continue };
        let start = node.get("start_id").and_then(|n| md.uint(n));
        let count = node.get("row_count").and_then(|n| md.uint(n));
        if let (Some(start), Some(count), true) = (start, count, end > first) {
            if (start as i64) > first || (start as i64).saturating_add(count as i64) < end {
                return Err(SraError::corrupt(
                    format!("{md_path}:col/{name}"),
                    format!("static value covers rows {start}+{count}, the table has {first}..{end}"),
                ));
            }
        }
    }
    Ok(())
}

/// Checks what the static parts of the spot descriptor allow, and returns the biological read
/// lengths when `READ_LEN` is static.
fn check_spot_descriptor(t: &SequenceTable) -> Result<Option<Vec<u32>>, SraError> {
    let SpotField::Static(types) = &t.read_type else { return Ok(None) };
    let segments = types.len();
    let bio: Vec<usize> = (0..segments).filter(|&i| types[i] & 1 == 1).collect();
    match bio.len() {
        0 => return Err(SraError::layout("no biological segments in the spot descriptor")),
        1 => return Err(SraError::SingleEndOnly),
        2 => {}
        n => return Err(SraError::layout(format!("{n} biological segments per spot (twain reads pairs)"))),
    }
    let inconsistent = |what: &str, n: usize| {
        SraError::layout(format!("spot descriptor has {segments} read types but {n} {what}"))
    };
    if let SpotField::Static(starts) = &t.read_start {
        if starts.len() != segments {
            return Err(inconsistent("read starts", starts.len()));
        }
    }
    for col in [t.read_len.column(), t.read_start.column()].into_iter().flatten() {
        if let Some(n) = col.row_len.filter(|&n| n != segments as u64) {
            return Err(SraError::layout(format!("{} has {n} values per spot, READ_TYPE has {segments}", col.name)));
        }
    }
    let SpotField::Static(lens) = &t.read_len else { return Ok(None) };
    if lens.len() != segments {
        return Err(inconsistent("read lengths", lens.len()));
    }
    if bio.iter().any(|&i| lens[i] == 0) {
        return Err(SraError::layout("a biological mate has length 0"));
    }
    if let Some(row_len) = t.read.row_len {
        let total: u64 = lens.iter().map(|&l| l as u64).sum();
        if total != row_len {
            return Err(SraError::corrupt("READ", format!("rows hold {row_len} bases, READ_LEN sums to {total}")));
        }
    }
    Ok(Some(bio.iter().map(|&i| lens[i]).collect()))
}

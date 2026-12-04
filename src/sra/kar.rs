//! KAR container: the `NCBI.sra` header and table of contents.
//!
//! Source: `ncbi-vdb` `interfaces/kfs/sra.h` (`KSraHeader`), `libs/kfs/sra.c`
//! (`SraHeaderValidate`, `KArcParseSRAInt`), `libs/kfs/tocentry.c` (`KTocEntryInflate*`,
//! `KTocInflatePBSTree`).
//!
//! ```text
//! header (24 bytes): "NCBI" ".sra" u32 byte_order u32 version(=1) u64 file_offset
//! TOC: [24, file_offset) = PBSTree of entries
//!   entry: u16 name_len, name, i64 mtime, u32 access, u8 type, type-specific tail
//!   1 dir:  nested PBSTree of child entries      2 file: u64 offset (from file_offset), u64 size
//!   3 chunked  4 softlink  5 hardlink  (not read)  6 empty file
//! ```

use super::bytes::{byte_order, Cursor};
use super::{pbstree, ReadAt, SraError};
use std::collections::BTreeMap;

pub(crate) const HEADER_LEN: u64 = 24;
const MAX_DEPTH: usize = 32;
/// Upper bound on a whole-file read (TOC, metadata, index files), so a corrupt size can't make
/// the reader allocate the file.
pub(crate) const MAX_WHOLE_READ: u64 = 256 << 20;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Entry {
    Dir,
    /// `pos` is absolute in the archive.
    File { pos: u64, size: u64 },
    /// Chunked files and links: present but not readable by twain.
    Other(u8),
}

pub(crate) struct Kar {
    /// Full `/`-joined paths, without a leading slash.
    entries: BTreeMap<String, Entry>,
}

impl Kar {
    pub(crate) fn read<R: ReadAt + ?Sized>(r: &R) -> Result<Kar, SraError> {
        let not_sra = |detail: &str| SraError::NotSra { detail: detail.to_string() };
        if r.len() < HEADER_LEN {
            return Err(not_sra("file is shorter than the 24-byte KAR header"));
        }
        let mut hdr = [0u8; HEADER_LEN as usize];
        r.read_exact_at(0, &mut hdr)?;
        if &hdr[..8] != b"NCBI.sra" {
            return Err(not_sra("missing the NCBI.sra magic"));
        }
        let swap = byte_order(hdr[8..12].try_into().expect("4 bytes"))
            .ok_or_else(|| not_sra("unrecognised byte-order marker"))?;
        let mut c = Cursor::new(&hdr[12..], swap, "KAR header");
        let version = c.u32()?;
        if version != 1 {
            return Err(SraError::NotSra { detail: format!("unsupported KAR version {version}") });
        }
        let file_offset = c.u64()?;
        if file_offset < HEADER_LEN + 4 {
            return Err(SraError::corrupt("KAR header", format!("data offset {file_offset} inside the header")));
        }
        if file_offset > r.len() {
            return Err(SraError::corrupt(
                "TOC",
                format!("truncated: table of contents ends at {file_offset}, past the {}-byte file", r.len()),
            ));
        }
        if file_offset - HEADER_LEN > MAX_WHOLE_READ {
            return Err(SraError::corrupt("TOC", format!("table of contents of {} bytes", file_offset - HEADER_LEN)));
        }
        let mut toc = vec![0u8; (file_offset - HEADER_LEN) as usize];
        r.read_exact_at(HEADER_LEN, &mut toc)?;
        let mut entries = BTreeMap::new();
        inflate_dir(&toc, swap, file_offset, "", 0, &mut entries)?;
        Ok(Kar { entries })
    }

    pub(crate) fn entry(&self, path: &str) -> Option<Entry> {
        self.entries.get(path).copied()
    }

    pub(crate) fn is_dir(&self, path: &str) -> bool {
        self.entry(path) == Some(Entry::Dir)
    }

    /// Names directly inside directory `dir` (`""` for the root).
    pub(crate) fn children(&self, dir: &str) -> Vec<&str> {
        let prefix = if dir.is_empty() { String::new() } else { format!("{dir}/") };
        self.entries
            .range(prefix.clone()..)
            .take_while(|(k, _)| k.starts_with(&prefix))
            .map(|(k, _)| &k[prefix.len()..])
            .filter(|rest| !rest.contains('/'))
            .collect()
    }

    /// A regular file's absolute position and size, checked to lie inside the archive.
    /// `None` when absent; `UnsupportedLayout` for chunked files and links.
    pub(crate) fn file(&self, path: &str, archive_len: u64) -> Result<Option<(u64, u64)>, SraError> {
        match self.entry(path) {
            None => Ok(None),
            Some(Entry::Dir) => Err(SraError::corrupt(path, "expected a file, found a directory")),
            Some(Entry::Other(kind)) => {
                Err(SraError::layout(format!("{path} is a chunked file or link (TOC entry type {kind})")))
            }
            Some(Entry::File { pos, size }) => {
                if pos.checked_add(size).is_none_or(|end| end > archive_len) {
                    return Err(SraError::corrupt(
                        path,
                        format!("truncated: {size} bytes at {pos} run past the {archive_len}-byte file"),
                    ));
                }
                Ok(Some((pos, size)))
            }
        }
    }

    /// Reads a whole (small) file: TOC-listed metadata or index.
    pub(crate) fn read_file<R: ReadAt + ?Sized>(&self, r: &R, path: &str) -> Result<Option<Vec<u8>>, SraError> {
        let Some((pos, size)) = self.file(path, r.len())? else { return Ok(None) };
        if size > MAX_WHOLE_READ {
            return Err(SraError::corrupt(path, format!("implausible size {size}")));
        }
        let mut buf = vec![0u8; size as usize];
        r.read_exact_at(pos, &mut buf)?;
        Ok(Some(buf))
    }
}

fn inflate_dir(
    buf: &[u8],
    swap: bool,
    file_offset: u64,
    dir: &str,
    depth: usize,
    out: &mut BTreeMap<String, Entry>,
) -> Result<(), SraError> {
    if depth > MAX_DEPTH {
        return Err(SraError::corrupt("TOC", "directories nested too deeply"));
    }
    let (nodes, _) = pbstree::parse(buf, swap, "TOC")?;
    for node in nodes {
        let mut c = Cursor::new(node, swap, "TOC");
        let name_len = c.u16()? as usize;
        let name = std::str::from_utf8(c.bytes(name_len)?)
            .map_err(|_| SraError::corrupt("TOC", "entry name is not UTF-8"))?;
        if name.is_empty() || name.contains('/') || name == "." || name == ".." {
            return Err(SraError::corrupt("TOC", format!("bad entry name {name:?}")));
        }
        let path = if dir.is_empty() { name.to_string() } else { format!("{dir}/{name}") };
        let _mtime = c.i64()?;
        let _access = c.u32()?;
        let entry = match c.u8()? {
            1 => {
                inflate_dir(c.rest(), swap, file_offset, &path, depth + 1, out)?;
                Entry::Dir
            }
            2 => {
                let offset = c.u64()?;
                let size = c.u64()?;
                let pos = file_offset
                    .checked_add(offset)
                    .ok_or_else(|| SraError::corrupt("TOC", format!("{path}: offset overflows")))?;
                Entry::File { pos, size }
            }
            6 => Entry::File { pos: file_offset, size: 0 },
            kind @ 3..=5 => Entry::Other(kind),
            kind => return Err(SraError::corrupt("TOC", format!("{path}: unknown entry type {kind}"))),
        };
        if out.insert(path.clone(), entry).is_some() {
            return Err(SraError::corrupt("TOC", format!("duplicate entry {path}")));
        }
    }
    Ok(())
}

//! Minimal FASTQ reading and gzip writing.
//!
//! Records are kept as raw bytes: the header line is written back unchanged (cutadapt never
//! renames reads in this pipeline), and the separator line is written as a bare `+`.

use anyhow::{bail, Context, Result};
use flate2::read::MultiGzDecoder;
use flate2::write::GzEncoder;
use flate2::Compression;
use std::fs::{File, OpenOptions};
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};

pub struct Record {
    /// Header line without the leading `@` or trailing newline.
    pub head: Vec<u8>,
    pub seq: Vec<u8>,
    pub qual: Vec<u8>,
}

pub struct Reader {
    inner: Box<dyn BufRead>,
    path: PathBuf,
    line: Vec<u8>,
}

impl Reader {
    pub fn open(path: &Path) -> Result<Self> {
        let file = File::open(path).with_context(|| format!("opening {}", path.display()))?;
        let raw: Box<dyn Read> = if path.extension().is_some_and(|e| e == "gz") {
            Box::new(MultiGzDecoder::new(BufReader::with_capacity(1 << 20, file)))
        } else {
            Box::new(file)
        };
        Ok(Self {
            inner: Box::new(BufReader::with_capacity(1 << 20, raw)),
            path: path.to_path_buf(),
            line: Vec::new(),
        })
    }

    /// Streams FASTQ records from any `Read`, auto-detecting gzip via the 2-byte magic header.
    pub fn from_reader(mut reader: Box<dyn Read>, label: &str) -> Result<Self> {
        let mut magic = [0u8; 2];
        let mut n = 0usize;
        while n < 2 {
            let k = reader.read(&mut magic[n..])?;
            if k == 0 {
                break;
            }
            n += k;
        }
        let chained = std::io::Read::chain(std::io::Cursor::new(magic[..n].to_vec()), reader);
        let raw: Box<dyn Read> = if n == 2 && magic == [0x1f, 0x8b] {
            Box::new(MultiGzDecoder::new(BufReader::with_capacity(256 * 1024, chained)))
        } else {
            Box::new(chained)
        };
        Ok(Self {
            inner: Box::new(BufReader::with_capacity(256 * 1024, raw)),
            path: PathBuf::from(label),
            line: Vec::new(),
        })
    }

    fn read_line(&mut self) -> Result<bool> {
        self.line.clear();
        let n = self.inner.read_until(b'\n', &mut self.line)?;
        if n == 0 {
            return Ok(false);
        }
        while matches!(self.line.last(), Some(b'\n' | b'\r')) {
            self.line.pop();
        }
        Ok(true)
    }

    /// Reads the next record into `rec`; returns `false` at end of file.
    pub fn next_into(&mut self, rec: &mut Record) -> Result<bool> {
        if !self.read_line()? {
            return Ok(false);
        }
        let Some((b'@', head)) = self.line.split_first() else {
            bail!("{}: expected '@' at start of record", self.path.display());
        };
        rec.head.clear();
        rec.head.extend_from_slice(head);
        for (field, name) in [(0, "sequence"), (1, "separator"), (2, "quality")] {
            if !self.read_line()? {
                bail!("{}: truncated record (missing {name} line)", self.path.display());
            }
            match field {
                0 => {
                    rec.seq.clear();
                    rec.seq.extend_from_slice(&self.line);
                }
                1 if self.line.first() != Some(&b'+') => {
                    bail!("{}: expected '+' separator line", self.path.display())
                }
                2 => {
                    rec.qual.clear();
                    rec.qual.extend_from_slice(&self.line);
                }
                _ => {}
            }
        }
        if rec.seq.len() != rec.qual.len() {
            bail!("{}: sequence and quality lengths differ", self.path.display());
        }
        Ok(true)
    }
}

impl Default for Record {
    fn default() -> Self {
        Self { head: Vec::new(), seq: Vec::new(), qual: Vec::new() }
    }
}

/// Read ID as compared between mates: header up to the first whitespace, with a trailing
/// `1`/`2` mate marker ignored (matching dnaio's paired-name check).
pub fn mate_id(head: &[u8]) -> &[u8] {
    let id = head.split(|b| b.is_ascii_whitespace()).next().unwrap_or(head);
    match id.last() {
        Some(b'1' | b'2') => &id[..id.len() - 1],
        _ => id,
    }
}

/// Buffered gzip output that never keeps a compressor open between flushes.
///
/// Each flush appends one gzip member, which concatenated-member readers (zlib's gzread,
/// `zcat`, R's `gzfile`, ShortRead) treat as a single stream. This keeps memory flat when a
/// sample fans out to hundreds of amplicon files.
pub struct GzSink {
    path: PathBuf,
    buf: Vec<u8>,
    wrote_member: bool,
}

const FLUSH_BYTES: usize = 1 << 20;

impl GzSink {
    pub fn create(path: PathBuf) -> Result<Self> {
        File::create(&path).with_context(|| format!("creating {}", path.display()))?;
        Ok(Self { path, buf: Vec::new(), wrote_member: false })
    }

    pub fn write_record(&mut self, head: &[u8], seq: &[u8], qual: &[u8]) -> Result<()> {
        self.buf.push(b'@');
        self.buf.extend_from_slice(head);
        self.buf.push(b'\n');
        self.buf.extend_from_slice(seq);
        self.buf.extend_from_slice(b"\n+\n");
        self.buf.extend_from_slice(qual);
        self.buf.push(b'\n');
        if self.buf.len() >= FLUSH_BYTES {
            self.flush_member()?;
        }
        Ok(())
    }

    fn flush_member(&mut self) -> Result<()> {
        let file = OpenOptions::new()
            .append(true)
            .open(&self.path)
            .with_context(|| format!("appending to {}", self.path.display()))?;
        let mut enc = GzEncoder::new(file, Compression::new(1));
        enc.write_all(&self.buf)?;
        enc.finish()?;
        self.buf.clear();
        self.wrote_member = true;
        Ok(())
    }

    /// Writes any buffered records. A file that received no records still gets one empty gzip
    /// member, so it is a valid (empty) `.fastq.gz` like cutadapt's.
    pub fn finish(mut self) -> Result<()> {
        if !self.buf.is_empty() || !self.wrote_member {
            self.flush_member()?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mate_ids_match_across_common_header_styles() {
        assert_eq!(mate_id(b"A00354:1:X:3:1:2:3 1:N:0:ACGT"), mate_id(b"A00354:1:X:3:1:2:3 2:N:0:ACGT"));
        assert_eq!(mate_id(b"read7/1"), mate_id(b"read7/2"));
    }
}

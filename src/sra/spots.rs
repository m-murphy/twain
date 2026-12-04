//! Spot assembly: turns rows of the `SEQUENCE` columns into read pairs.
//!
//! Source: `ncbi-vdb` `interfaces/ncbi/seq.vschema` (`NCBI:tbl:base_space`: `.ALTREAD =
//! trim<0,0>(...)`, `out_4na_bin = bit_or<ALIGN_RIGHT>(out_2na_4na_bin, .ALTREAD)`),
//! `libs/vxf/bit_or.c`, `interfaces/insdc/insdc.vschema` (4na letters), `interfaces/insdc/insdc.h`
//! (`SRA_READ_TYPE_BIOLOGICAL`).
//!
//! - Bases: `READ` is 2na, MSB-first. `ALTREAD` holds the spot's 4na ambiguity codes with leading
//!   zeros trimmed, so its row is a suffix of the spot: it is ORed into the *last* positions.
//! - Qualities: phred, emitted as phred+33.
//! - Segments with `READ_TYPE & 1 == 0` (technical: index reads, barcodes) are dropped; the two
//!   biological segments become R1 and R2 in segment order, as stored (no reverse-complementing).
//! - Read filter: filtered reads are kept, as `fastq-dump` does by default and ENA's FASTQs
//!   appear to. Pending confirmation against a run whose `RD_FILTER` actually filters (neither
//!   fixture does), so `RD_FILTER` is never read here.
//! - Headers are synthesised ENA-style: `{ACC}.{spot} {spot}/1` and `/2`.

use super::cursor::ColumnCursor;
use super::{ReadAt, SequenceTable, SpotField, SraError, SraRun};
use crate::fastq::Record;
use crate::pairs::PairSource;
use std::io::Write as _;

/// 4na code to IUPAC letter (`INSDC:4na:bin`).
const FOUR_NA: &[u8; 16] = b"NACMGRSVTWYHKDBN";

/// A spot-descriptor field being read row by row.
enum FieldCursor<T> {
    Static(Vec<T>),
    PerRow(Box<ColumnCursor>),
}

impl<T> FieldCursor<T> {
    fn cursor(&self) -> Option<&ColumnCursor> {
        match self {
            FieldCursor::PerRow(c) => Some(c),
            FieldCursor::Static(_) => None,
        }
    }

    fn new(f: &SpotField<T>) -> Result<Self, SraError>
    where
        T: Copy,
    {
        Ok(match f {
            SpotField::Static(v) => FieldCursor::Static(v.clone()),
            SpotField::PerRow(c) => FieldCursor::PerRow(Box::new(ColumnCursor::new(c)?)),
        })
    }
}

/// Reads `field` for `row` into `out` as little-endian integers of `width` bytes.
fn read_field<R: ReadAt + ?Sized, T: Copy>(
    cursor: &mut FieldCursor<T>,
    field: &SpotField<T>,
    r: &R,
    row: i64,
    width: usize,
    out: &mut Vec<u64>,
    widen: impl Fn(T) -> u64,
) -> Result<(), SraError> {
    out.clear();
    match (cursor, field) {
        (FieldCursor::Static(v), _) => out.extend(v.iter().map(|&x| widen(x))),
        (FieldCursor::PerRow(c), SpotField::PerRow(col)) => {
            let row = c.row(col, r, row)?;
            out.extend(row.bytes(width).chunks_exact(width).map(|b| {
                let mut a = [0u8; 8];
                a[..width].copy_from_slice(b);
                u64::from_le_bytes(a)
            }));
        }
        _ => unreachable!("cursor built from this field"),
    }
    Ok(())
}

/// The pair source over an opened run (see [`SraRun::pairs`]).
pub struct SraPairSource<R: ReadAt> {
    reader: R,
    table: SequenceTable,
    accession: String,
    next_row: i64,
    end_row: i64,
    read: ColumnCursor,
    altread: Option<ColumnCursor>,
    quality: ColumnCursor,
    read_len: FieldCursor<u32>,
    read_start: FieldCursor<i32>,
    read_type: FieldCursor<u8>,
    lens: Vec<u64>,
    starts: Vec<u64>,
    types: Vec<u64>,
}

impl<R: ReadAt> SraRun<R> {
    /// Read pairs in spot order, with headers `{accession}.{spot} {spot}/1` and `/2`.
    pub fn pairs(self, accession: impl Into<String>) -> Result<SraPairSource<R>, SraError> {
        let t = &self.table;
        let (next_row, end_row) = t.read.row_range();
        Ok(SraPairSource {
            read: ColumnCursor::new(&t.read)?,
            altread: t.altread.as_ref().map(ColumnCursor::new).transpose()?,
            quality: ColumnCursor::new(&t.quality)?,
            read_len: FieldCursor::new(&t.read_len)?,
            read_start: FieldCursor::new(&t.read_start)?,
            read_type: FieldCursor::new(&t.read_type)?,
            accession: accession.into(),
            next_row,
            end_row,
            lens: Vec::new(),
            starts: Vec::new(),
            types: Vec::new(),
            reader: self.reader,
            table: self.table,
        })
    }
}

impl<R: ReadAt> SraPairSource<R> {
    /// Fills `r1` and `r2` with the next spot's biological reads; `Ok(false)` after the last spot.
    pub fn next_spot(&mut self, r1: &mut Record, r2: &mut Record) -> Result<bool, SraError> {
        if self.next_row >= self.end_row {
            return Ok(false);
        }
        let row = self.next_row;
        let (t, r) = (&self.table, &self.reader);
        read_field(&mut self.read_len, &t.read_len, r, row, 4, &mut self.lens, u64::from)?;
        read_field(&mut self.read_start, &t.read_start, r, row, 4, &mut self.starts, |v| v as u32 as u64)?;
        read_field(&mut self.read_type, &t.read_type, r, row, 1, &mut self.types, u64::from)?;
        let segments = self.types.len();
        if self.lens.len() != segments || self.starts.len() != segments {
            return Err(SraError::corrupt(
                "READ_LEN",
                format!(
                    "spot {row} has {segments} read types, {} lengths and {} starts",
                    self.lens.len(),
                    self.starts.len()
                ),
            ));
        }
        let mut bio = (0..segments).filter(|&i| self.types[i] & 1 == 1);
        let (Some(m1), Some(m2), None) = (bio.next(), bio.next(), bio.next()) else {
            let n = (0..segments).filter(|&i| self.types[i] & 1 == 1).count();
            return Err(SraError::layout(format!("spot {row} has {n} biological segments (twain reads pairs)")));
        };
        if self.lens[m1] == 0 || self.lens[m2] == 0 {
            return Err(SraError::layout(format!("spot {row} has a zero-length biological mate")));
        }

        let read = self.read.row(&t.read, r, row)?;
        let spot_len = read.len;
        if self.lens.iter().sum::<u64>() != spot_len {
            return Err(SraError::corrupt("READ", format!("spot {row} holds {spot_len} bases, READ_LEN disagrees")));
        }
        for &k in &[m1, m2] {
            if self.starts[k].saturating_add(self.lens[k]) > spot_len {
                return Err(SraError::corrupt("READ_START", format!("spot {row}: a read runs past the spot")));
            }
        }
        let alt: &[u8] = match (&mut self.altread, &t.altread) {
            (Some(c), Some(col)) => c.row(col, r, row)?.into_bytes(),
            _ => &[],
        };
        if alt.len() as u64 > spot_len {
            return Err(SraError::corrupt("ALTREAD", format!("spot {row}: longer than its READ row")));
        }
        let qual = self.quality.row(&t.quality, r, row)?.into_bytes();
        if qual.len() as u64 != spot_len {
            return Err(SraError::corrupt(
                &t.quality.name,
                format!("spot {row} has {} qualities for {spot_len} bases", qual.len()),
            ));
        }
        let alt_from = spot_len as usize - alt.len();
        for (rec, k, mate) in [(&mut *r1, m1, 1), (&mut *r2, m2, 2)] {
            let (start, len) = (self.starts[k] as usize, self.lens[k] as usize);
            rec.seq.clear();
            rec.seq.extend((start..start + len).map(|i| {
                let e = read.off as usize + i;
                let mut four = 1u8 << ((read.data[e >> 2] >> (6 - 2 * (e & 3))) & 3);
                if i >= alt_from {
                    four |= alt[i - alt_from];
                }
                FOUR_NA[(four & 15) as usize]
            }));
            rec.qual.clear();
            rec.qual.extend(qual[start..start + len].iter().map(|&q| q.saturating_add(33)));
            if let Some(&q) = qual[start..start + len].iter().find(|&&q| q > 93) {
                return Err(SraError::corrupt(&t.quality.name, format!("spot {row}: phred {q} has no FASTQ letter")));
            }
            rec.head.clear();
            write!(rec.head, "{}.{row} {row}/{mate}", self.accession).expect("writing to a Vec");
        }
        self.next_row += 1;
        Ok(true)
    }

    /// Bytes held in the column cursors' buffers: about one stored and one decoded blob per
    /// column, whatever the file size.
    pub fn retained_bytes(&self) -> usize {
        self.read.retained_bytes()
            + self.altread.as_ref().map_or(0, ColumnCursor::retained_bytes)
            + self.quality.retained_bytes()
            + self.read_len.cursor().map_or(0, ColumnCursor::retained_bytes)
            + self.read_start.cursor().map_or(0, ColumnCursor::retained_bytes)
            + self.read_type.cursor().map_or(0, ColumnCursor::retained_bytes)
    }

    /// Blobs whose checksum was verified so far (2025-era loads store none).
    pub fn blobs_verified(&self) -> u64 {
        self.read.verified
            + self.quality.verified
            + self.altread.as_ref().map_or(0, |c| c.verified)
            + self.read_len.cursor().map_or(0, |c| c.verified)
            + self.read_start.cursor().map_or(0, |c| c.verified)
            + self.read_type.cursor().map_or(0, |c| c.verified)
    }
}

impl<R: ReadAt> PairSource for SraPairSource<R> {
    fn next_pair(&mut self, r1: &mut Record, r2: &mut Record) -> anyhow::Result<bool> {
        Ok(self.next_spot(r1, r2)?)
    }
}

//! Bounds-checked little-/byte-swapped integer reads over an in-memory buffer.

use super::SraError;

/// The byte-order marker KAR, KMetadata and column index headers start with (`0x05031988`).
pub(crate) const EYE_CATCHER: u32 = 0x0503_1988;

/// A forward cursor over `buf`. Multi-byte reads are little-endian, or big-endian when `swap` is
/// set (an archive written on a big-endian host). Overruns are [`SraError::Corrupt`] naming `part`.
pub(crate) struct Cursor<'a> {
    buf: &'a [u8],
    pos: usize,
    swap: bool,
    part: &'a str,
}

impl<'a> Cursor<'a> {
    pub(crate) fn new(buf: &'a [u8], swap: bool, part: &'a str) -> Self {
        Self { buf, pos: 0, swap, part }
    }

    pub(crate) fn pos(&self) -> usize {
        self.pos
    }

    pub(crate) fn remaining(&self) -> usize {
        self.buf.len() - self.pos
    }

    pub(crate) fn rest(&self) -> &'a [u8] {
        &self.buf[self.pos..]
    }

    pub(crate) fn err(&self, detail: impl Into<String>) -> SraError {
        SraError::corrupt(self.part, detail)
    }

    pub(crate) fn bytes(&mut self, n: usize) -> Result<&'a [u8], SraError> {
        let end = self.pos.checked_add(n).filter(|&e| e <= self.buf.len()).ok_or_else(|| {
            self.err(format!("truncated: needs {n} bytes at offset {} of {}", self.pos, self.buf.len()))
        })?;
        let out = &self.buf[self.pos..end];
        self.pos = end;
        Ok(out)
    }

    fn array<const N: usize>(&mut self) -> Result<[u8; N], SraError> {
        let mut a: [u8; N] = self.bytes(N)?.try_into().expect("length checked");
        if self.swap {
            a.reverse();
        }
        Ok(a)
    }

    pub(crate) fn u8(&mut self) -> Result<u8, SraError> {
        Ok(self.bytes(1)?[0])
    }

    pub(crate) fn u16(&mut self) -> Result<u16, SraError> {
        self.array().map(u16::from_le_bytes)
    }

    pub(crate) fn u32(&mut self) -> Result<u32, SraError> {
        self.array().map(u32::from_le_bytes)
    }

    pub(crate) fn u64(&mut self) -> Result<u64, SraError> {
        self.array().map(u64::from_le_bytes)
    }

    pub(crate) fn i64(&mut self) -> Result<i64, SraError> {
        self.array().map(i64::from_le_bytes)
    }
}

/// Reads the leading byte-order marker: `Ok(false)` native little-endian, `Ok(true)` swapped,
/// `None` for anything else.
pub(crate) fn byte_order(marker: [u8; 4]) -> Option<bool> {
    match u32::from_le_bytes(marker) {
        EYE_CATCHER => Some(false),
        m if m.swap_bytes() == EYE_CATCHER => Some(true),
        _ => None,
    }
}

/// Unsigned integer of 1, 2, 4 or 8 bytes in file byte order (`KMDataNodeReadAsU64`).
pub(crate) fn uint(bytes: &[u8], swap: bool) -> Option<u64> {
    if !matches!(bytes.len(), 1 | 2 | 4 | 8) {
        return None;
    }
    let mut a = [0u8; 8];
    if swap {
        a[..bytes.len()].copy_from_slice(bytes);
        a[..bytes.len()].reverse();
    } else {
        a[..bytes.len()].copy_from_slice(bytes);
    }
    Some(u64::from_le_bytes(a))
}

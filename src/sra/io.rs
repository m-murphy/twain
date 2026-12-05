//! Random-access input: the reader's only I/O dependency.

use super::SraError;

/// A random-access byte source of known length (a file, an OPFS file behind a JS callback, a
/// byte slice). The reader never needs the whole file in memory.
pub trait ReadAt {
    /// Total length in bytes.
    fn len(&self) -> u64;

    fn is_empty(&self) -> bool {
        self.len() == 0
    }

    /// Fills `buf` with the bytes at `offset..offset + buf.len()`, failing (with [`SraError::Io`])
    /// on a short read.
    fn read_exact_at(&self, offset: u64, buf: &mut [u8]) -> Result<(), SraError>;
}

impl ReadAt for [u8] {
    fn len(&self) -> u64 {
        <[u8]>::len(self) as u64
    }

    fn read_exact_at(&self, offset: u64, buf: &mut [u8]) -> Result<(), SraError> {
        let src = usize::try_from(offset)
            .ok()
            .and_then(|start| self.get(start..start.checked_add(buf.len())?))
            .ok_or_else(|| short_read(offset, buf.len(), <[u8]>::len(self) as u64))?;
        buf.copy_from_slice(src);
        Ok(())
    }
}

impl ReadAt for Vec<u8> {
    fn len(&self) -> u64 {
        self.as_slice().len() as u64
    }

    fn read_exact_at(&self, offset: u64, buf: &mut [u8]) -> Result<(), SraError> {
        self.as_slice().read_exact_at(offset, buf)
    }
}

impl<T: ReadAt + ?Sized> ReadAt for &T {
    fn len(&self) -> u64 {
        (**self).len()
    }

    fn read_exact_at(&self, offset: u64, buf: &mut [u8]) -> Result<(), SraError> {
        (**self).read_exact_at(offset, buf)
    }
}

impl<T: ReadAt + ?Sized> ReadAt for Box<T> {
    fn len(&self) -> u64 {
        (**self).len()
    }

    fn read_exact_at(&self, offset: u64, buf: &mut [u8]) -> Result<(), SraError> {
        (**self).read_exact_at(offset, buf)
    }
}

pub(crate) fn short_read(offset: u64, len: usize, total: u64) -> SraError {
    SraError::Io { detail: format!("short read: {len} bytes at offset {offset} of a {total}-byte file") }
}

/// Native adapter: positional reads on a `std::fs::File`. The only place the SRA reader touches
/// the filesystem.
#[cfg(feature = "native")]
pub struct SraFile {
    file: std::fs::File,
    len: u64,
}

#[cfg(feature = "native")]
impl SraFile {
    pub fn open(path: &std::path::Path) -> Result<Self, SraError> {
        // Callers name the path (`demux::open_sra`).
        let io = |e: std::io::Error| SraError::Io { detail: e.to_string() };
        let file = std::fs::File::open(path).map_err(io)?;
        let len = file.metadata().map_err(io)?.len();
        Ok(Self { file, len })
    }
}

#[cfg(feature = "native")]
impl ReadAt for SraFile {
    fn len(&self) -> u64 {
        self.len
    }

    fn read_exact_at(&self, offset: u64, buf: &mut [u8]) -> Result<(), SraError> {
        if offset.checked_add(buf.len() as u64).is_none_or(|end| end > self.len) {
            return Err(short_read(offset, buf.len(), self.len));
        }
        positional_read(&self.file, offset, buf)
            .map_err(|e| SraError::Io { detail: format!("reading {} bytes at offset {offset}: {e}", buf.len()) })
    }
}

#[cfg(all(feature = "native", unix))]
fn positional_read(file: &std::fs::File, offset: u64, buf: &mut [u8]) -> std::io::Result<()> {
    std::os::unix::fs::FileExt::read_exact_at(file, buf, offset)
}

#[cfg(all(feature = "native", windows))]
fn positional_read(file: &std::fs::File, mut offset: u64, mut buf: &mut [u8]) -> std::io::Result<()> {
    use std::os::windows::fs::FileExt;
    while !buf.is_empty() {
        match file.seek_read(buf, offset)? {
            0 => return Err(std::io::ErrorKind::UnexpectedEof.into()),
            n => {
                buf = &mut buf[n..];
                offset += n as u64;
            }
        }
    }
    Ok(())
}

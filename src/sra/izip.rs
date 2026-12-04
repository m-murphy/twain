//! `iunzip`, the decoder of `izip_encoding` (integer columns such as per-row `READ_LEN` and
//! `READ_START`). Written from `ncbi-vdb` `libs/vxf/irzip.c` (`iunzip`, `iunzip_func_v1`),
//! `libs/vxf/irzip.impl.h` (`DECODE`), `libs/vxf/iunzip.c` (`iunzip_func_v0`,
//! `deserialize_encoded`, `decode_encoded`) and `libs/vxf/izip-decode.impl.h`.
//!
//! - Frame versions 1–3 (irzip): byte planes, each a raw-DEFLATE stream of `N` bytes, ORed into
//!   the residuals; then `min`/`slope` (one series) or two interleaved delta series (version 3).
//! - Frame version 0 (izip): forms 1–3 (DEFLATEd and/or `min`-offset packed arrays). Form 0, the
//!   floating-point line-segment model, isn't in any fixture and is `UnsupportedCodec`.
//!
//! Arithmetic wraps in the element width, so signed and unsigned columns decode the same bits.
//! Output is little-endian, `elem_bytes` per element.

use super::blob::{self, Frame};
use super::SraError;
use flate2::Decompress;

const DELTA_POS: i64 = 0x7fff_ffff_ffff_fff0;
const DELTA_NEG: i64 = 0x7fff_ffff_ffff_fff1;
const DELTA_BOTH: i64 = 0x7fff_ffff_ffff_fff2;

/// Decodes one `izip_encoding` blob's data into `out` (cleared). `scratch` holds one plane.
/// Returns the decoded data bits.
pub(crate) fn iunzip(
    z: &mut Decompress,
    frame: &Frame,
    data: &[u8],
    data_bits: u64,
    elem_bytes: usize,
    out: &mut Vec<u8>,
    scratch: &mut Vec<u8>,
    column: &str,
) -> Result<u64, SraError> {
    if frame.skipped() {
        out.clear();
        out.extend_from_slice(data);
        return Ok(data_bits);
    }
    let osize = usize::try_from(frame.osize).map_err(|_| SraError::corrupt(column, "oversized blob"))?;
    if !matches!(elem_bytes, 1 | 2 | 4 | 8) || osize % elem_bytes != 0 {
        return Err(SraError::corrupt(column, format!("izip output of {osize} bytes in {elem_bytes}-byte elements")));
    }
    let n = osize / elem_bytes;
    let mut y = Vec::with_capacity(n);
    match frame.version {
        0 => izip_v0(z, data, n, elem_bytes, &mut y, scratch, column)?,
        1..=3 => irzip(z, frame, data, n, elem_bytes, &mut y, scratch, column)?,
        v => {
            return Err(SraError::UnsupportedCodec { column: column.to_string(), codec: format!("izip_encoding v{v}") })
        }
    }
    out.clear();
    out.reserve(osize);
    for v in y {
        out.extend_from_slice(&v.to_le_bytes()[..elem_bytes]);
    }
    Ok(osize as u64 * 8)
}

fn mask(elem_bytes: usize) -> u64 {
    if elem_bytes == 8 {
        u64::MAX
    } else {
        (1u64 << (8 * elem_bytes)) - 1
    }
}

/// irzip (`DECODE` in `irzip.impl.h`). `y` receives `n` elements, each masked to the width.
#[allow(clippy::too_many_arguments)]
fn irzip(
    z: &mut Decompress,
    frame: &Frame,
    data: &[u8],
    n: usize,
    elem_bytes: usize,
    y: &mut Vec<u64>,
    scratch: &mut Vec<u8>,
    column: &str,
) -> Result<(), SraError> {
    let unsupported = |d: String| SraError::UnsupportedCodec { column: column.to_string(), codec: d };
    let planes = *frame.ops.first().ok_or_else(|| SraError::corrupt(column, "irzip frame without planes"))?;
    let (min, slope, series) = match frame.args[..] {
        [m] => ([m, 0], [0, 0], 1),
        [m, s] | [m, s, _] => ([m, 0], [s, 0], 1),
        [m0, s0, m1, s1] => ([m0, m1], [s0, s1], 2),
        _ => return Err(SraError::corrupt(column, format!("irzip frame with {} args", frame.args.len()))),
    };
    if elem_bytes < 8 && planes >> elem_bytes != 0 {
        return Err(unsupported(format!("irzip planes {planes:#04x} for {elem_bytes}-byte elements")));
    }
    let m = mask(elem_bytes);
    y.clear();
    y.resize(n, 0);
    let mut at = 0usize;
    for k in 0..8 {
        if planes & (1 << k) == 0 {
            continue;
        }
        at += blob::inflate_exact(z, &data[at..], n, scratch, column)?;
        for (v, &b) in y.iter_mut().zip(scratch.iter()) {
            *v |= (b as u64) << (8 * k);
        }
    }
    if at != data.len() {
        return Err(SraError::corrupt(column, "irzip planes don't cover the blob data"));
    }
    let add = |a: u64, b: u64| a.wrapping_add(b) & m;
    let sub = |a: u64, b: u64| a.wrapping_sub(b) & m;
    if series == 2 {
        // NCBI's loop, quirks included: `last[1] == 0` means "no secondary value yet", and a
        // main-series row only takes `min[0]` at row 0.
        let mut last = [0usize; 2];
        for i in 0..n {
            let s = (y[i] & 1) as usize;
            let val = y[i] >> 1;
            if s == 0 && i == 0 {
                y[i] = min[0] as u64 & m;
                last[0] = i;
            }
            if s == 1 && last[1] == 0 {
                y[i] = min[1] as u64 & m;
                last[1] = i;
            }
            let base = y[last[s]];
            y[i] = match slope[s] {
                DELTA_POS => add(base, val),
                DELTA_NEG => sub(base, val),
                _ if val & 1 == 0 => add(base, val >> 1),
                _ => sub(base, val >> 1),
            };
            last[s] = i;
        }
        return Ok(());
    }
    let (min0, slope0) = (min[0] as u64 & m, slope[0]);
    match slope0 {
        0 if min0 == 0 => {}
        DELTA_POS | DELTA_NEG | DELTA_BOTH if n > 0 => {
            y[0] = min0;
            for i in 1..n {
                y[i] = match slope0 {
                    DELTA_POS => add(y[i - 1], y[i]),
                    DELTA_NEG => sub(y[i - 1], y[i]),
                    _ if y[i] & 1 == 1 => sub(y[i - 1], y[i] >> 1),
                    _ => add(y[i - 1], y[i] >> 1),
                };
            }
        }
        DELTA_POS | DELTA_NEG | DELTA_BOTH => {}
        _ => {
            let mut base = min0;
            for v in y.iter_mut() {
                *v = add(*v, base);
                base = base.wrapping_add(slope0 as u64);
            }
        }
    }
    Ok(())
}

/// izip version 0 (`iunzip_func_v0`): `u8 flags`, `u32 data_count`, then by `flags & 3`:
/// 1 = DEFLATEd array, 2 = `i64 min` + plain array, 3 = `i64 min` + DEFLATEd array. The array's
/// element width is its byte length over `data_count`. Values go through NCBI's `(int32_t)` cast.
#[allow(clippy::too_many_arguments)]
fn izip_v0(
    z: &mut Decompress,
    data: &[u8],
    n: usize,
    elem_bytes: usize,
    y: &mut Vec<u64>,
    scratch: &mut Vec<u8>,
    column: &str,
) -> Result<(), SraError> {
    let bad = |d: &str| SraError::corrupt(column, format!("izip v0: {d}"));
    if data.len() < 5 {
        return Err(bad("truncated header"));
    }
    let flags = data[0];
    let count = u32::from_le_bytes(data[1..5].try_into().unwrap()) as usize;
    let form = flags & 3;
    let size_type = (flags >> 2) & 3;
    if form == 0 {
        return Err(SraError::UnsupportedCodec {
            column: column.to_string(),
            codec: "izip_encoding v0 (line-segment form)".into(),
        });
    }
    if count != n {
        return Err(bad("element count disagrees with the blob header"));
    }
    let (min, body) = if form & 2 != 0 {
        let b = data.get(5..13).ok_or_else(|| bad("truncated min"))?;
        (i64::from_le_bytes(b.try_into().unwrap()) as u64, &data[13..])
    } else {
        (0, &data[5..])
    };
    let array: &[u8] = if form & 1 != 0 {
        // At most 8 bytes per element; the stream must end within that.
        inflate_upto(z, body, 8 * n, scratch, column)?;
        scratch
    } else {
        body
    };
    if n == 0 {
        y.clear();
        return Ok(());
    }
    let w = array.len() / n;
    if !matches!(w, 1 | 2 | 4 | 8) || w * n != array.len() {
        return Err(bad("array width isn't 1, 2, 4 or 8 bytes"));
    }
    if (form == 1 && w != 1 << size_type) || (form != 1 && (1usize << size_type) > elem_bytes) {
        return Err(bad("array width disagrees with the element size"));
    }
    let m = mask(elem_bytes);
    y.clear();
    y.extend(array.chunks_exact(w).map(|c| {
        let mut a = [0u8; 8];
        a[..w].copy_from_slice(c);
        let v = u64::from_le_bytes(a).wrapping_add(min);
        (v as u32 as i32 as i64 as u64) & m
    }));
    Ok(())
}

/// Raw-DEFLATE `input` into `out`, which must end the stream within `cap` bytes.
fn inflate_upto(z: &mut Decompress, input: &[u8], cap: usize, out: &mut Vec<u8>, column: &str) -> Result<(), SraError> {
    use flate2::{FlushDecompress, Status};
    z.reset(false);
    out.clear();
    out.reserve(cap + 1);
    let status = z
        .decompress_vec(input, out, FlushDecompress::Finish)
        .map_err(|e| SraError::corrupt(column, format!("izip DEFLATE: {e}")))?;
    if status != Status::StreamEnd || out.len() > cap {
        return Err(SraError::corrupt(column, "izip DEFLATE stream is malformed or too long"));
    }
    Ok(())
}

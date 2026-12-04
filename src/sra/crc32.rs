//! NCBI CRC-32, as used for blob checksums.
//!
//! Source: `ncbi-vdb` `libs/klib/crc32.c` (`CRC32`, `sCRC32_tbl_`). MSB-first ("non-reflected"),
//! polynomial `0x04C11DB7`, initial value 0, no input/output reflection and no final XOR. This is
//! not the reflected IEEE CRC that zlib and `flate2::Crc` compute.

const POLY: u32 = 0x04C1_1DB7;

/// `TABLES[k][x]`: the CRC of byte `x` followed by `k` zero bytes. `TABLES[0]` is NCBI's
/// byte-at-a-time table; the others let [`update`] take 8 bytes per step ("slicing-by-8").
const TABLES: [[u32; 256]; 8] = {
    let mut t = [[0u32; 256]; 8];
    let mut i = 0;
    while i < 256 {
        let mut c = (i as u32) << 24;
        let mut k = 0;
        while k < 8 {
            c = if c & 0x8000_0000 != 0 { (c << 1) ^ POLY } else { c << 1 };
            k += 1;
        }
        t[0][i] = c;
        i += 1;
    }
    let mut k = 1;
    while k < 8 {
        let mut i = 0;
        while i < 256 {
            let prev = t[k - 1][i];
            t[k][i] = (prev << 8) ^ t[0][(prev >> 24) as usize];
            i += 1;
        }
        k += 1;
    }
    t
};
const TABLE: [u32; 256] = TABLES[0];

/// Continues an NCBI CRC-32 over `data` from `crc` (start from 0).
pub(crate) fn update(mut crc: u32, data: &[u8]) -> u32 {
    let t = &TABLES;
    let mut chunks = data.chunks_exact(8);
    for c in &mut chunks {
        let a = crc ^ u32::from_be_bytes([c[0], c[1], c[2], c[3]]);
        crc = t[7][(a >> 24) as usize]
            ^ t[6][(a >> 16) as u8 as usize]
            ^ t[5][(a >> 8) as u8 as usize]
            ^ t[4][a as u8 as usize]
            ^ t[3][c[4] as usize]
            ^ t[2][c[5] as usize]
            ^ t[1][c[6] as usize]
            ^ t[0][c[7] as usize];
    }
    bytewise(crc, chunks.remainder())
}

fn bytewise(mut crc: u32, data: &[u8]) -> u32 {
    for &b in data {
        crc = (crc << 8) ^ TABLE[((crc >> 24) as u8 ^ b) as usize];
    }
    crc
}

pub(crate) fn crc32(data: &[u8]) -> u32 {
    update(0, data)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Vectors from `notes/ncbi-vdb-format.md` §5.1, cross-checked against `sCRC32_tbl_` in
    /// `libs/klib/crc32.c`.
    #[test]
    fn matches_ncbi_vectors() {
        assert_eq!(crc32(b""), 0);
        assert_eq!(crc32(b"a"), 0xA864_DB20);
        assert_eq!(crc32(b"123456789"), 0x89A1_897F);
        assert_eq!(crc32(b"The quick brown fox jumps over the lazy dog"), 0xC948_7F7E);
        let all: Vec<u8> = (0..=255u8).collect();
        assert_eq!(crc32(&all), 0xAC14_8725);
        assert_eq!(crc32(&[0, 0, 0, 0]), 0);
        assert_eq!(update(crc32(b"12345"), b"6789"), 0x89A1_897F);
        assert_eq!((TABLE[1], TABLE[2], TABLE[0x61]), (0x04C1_1DB7, 0x0982_3B6E, 0xA864_DB20));
    }

    #[test]
    fn eight_bytes_at_a_time_equals_byte_at_a_time() {
        let data: Vec<u8> = (0..1000u32).map(|i| (i.wrapping_mul(2_654_435_761) >> 13) as u8).collect();
        for len in [0, 1, 7, 8, 9, 15, 16, 17, 255, 1000] {
            for start in [0, 3] {
                let s = &data[start..len.max(start)];
                assert_eq!(update(0x1234_5678, s), bytewise(0x1234_5678, s), "len {len} start {start}");
            }
        }
    }

    #[test]
    fn differs_from_reflected_ieee_crc() {
        for input in [&b"a"[..], b"123456789", &[0, 0, 0, 0]] {
            let mut ieee = flate2::Crc::new();
            ieee.update(input);
            assert_ne!(crc32(input), ieee.sum(), "{input:?}");
        }
    }
}

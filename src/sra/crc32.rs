//! NCBI CRC-32, as used for blob checksums.
//!
//! Source: `ncbi-vdb` `libs/klib/crc32.c` (`CRC32`, `sCRC32_tbl_`). MSB-first ("non-reflected"),
//! polynomial `0x04C11DB7`, initial value 0, no input/output reflection and no final XOR. This is
//! not the reflected IEEE CRC that zlib and `flate2::Crc` compute.

const POLY: u32 = 0x04C1_1DB7;

const TABLE: [u32; 256] = {
    let mut t = [0u32; 256];
    let mut i = 0;
    while i < 256 {
        let mut c = (i as u32) << 24;
        let mut k = 0;
        while k < 8 {
            c = if c & 0x8000_0000 != 0 { (c << 1) ^ POLY } else { c << 1 };
            k += 1;
        }
        t[i] = c;
        i += 1;
    }
    t
};

/// Continues an NCBI CRC-32 over `data` from `crc` (start from 0).
pub(crate) fn update(mut crc: u32, data: &[u8]) -> u32 {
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
    fn differs_from_reflected_ieee_crc() {
        for input in [&b"a"[..], b"123456789", &[0, 0, 0, 0]] {
            let mut ieee = flate2::Crc::new();
            ieee.update(input);
            assert_ne!(crc32(input), ieee.sum(), "{input:?}");
        }
    }
}

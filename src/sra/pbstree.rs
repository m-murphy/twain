//! Persisted binary search tree, the container format of the KAR table of contents and of
//! KMetadata.
//!
//! Source: `ncbi-vdb` `libs/klib/pbstree-priv.h`, `libs/klib/pbstree-impl.c`
//! (`PBSTreeImplGetVTable`, `PBSTreeImplGetNodeData{8,16,32}`, `PBSTreeImplSize`).
//!
//! ```text
//! u32 num_nodes            // 0: empty tree, 4 bytes in total
//! u32 data_size
//! uW  data_idx[num_nodes]  // W = 1 if data_size <= 256, 2 if <= 65536, else 4
//! u8  data[data_size]      // node i = data[idx[i] .. idx[i+1]] (last ends at data_size)
//! ```

use super::bytes::Cursor;
use super::SraError;

/// Splits the tree at the start of `buf` into its node payloads (in key order). Returns the nodes
/// and the tree's total byte size, so callers can find what follows it.
pub(crate) fn parse<'a>(buf: &'a [u8], swap: bool, part: &'a str) -> Result<(Vec<&'a [u8]>, usize), SraError> {
    let mut c = Cursor::new(buf, swap, part);
    let num_nodes = c.u32()? as usize;
    if num_nodes == 0 {
        return Ok((Vec::new(), 4));
    }
    let data_size = c.u32()? as usize;
    if num_nodes > data_size.max(1) {
        return Err(c.err(format!("tree has {num_nodes} nodes in {data_size} bytes")));
    }
    let mut idx = Vec::with_capacity(num_nodes);
    for _ in 0..num_nodes {
        idx.push(match data_size {
            0..=256 => c.u8()? as usize,
            257..=65536 => c.u16()? as usize,
            _ => c.u32()? as usize,
        });
    }
    let data = c.bytes(data_size)?;
    let mut nodes = Vec::with_capacity(num_nodes);
    for (i, &start) in idx.iter().enumerate() {
        let end = idx.get(i + 1).copied().unwrap_or(data_size);
        if start > end || end > data_size {
            return Err(SraError::corrupt(part, format!("tree node {i} spans {start}..{end} of {data_size} bytes")));
        }
        nodes.push(&data[start..end]);
    }
    Ok((nodes, c.pos()))
}

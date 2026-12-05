//! KMetadata (`md/cur`): a tree of named nodes, each with attributes, children and a value.
//!
//! Source: `ncbi-vdb` `libs/kdb/rmeta.c` (`KRMetadataPopulate`), `libs/kdb/rmetadatanode.c`
//! (`KRMDataNodeInflate`, `KRMDataNodeInflate_v1`, `KRMAttrNodeInflate`), `libs/kdb/kdbfmt.h`
//! (`KDBHdr`), `libs/kdb/metanode-base.c` (`KMDataNodeReadAsU64`).
//!
//! ```text
//! u32 endian, u32 version (1 or 2), PBSTree of root children
//! v2 node: u8 bits (bit0 attrs, bit1 children, bits2..7 name_len - 1), name,
//!          [PBSTree attrs: "name\0value"], [PBSTree children], value = the rest
//! v1 node: "name\0value"
//! ```

use super::bytes::{byte_order, uint, Cursor};
use super::{pbstree, SraError};

const MAX_DEPTH: usize = 64;

#[derive(Debug, Default)]
pub(crate) struct Node {
    pub(crate) name: String,
    attrs: Vec<(String, Vec<u8>)>,
    children: Vec<Node>,
    pub(crate) value: Vec<u8>,
}

/// A parsed metadata file. Integer values are in the file's byte order.
pub(crate) struct Metadata {
    pub(crate) root: Node,
    swap: bool,
}

impl Node {
    pub(crate) fn children(&self) -> &[Node] {
        &self.children
    }

    /// The node at a `/`-separated path below this one.
    pub(crate) fn get(&self, path: &str) -> Option<&Node> {
        path.split('/')
            .filter(|p| !p.is_empty())
            .try_fold(self, |n, part| n.children.iter().find(|c| c.name == part))
    }

    pub(crate) fn attr(&self, name: &str) -> Option<&[u8]> {
        self.attrs.iter().find(|(k, _)| k == name).map(|(_, v)| v.as_slice())
    }

    pub(crate) fn attr_str(&self, name: &str) -> Option<String> {
        self.attr(name).map(|v| String::from_utf8_lossy(v).into_owned())
    }
}

impl Metadata {
    pub(crate) fn parse(buf: &[u8], part: &str) -> Result<Metadata, SraError> {
        if buf.len() < 8 {
            return Err(SraError::corrupt(part, "metadata shorter than its header"));
        }
        let swap = byte_order(buf[..4].try_into().expect("4 bytes"))
            .ok_or_else(|| SraError::corrupt(part, "bad metadata byte-order marker"))?;
        let version = Cursor::new(&buf[4..8], swap, part).u32()?;
        let mut root = Node { name: String::new(), ..Node::default() };
        match version {
            1 => root.children = inflate_v1(&buf[8..], swap, part)?,
            2 => root.children = inflate_v2(&buf[8..], swap, part, 0)?.0,
            v => return Err(SraError::corrupt(part, format!("unknown metadata version {v}"))),
        }
        Ok(Metadata { root, swap })
    }

    pub(crate) fn get(&self, path: &str) -> Option<&Node> {
        self.root.get(path)
    }

    /// A node value as an unsigned integer of 1, 2, 4 or 8 bytes.
    pub(crate) fn uint(&self, node: &Node) -> Option<u64> {
        uint(&node.value, self.swap)
    }

    pub(crate) fn swap(&self) -> bool {
        self.swap
    }
}

fn inflate_v1(buf: &[u8], swap: bool, part: &str) -> Result<Vec<Node>, SraError> {
    let (nodes, _) = pbstree::parse(buf, swap, part)?;
    nodes
        .into_iter()
        .map(|raw| {
            let z = raw.iter().position(|&b| b == 0).ok_or_else(|| SraError::corrupt(part, "v1 node without a name"))?;
            Ok(Node {
                name: String::from_utf8_lossy(&raw[..z]).into_owned(),
                value: raw[z + 1..].to_vec(),
                ..Node::default()
            })
        })
        .collect()
}

fn inflate_v2(buf: &[u8], swap: bool, part: &str, depth: usize) -> Result<(Vec<Node>, usize), SraError> {
    if depth > MAX_DEPTH {
        return Err(SraError::corrupt(part, "metadata nested too deeply"));
    }
    let (raws, size) = pbstree::parse(buf, swap, part)?;
    let mut out = Vec::with_capacity(raws.len());
    for raw in raws {
        let mut c = Cursor::new(raw, swap, part);
        let bits = c.u8()?;
        let name = String::from_utf8_lossy(c.bytes((bits >> 2) as usize + 1)?).into_owned();
        let mut node = Node { name, ..Node::default() };
        let mut rest = c.rest();
        if bits & 1 != 0 {
            let (attrs, used) = pbstree::parse(rest, swap, part)?;
            for a in attrs {
                let z = a.iter().position(|&b| b == 0).ok_or_else(|| SraError::corrupt(part, "attribute without a name"))?;
                node.attrs.push((String::from_utf8_lossy(&a[..z]).into_owned(), a[z + 1..].to_vec()));
            }
            rest = &rest[used..];
        }
        if bits & 2 != 0 {
            let (children, used) = inflate_v2(rest, swap, part, depth + 1)?;
            node.children = children;
            rest = &rest[used..];
        }
        node.value = rest.to_vec();
        out.push(node);
    }
    Ok((out, size))
}

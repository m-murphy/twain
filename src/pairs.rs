//! Pair sources: where the demux read loop pulls read pairs from.
//!
//! Demux only needs one header/sequence/quality record per mate, so any input that can fill two
//! reused `Record`s plugs in: two FASTQ streams here, or a decoded container that synthesises
//! headers. Headers go through the same chemistry header parsing whatever the source.

use crate::chemistry;
use crate::fastq::{mate_id, Reader, Record};
use anyhow::{bail, Result};

pub trait PairSource {
    /// Fills `r1` and `r2` with the next read pair, reusing their buffers; `Ok(false)` at the end.
    fn next_pair(&mut self, r1: &mut Record, r2: &mut Record) -> Result<bool>;

    /// Whether the pairs read so far came from more than one sequencing run.
    fn multiple_runs(&self) -> bool {
        false
    }
}

/// Two FASTQ readers in lockstep. Fails when the files hold different numbers of reads or mate
/// names disagree, and flags multiple runs when the Casava run prefix of R1 headers changes.
pub struct FastqPairSource {
    rd1: Reader,
    rd2: Reader,
    label1: String,
    label2: String,
    first_run_prefix: Option<Vec<u8>>,
    started: bool,
    multiple_runs: bool,
}

impl FastqPairSource {
    pub fn new(rd1: Reader, rd2: Reader, label1: impl Into<String>, label2: impl Into<String>) -> Self {
        Self {
            rd1,
            rd2,
            label1: label1.into(),
            label2: label2.into(),
            first_run_prefix: None,
            started: false,
            multiple_runs: false,
        }
    }
}

impl PairSource for FastqPairSource {
    fn next_pair(&mut self, r1: &mut Record, r2: &mut Record) -> Result<bool> {
        match (self.rd1.next_into(r1)?, self.rd2.next_into(r2)?) {
            (false, false) => return Ok(false),
            (true, true) => {}
            _ => bail!("{} and {} have different numbers of reads", self.label1, self.label2),
        }
        let prefix = chemistry::run_prefix_bytes(&r1.head);
        if !self.started {
            self.started = true;
            self.first_run_prefix = prefix.map(<[u8]>::to_vec);
        } else if let (Some(exp), Some(cur)) = (&self.first_run_prefix, prefix) {
            self.multiple_runs |= cur != exp.as_slice();
        }
        if mate_id(&r1.head) != mate_id(&r2.head) {
            bail!(
                "read names differ between mates: {} vs {}",
                String::from_utf8_lossy(&r1.head),
                String::from_utf8_lossy(&r2.head)
            );
        }
        Ok(true)
    }

    fn multiple_runs(&self) -> bool {
        self.multiple_runs
    }
}

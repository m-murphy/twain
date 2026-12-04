//! Post-calling annotation modules:
//! - [`v1`]: byte-identical MAD4HatTeR v1.0 postprocessing (homopolymer + TRF N-masking).
//! - [`rich`]: lossless `twain` canonical annotation (alignment QC, exact-period HP/STR variant
//!   typing, deterministic `core_asv`, and `haplotypes.tsv` + `alleles.tsv`).

pub mod aa;
pub mod catalog;
pub mod project;
pub mod resistance;
pub mod rich;
pub mod trf;
pub mod v1;

pub use v1::{annotate_in_memory, run, AnnotateOutput, InMemoryOptions, Options};
pub(crate) use v1::read_fasta_str;

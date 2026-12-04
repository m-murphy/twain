//! Post-calling annotation and projection modules:
//! - [`v1`]: byte-identical MAD4HatTeR v1.0 postprocessing (homopolymer + TRF N-masking).
//! - [`trf`]: pure-Rust Benson (1999) WDP tandem-repeat masker matching MAD4HatTeR's `trf` parameters.
//! - [`rich`]: lossless canonical annotation (`haplotypes.tsv`, `alleles.tsv`, exact-period HP/STR typing).
//! - [`aa`]: reference-anchored amino-acid, phased microhaplotype, and CDS variant calling.
//! - [`catalog`]: versioned clinical curation catalog for resistance markers, windows, profiles, and controls.
//! - [`project`]: deterministic allele filtering, collapse-mode projection, and `FilterPolicy`.
//! - [`resistance`]: unified clinical resistance projection engine (calls, windows, profiles, prevalence, exports).

pub mod aa;
pub mod catalog;
pub mod project;
pub mod resistance;
pub mod rich;
pub mod trf;
pub mod v1;

pub use v1::{annotate_in_memory, run, AnnotateOutput, InMemoryOptions, Options};
pub(crate) use v1::read_fasta_str;

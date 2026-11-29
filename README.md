# teaparty

Amplicon allele calling for the MAD4HatTeR *P. falciparum* panel, as a single binary.

teaparty grew out of a rewrite of [mad4hatter](https://github.com/EPPIcenter/mad4hatter) v1.0.
Its first version reproduces v1.0's outputs byte for byte, with 17× less run time on the test set.
Next, it replaces DADA2 with a caller designed for this panel.

## Status

| Step | v1.0 | teaparty now |
|---|---|---|
| Primer demultiplexing, trimming, filtering, dereplication | cutadapt + DADA2 `filterAndTrim`/`derepFastq` | `teaparty demux` |
| Denoising (allele calling) | DADA2 1.28 in R | `R/dada_overlaps.R` (DADA2 1.28), to be replaced |
| Alignment, masking, pseudo-CIGARs, allele table | R/Python postprocessing | `teaparty annotate` |

## Build and test

```sh
cargo build --release
cargo test --release
```

The tests include fixtures copied from mad4hatter v1.0 (`tests/v1_fixtures/`). The v1.0 outputs
are the regression reference.

## Layout

- `src/`: the `teaparty` binary (`demux`, `annotate`)
- `R/dada_overlaps.R`: the DADA2 denoising step, used until the new caller lands
- `panel/`: panel amplicon info, references and resistance-marker tables (from mad4hatter v1.0)
- `docs/spec/`: specifications for reproducing cutadapt 4.4, DADA2 1.28, Biostrings and the
  v1.0 postprocessing, plus a walkthrough of how DADA2 calls alleles
- `docs/RESEARCH.md`: benchmark results and open questions
- `docs/design/`: the design for the new allele caller (`caller.md`) and how it is evaluated
  (`evaluation.md`)
- `bench/`: benchmark harness (in-silico strain mixtures, ISGlobal lab mixtures, controls) and
  the `mix` tool that builds in-silico mixtures

Most `bench/` scripts still use absolute paths to the benchmark data
(`~/data/mad4hatter_bench`) and to the mad4hatter v1.0 checkout. The data itself is not in this
repository.

# twain

**Two-read Amplicon Inference** — paired-end amplicon haplotype calling with a physical error model, as a single Rust binary.

`twain` started as a byte-for-byte rewrite of [mad4hatter](https://github.com/EPPIcenter/mad4hatter)
v1.0's preprocessing and postprocessing (17× faster on the test set). It now preprocesses paired
reads natively instead of emulating cutadapt and `filterAndTrim`, and replaces DADA2 1.28 with a
physical error model designed for low-input multiplexed panels and general paired-end amplicon
sequencing: paired-read overlap resolution before calling, early-cycle PCR template jackpots,
pre-PCR DNA damage, cross-run population priors, pinned batch-invariant run calibration (R7), and
per-call artifact flags and numeric scores.

## Subcommands

| Step | mad4hatter v1.0 | twain |
|---|---|---|
| Primer demultiplexing, read-through and quality trimming, phiX, dereplication | cutadapt + DADA2 `filterAndTrim`/`derepFastq` | native (`twain demux`) |
| Pass 1 pair merging & write-once Level-1 Parquet store | — | `twain call --level1-dir` |
| Cross-run field allele database (replaces pseudo-pooling) | DADA2 `pool = pseudo` | `twain db-build` |
| Pinned run-level error calibration (batch-invariant R7) | — | `twain calibrate-run` |
| Allele calling + per-call scores/flags + contamination QC | DADA2 1.28 in R | `twain call --model` |
| Alignment, masking, pseudo-CIGARs, allele tables | R/Python postprocessing | `twain annotate` |

## Build and test

```sh
cargo build --release
cargo test --release
```

The test suite includes regression fixtures copied from mad4hatter v1.0 (`tests/v1_fixtures/`) plus
unit tests covering Pass 1 merging, Pass 2 jackpot/NB tails, artifact flags, and calibration
round-trip batch invariance.

## Quickstart workflow

```sh
# 1. Demultiplex, trim & dereplicate each sample's FASTQs. Chemistry (2-colour NextSeq/NovaSeq
#    or 4-colour MiSeq) is detected per file; --chemistry auto is the default.
twain demux -1 SAMPLE_R1.fastq.gz -2 SAMPLE_R2.fastq.gz \
  -a panel/v2/v2_amplicon_info.tsv --reference panel/v2/v2_reference.fasta --derep-dir derep/

# 2. Pass 1 (pair merging, expected-error and N filtering, write-once Level-1 Parquet)
#    + pinned run calibration. Giving demux --level1-dir instead runs Pass 1 fused.
twain call --derep-dir derep/ --amplicon-info panel/v2/v2_amplicon_info.tsv \
  --reference panel/v2/v2_reference.fasta --level1-dir level1/ --run-name MY_RUN -t 8
twain calibrate-run --from-level1 level1/ --run-name MY_RUN -t 8 -o out/calibration.tsv

# 3. Build a cross-run allele database from OTHER field runs (never the current plate or controls)
twain db-build --level1-dir level1/ --runs OTHER_FIELD_RUN \
  --exclude neg,negative,blank,water,ntc,pos,3d7,w2,dd2,hb3,d10 \
  --min-artifact-fraction 0.05 -o db/field_snapshot.tsv

# 4. Call batch-invariantly (drop --contamination when re-calling a single --sample <ID>
#    for bit-for-bit R7 identity with the full plate; contamination columns are plate-wide)
twain call --from-level1 level1/ --run-name MY_RUN \
  --amplicon-info panel/v2/v2_amplicon_info.tsv --reference panel/v2/v2_reference.fasta \
  --model --calibration out/calibration.tsv --db db/field_snapshot.tsv \
  --densities densities.tsv --contamination -t 8 -o out/dada2.clusters.txt

# 5. Align, mask & write v1.0-compatible MAD4HatTeR allele tables
twain annotate --clusters out/dada2.clusters.txt \
  --reference panel/v2/v2_reference.fasta --amplicon-info panel/v2/v2_amplicon_info.tsv \
  -o out/annotated/
```

`twain demux` options: `--chemistry auto|2colour|4colour`, `-e/--primer-errors` (default 1
mismatch per primer, IUPAC aware), `-q/--quality` (3′ quality-trim cutoff, default 20),
`-m/--min-len` (per-mate length after trimming, default 50), `--max-ee` (Pass-1 expected-error
cap, default 3.0) and `--keep-phix`. At least one of `--level1-dir` and `--derep-dir` is required.

`twain demux --sra SRR33216516.sra` reads an unaligned paired-end `.sra` (from `prefetch` or AWS
Open Data) directly, in place of `-1`/`-2`, without `fasterq-dump`. The sample name defaults to the
file name without `.sra` (`--sample` overrides it), and the outputs are byte-identical to `-1`/`-2`
on the run's ENA FASTQs except for the provenance `source` (`sra_fused`/`sra_derep`). Both current
(2025, fixed read lengths, `ORIGINAL_QUALITY`) and older (2020, per-spot read lengths, `QUALITY`,
CRC-checked blobs) Illumina loads are read. Filtered reads
(`RD_FILTER`) are kept, as in ENA's FASTQs; this default awaits confirmation on a run that filters.
`twain sra-info FILE` checks a file first. Aligned (cSRA), SRA Lite and single-end runs, and
encodings twain doesn't decode, fail with a message naming `fasterq-dump` or ENA FASTQ instead.

### Read accounting

Every read pair is counted at exactly one drop point. `sample.parquet` and the demux summaries
satisfy these identities per sample:

```text
input_pairs   == dropped_no_fwd_primer + dropped_no_rev_primer + dropped_mismatched_primers
               + dropped_ambiguous_primer + dropped_primer_dimer + demuxed_pairs
demuxed_pairs == dropped_short + dropped_phix + filtered_pairs
trimmed_readthrough <= demuxed_pairs
```

`dropped_primer_dimer` is a lower bound covering same-target, cross-target, and ambiguous-primer dimers whose opposite primer matches within `--primer-errors` and collapses the insert below `--min-len` (and below the target's expected insert length when known); dimers with more errors or read `N`s in the opposite primer fall through to `dropped_short` or `dropped_mismatched_primers`. Because dimers drop before `demuxed_pairs`, neither `trimmed_readthrough` nor per-amplicon derep `reads_in` counts them.

Pass 1 (`locus.parquet` per locus, `sample.parquet` per sample):

```text
pairs_in == pairs_merged + pairs_joined + pairs_dropped_short + pairs_dropped_overlap
          + pairs_dropped_n + pairs_dropped_ee
```

When demux and Pass 1 run fused, `filtered_pairs == pairs_in` for each sample.

## Outputs (`call --model`)

- `dada2.clusters.txt` — v1.0-compatible cluster table for `twain annotate`
- `calls.tsv` — per-call evidence (`reads`, `share`, `log10_tail`, `log10_odds`, `needs_prior`),
  dedicated numeric mechanism scores (`expected_templates`, `chimera_score`, `stutter_rate`,
  `damage_delta`, `single_read_ratio`, `crosstalk_p`, `plate_match_frac`), and `;`-joined `flags`
- `samples.tsv` — per-sample physical QC (`pairs`, `loci_called`, `prior_genomes`, fitted `genomes`,
  fitted `damage`, `detection_share`)
- `flags.tsv` & `contamination.tsv` — *(with `--contamination`)* cross-talk rate fitted from
  negative controls, per-call contamination flags, and per-sample best plate match

## Layout

- `src/`: the `twain` binary (`demux`, `call`, `calibrate-run`, `db-build`, `annotate`)
- `wasm/`: WebAssembly bindings (`twain-wasm`)
- `ts/`: TypeScript streaming SDK (`twain-ts`)
- `web/`: local-first browser PWA (`twain-web`, deployed to `twain.eppi.center`)
- `R/dada_overlaps.R`: DADA2 1.28 reference runner retained for benchmarking
- `panel/`: panel amplicon info, references, and resistance-marker tables (from mad4hatter v1.0)
- `docs/design/`: caller design ([caller.md](docs/design/caller.md)), native preprocessing ([native-demux-pass1v5.md](docs/design/native-demux-pass1v5.md)) and evaluation protocol ([evaluation.md](docs/design/evaluation.md))
- `docs/spec/`: specifications for Biostrings, DADA2 1.28 and v1.0 postprocessing, plus the historical cutadapt 4.4 and `filterAndTrim` semantics twain used to emulate
- `docs/twain-how-it-works.html`: interactive Reveal.js technical walkthrough

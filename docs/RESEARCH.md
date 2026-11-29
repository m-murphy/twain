# mad4hatter rewrite: research index

Everything here supports the next major mad4hatter release: replacing the slow cutadapt and
DADA2 steps, and deciding how alleles (especially minority clones) should be called.
Code lives in this repository (teaparty); it started as branch `rewrite/demux` of mad4hatter.

## 1. Pipeline rewrite (done)

m4h (Rust) replaces cutadapt, DADA2 filtering and postprocessing; DADA2 denoising stays in R.
Test set: 915 s → 53 s with byte-identical outputs. AE_RND3: 270 s.

- Reproduction specs: `spec/cutadapt-4.4-semantics.md`, `spec/dada2-1.28-semantics.md`,
  `spec/biostrings-2.68-pairwiseAlignment.md`, `spec/postprocessing-semantics.md`
- Baseline and regression checks: `run_baseline.sh`, `compare_clusters.py`, `verify_*.sh`

## 2. Minority-clone recovery benchmark

In-silico mixtures of 6 monoclonal AE_RND3 strain pairs (0.5–20% minor, two depths,
3 replicates), comparing the current default, catalog priors, and no priors.

- Runs and scoring: `pairs/` (`run_pairs.sh`, `score_pairs.py`), catalog in `pairs/catalog/`
- Controls and floors: `run_controls_matrix.sh`, `score_controls.py`, `score_floor.py`
- Slides: `slides/minority_clones_deck.html` (source `slides/deck_src.html`, figures
  `slides/figures.py`)

Findings: catalog priors 92–97% recovery above 5% minor vs a 70–78% plateau for the default;
losses concentrate at weak loci; private (non-catalog) alleles stay hard.

## 3. How DADA2 calls alleles

Step-by-step reading of DADA2 1.28's source, explaining the benchmark: the abundance test
(OMEGA_A 1e-120 vs prior 1e-4) decides sensitivity; the error model is second-order;
chimera removal and forward/reverse merging are untested risks.

- Walkthrough: `spec/dada2-algorithm-walkthrough.md`
- Slides: `slides/dada2_walkthrough_deck.html` (source `slides/dada2_deck_src.html`,
  figures `slides/figures_dada2.py`)

## 4. Real lab mixtures (ISGlobal, NextSeq)

3D7+Dd2(k13) and 3D7+HB3 at 99/1 … 1/99, from two ISGlobal runs (BOH22, HFS22), pools
D1,R1,R2, 0.3–1.6M reads per sample. Copied from corehpc (see `isglobal/`), run with the rewrite
(byte-identical to v1.0), default settings. `isglobal/score_isglobal.py`, `isglobal/classify_false.py`.

- Minor SNP alleles: 95–99% recovered at ≥10% minor; 73% at 5%, 71% at 2%, 47% at 1%. The
  variation between replicate series is large (1% minor: 23–25% in BOH22, 78–98% in HFS22).
- Alleles that differ only by an indel (5 loci) are recovered, but less often (≈73% at
  10–50%). DADA2 counts only substitutions as differences, so how these are called is
  unexplained.
- False alleles: 4–32 per mixture, mostly ≥1% share. About half are 1 edit from a true
  allele (median 3.4% share). 89 are exact 3D7×other chimeras, but at a median 0.2%. Some
  recur across mixtures, e.g. a GAT-repeat stutter at Pf3D7_06_v3-0176138 in 25 mixtures and
  in the pure 3D7 samples.
- In-silico mixtures had 1.6–1.8 false alleles each, so they underestimate real noise.

Settings comparison (`isglobal/run_settings.sh`, `isglobal/compare_settings.py`,
`compare_settings.txt`; the default rerun matches the pipeline byte for byte):

| Setting | SNP recovery 1% / 2% / 5% / ≥10% | False alleles per mixture, median (≥1% share) |
|---|---|---|
| Default (1e-120, pseudo) | 47 / 72 / 82 / 97–99% | 10 (6) |
| OMEGA_A 1e-40 | identical | 37 (29) |
| Catalog priors | identical (+1 call at 1%) | 16 (7) |

Scoring (2026-11-29): truth is set per run; Dd2 truth is the k13-edited line (pure Dd2 plus
S118's kelch13 allele); a minor allele counts only where the major is called (major dropouts:
1–7 loci per fraction, reported separately). Loci whose read pairs don't overlap (9 per run,
ASVs joined with Ns) are scored separately: 52% minor recovery, vs 66% for indel-only loci.
At those loci the "allele" depends on the run's read length and trimming (BOH22 and HFS22 call
different 3D7 and HB3 alleles at 5 of them), which is why the two pure HB3 samples disagreed.

- Neither setting recovers a single extra minor allele. Pseudo-pooling already gives these
  alleles the prior test, because the same strains sit at high fractions elsewhere in the run.
  Both settings only add false alleles.
- The losses at 1–5% happen before DADA2 (`isglobal/raw_minor_share.py`, `raw_minor_share.txt`).
  In BOH22 most missed minor alleles have 0 reads in the raw FASTQ (46–58 loci per sample), while
  called ones have a 2.5–3.5% raw share. That looks like template sampling at low parasite density
  ("Lowdil"). In HFS22 99/1 the minor strain is present almost everywhere, and DADA2 calls 95/119
  at a 0.9% raw share (median 13 reads). It misses those with about 5 reads.
- Negative controls: 482 calls in 9 negatives, about half of them 3D7/Dd2/HB3 alleles
  (cross-contamination). All have ≤10 reads, which pseudo-pooling priors let through.
  A minimum-read filter would remove all of them.

## 5. Coded lab-control mixtures (2-, 3- and 7-strain, MAD4HAT D1)

Runs `20230313_Seq_04_ENV_MixtureCTRL` and `20230320_SEQ_051520_SA` (MiSeq, 1,000 and
10,000 parasites/µL), scored at D1 against the paper's strain truth (`bench/truth/`,
`bench/envmix/score_envmix.py`, results in `~/data/mad4hatter_bench/envmix/scores*.txt`).
20 of 82 mixtures fail QC: 18 with < 10,000 D1 reads, two TS5-TC2 with 1 read, and
DS2-DC5-10000, which is labelled 40% V1S but is 100% V1S.

Minor-allele recovery (loci where the major allele is called):

| Mixture, minor fraction | Default (pseudo, 1e-120) | pool=false, 1e-120 | pool=false, 1e-40 | pseudo, 1e-40 |
|---|---|---|---|---|
| 2-strain, ≤1% | 40% | 2% | 9% | 40% |
| 2-strain, 2% | 66% | 9% | 26% | 66% |
| 2-strain, 5% | 81% | 18% | 42% | 81% |
| 2-strain, 10% | 80% | 20% | 42% | 80% |
| 3-strain, 10% | 75% | 21% | 46% | 80% |
| 7-strain, 5% | 77% | 26% | 56% | 85% |
| 7-strain, 10% | 97% | 50% | 85% | 97% |

- Without pseudo-pooling DADA2 calls few minor alleles: at 1e-120, 2–26% below 10%. Nearly
  all of the default's sensitivity comes from priors. On these plates every strain is the major
  strain in some other sample, so the priors are a perfect oracle, as on the ISGlobal runs.
  A field run sits somewhere between the pool=false and default columns.
- Even at 1e-40 without priors, recovery at 2–10% is 26–56%. That is the baseline a new
  caller has to beat on real data.
- With pseudo-pooling, 1e-40 helps only the 3- and 7-strain mixtures (+5–8 points) and about
  doubles novel false alleles. Catalog priors change nothing here (AE_RND3 catalog).
- False alleles per mixture (default): median 2–4 alleles of other strains (contamination,
  up to 55) and 3–10 novel alleles (1.5–4 at ≥ 1% share).

## Open questions and next measurements

1. Merge rejections when a minor allele's SNP is in the forward/reverse overlap.
2. Six-pair matrix at OMEGA_A 1e-40 without a catalog.
3. Three-strain mixtures to test chimera removal on mosaic alleles.
4. Per-locus noise models under the same benchmark.
5. Validation on real lab mixtures and controls.

## Rebuilding slides

```sh
cd slides
.venv/bin/python figures.py          # deck 1 figures
.venv/bin/python figures_dada2.py    # deck 2 figures
.venv/bin/python build_deck.py deck_src.html minority_clones_deck.html
.venv/bin/python build_deck.py dada2_deck_src.html dada2_walkthrough_deck.html
```

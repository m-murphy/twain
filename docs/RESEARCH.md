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

## 6. Where errors come from (inputs to the caller's error model)

Scripts in `bench/errors/`; outputs in `~/data/mad4hatter_bench/errors_*.txt`.

**Molecule vs read errors** (`molecule_vs_read.py`). In the 10 pure 3D7 samples (ISGlobal,
100 to 100,000 parasites/µL), every difference from the strain allele inside the read-pair
overlap is an error. A difference in both reads of a pair is in the molecule; one in a single
read is a sequencing error.

- Read errors: 2.0–2.2×10⁻³ per base in every sample. Comparing the two reads removes them.
- Molecule errors: 0.8–1.3×10⁻³ per base. 11–15% are C→T or G→A, with no difference between
  the low-density BOH22 samples and HFS22. *Correction (2026-11-29 review):* among the errors
  that reach a high share, damage is 56–83% in BOH22's low-density samples and absent in
  HFS22. Pooling over all errors hid that.
- Molecule errors that reach ≥ 1% of the reads at a position (positions with ≥ 500 pairs)
  depend on input density: 37–45 per sample at 100/µL, 3–5 at 1,000/µL, 2–23 at 10,000/µL,
  0 at 100,000/µL. At ≥ 2%: 9–11 at 100/µL, none above.
- 63% of molecule errors at ≥ 0.5% recur: the same change appears at ≥ 0.1% in at least half
  of the other pure samples, across both runs. They are almost all A→G and T→C. The
  sample-specific ones add C→T and G→A (80 of 364).
- Across a run's pure samples, the median dispersion index of error counts is 1.1–1.3.
  *Correction:* this is not "close to Poisson". With 4–6 samples a Poisson's median index is
  about 0.8–0.9, so there is excess spread, and BOH22's tail is heavy (9% of events above 5,
  against 3% in HFS22).
- Single-read errors are not all scattered. Some recur at fixed positions outside the
  overlap: in pure 3D7 at 100,000/µL (HFS22), T→A at `Pf3D7_13_v3-1146788` position 135
  (reverse read only) holds 9.2% and 8.5% of reads in two replicates, and A→T at
  `Pf3D7_05_v3-0395919` position 62 (forward read only) 8.9% and 8.2%. Comparing reads can't
  remove these; they need per-run site rates.
- Not covered: indel errors and stutter (read pairs with an indel were skipped), and the 9–10
  loci per sample whose reads don't overlap.

**Clone shares across loci** (`clone_bands.py`). In each lab mixture, a strain's band is the
10th–90th percentile of its share across loci where its allele is unique and called.

| Run | Minor strain's band at 5–10% minor (p10 and p90 as a ratio to the median) | Novel false alleles ≥ 0.5% inside the minor band, at 1–2% / 5–10% minor |
|---|---|---|
| HFS22 | 0.73–1.34 (5%), 0.87–1.15 (10%) | 2 of 8 / 0 of 5 |
| BOH22 | 0.38–2.13 (5%), 0.44–1.66 (10%) | 51 of 62 / 41 of 81 |
| ENV 2-strain | 0.46–2.06 (5%), 0.42–1.73 (10%) | 34 of 50 / 15 of 65 |
| ENV 3- and 7-strain | 0.40–1.70 (3-strain, 10%), 0.43–1.90 (7-strain, 5%) | / 15 of 49 |

- *Caveat:* bands and false alleles here come from DADA2 calls, so missed minors are absent
  and the bands are truncated. The caller no longer uses clone structure (caller.md R9), so
  this is not being redone.
- In a clean run the clone structure is tight, and false alleles fall outside it.
- In low-template or noisier runs, a strain's share varies about twofold across loci. At
  1–2% minor most false alleles sit inside the band. At 5–10% most fall outside.
- Some false alleles sit at 25–50% share. They are at loci where truth and call differ in
  representation (non-overlapping loci in ISGlobal), not real false alleles; to check.

**Effective input genomes** (`effective_n.py`; qPCR density is always available, so the caller
can take it as an input).

- ENV two-strain mixtures sequenced at 1,000 and 10,000 parasites/µL with the same
  composition: the difference in minor share at each locus between the two densities cancels
  amplification bias. Its variance gives about 20–45 effective template genomes per locus at
  1,000/µL (median 28, assuming tenfold more at 10,000/µL). On its own, 10,000/µL is
  1.3–7× tighter than 1,000/µL. *Correction:* this uses DADA2 calls, where a missed minor
  becomes a zero share. The design review's estimate from raw evidence is about 32 (54 with
  minors ≥ 5% only); to reproduce in M1c.
- Pure 3D7: the largest sample-specific molecule-error share implies about 10–17 genomes at
  100/µL and 44–57 at 1,000/µL. Above that the estimate levels off at 30–70, so error
  shares stop tracking density beyond 1,000/µL.
- Minor recovery (DADA2 default, ENV two-strain, loci where the major is called) against the
  share of loci expected to hold at least one minor template (1 − e^(−N·f)):

  | Minor | 1,000/µL recovered | expected at N = 28 | 10,000/µL recovered | expected at N = 280 |
  |---|---|---|---|---|
  | 1% | 30% | 24% | 49% | 94% |
  | 2% | 50% | 43% | 88% | 100% |
  | 5% | 70% | 75% | 94% | 100% |
  | 10% | 73% | 94% | 89% | 100% |

  At 1,000/µL, recovery at 1–5% is what template sampling allows. No caller can do better.
  At 10,000/µL the templates are there and DADA2 misses them. That is where a better caller
  gains. The density from qPCR tells the caller which regime a sample is in.

**Indel errors and stutter** (`indels.py`; reads with one indel of up to 8 bases and no
other difference, inside the overlap, in the 10 pure 3D7 samples).

- Indel errors are rare and almost all in the molecule: 5–11×10⁻⁵ per base, against
  0–3×10⁻⁶ seen in one read only. They are 10–20× rarer than substitution errors.
- About 90% are in homopolymers. Tandem repeats with longer units add little: one-unit
  deletions of a 3-base repeat stay ≤ 0.02%.
- Homopolymer stutter grows steeply with run length. Median share of one-base deletions:
  0 up to 5 bases, 0.1% at 6, 0.7% at 7, 4–6% at 8–9 (max 9%). One-base insertions are
  lower: 2% at 9.
- The same repeats give similar shares in every sample and both runs. T×8 at
  `Pf3D7_04_v3-0115483` is 8% in BOH22 and 5% in HFS22. T×9 at `Pf3D7_04_v3-1113421` and
  `Pf3D7_03_v3-0221327` is 3–5% for deletions and 1.5–2% for insertions. A per-locus model
  can learn them. Left unmodelled, each would be a false 2–8% minor.
- v1.0 masks homopolymers of ≥ 5 bases. Stutter matters from about 7 bases up.
- Not covered: reads with an indel and a substitution, indels over 8 bases, and loci whose
  reads don't overlap.

What this means for the error model:
1. Compare both reads of a pair. That removes about two thirds of all errors outright.
2. Learn molecule error rates per locus and position, across runs. Most errors at ≥ 0.5%
   are recurring polymerase errors (A→G and T→C) at fixed positions.
3. Model what's left per sample, with a spread that grows as input density falls. High-share
   sample-specific errors appear only at low density, which is also where damage shows up.
4. No sample-level clone prior (caller.md R9): COI is estimated downstream, and it helped only
   as a tie-breaker in the review's ablation.
5. Model stutter per homopolymer, by run length. It is predictable and reaches minor-allele
   shares at 8 bases and up.
6. Take qPCR density as an input. It sets the expected number of input genomes, which
   bounds the smallest real share (about 1/N), the size of one-template errors (about 1/(2N)),
   and whether a missing minor means absent or undetectable.

## 7. Caller milestones

**M0, skeleton** (`teaparty call`, `bench/run_caller.sh`, label `tp-m0`). Pass 1 merges each
read pair into one haplotype. The overlap comes from the most common read pair, which needs
≥ 12 bases, exact below 30. Where the two reads disagree, the higher-quality base wins.
Pass 2 is a placeholder: ≥ 10 read pairs and ≥ 1% of the locus.

- 1–10 s per run, against 2–6 min for DADA2. The major haplotype matches DADA2's at 98.4–99.4%
  of sample–loci in all four runs.
- Even with the placeholder rule, ENV two-strain recovery at 5% and 10% minor is 61% and 62%,
  against 42% for DADA2 `pool=false` 1e-40. The sensitivity is there without a plate prior.
- False alleles are the expected noise, not yet modelled: 17–27 novel alleles per ENV
  mixture, 217 per ISGlobal mixture. In a pure sample they are mostly ±1-base homopolymer
  stutter (up to 11% at `Pf3D7_01_v3-0162888`), then single substitutions. The ENV scorer
  collapses masked repeats, so it hides most stutter; the ISGlobal scorer compares exact
  sequences.
- Other-strain contamination drops to zero in most ENV mixtures (≥ 10 reads and ≥ 1%).
- CoreHPC: `bench/chpc/benchmark_run.sh` runs one sequencing run end to end (demux, DADA2 in
  the mad4hatter v1.0.0 image, `teaparty call`, annotate), reading FASTQs from the lab share.
  SEQ_051520_SA (80 samples) took 4 min on 16 cores: demux 49 s, DADA2 3 min, call 7 s. DADA2's
  peak memory was 28 GB at 16 cores and 11 GB at 6. `teaparty call` output is identical to
  the Mac's; DADA2's differs in 3 of 17,158 calls (platform, not core count).
- `annotate` runs with `--no-collapse` for caller runs. v1.0's collapse of N-joined reads can
  produce a sequence that isn't one of its inputs and stop.

**M1 prototype, pass 2 v1** (`bench/caller_proto/pass2.py`, Python, on M0's evidence tables;
label `tp-m1p`):

- Per-run error model: each one-edit change from a sample's major gets a rate equal to the 75th
  percentile of its share across samples. Edits reaching 30% anywhere are variants and are left
  out. Rates are floored at a class rate (substitution type, or homopolymer length), computed over
  every place the class can occur. Haplotypes more than one edit away are aligned (banded).
- Test: haplotypes in order of reads. A candidate is called when its reads are improbable
  (negative binomial, φ = 0.25, p < 10⁻⁶) as errors from every more abundant haplotype,
  called or not, and it is ≥ 0.5% of the locus.
- Sensitivity without a plate prior matches DADA2 with pseudo-pooling. ENV two-strain, 5%
  minor: 72%, against 42% for DADA2 `pool=false` 1e-40 and 81% for DADA2 default. ENV
  seven-strain, 5% minor: 85%, against 77% for DADA2 default. ISGlobal SNP minors at 2/5/10%:
  67/76/93%, against 72/82/97% for DADA2 default.
- False alleles are 10–20× too many: a median of 43–97 novel alleles per ENV mixture. They are
  single substitutions, homopolymer deletions and two-edit variants, at a median of 4–13 reads
  and 2–4% share. They sit at low-depth loci, where one-template errors grow large. That is
  the sample-level effect the per-position rates can't see.
- A per-sample empirical floor doesn't fix it. A high quantile of the sample's one- and
  two-edit variant shares, by depth, cuts false alleles to DADA2's level at the 99th
  percentile (1–5 per mixture), but halves minor recovery. The minor strain's own alleles fall
  in the null, so the floor rises to the minor's share.
- ~~So the next step is the sample-level clone structure.~~ Superseded: a review found that
  most false alleles came from bugs in the prototype's fit and from unmodelled mechanisms
  (jackpots, damage, single-read sites), and that a clone prior helps only as a tie-breaker.
  The user then ruled out clone structure in the caller (R9).

**Scorer fixes** (2026-11-29). ISGlobal: DADA2 joins non-overlapping reads with one N,
teaparty with ten, and the scorer counted each joined locus as a miss plus a false allele.
ENV: masks are [start, end) and the test dropped the base after each mask (33 fake dropouts
for DADA2 default); one locus has strain-specific masks, now unioned; false alleles are now
counted at dropout loci too. Numbers above this line predate the fixes.

**M1a, pass 1** (label `tp-m0b`). Indels up to 40 bases (was 8, which dropped 7–10% of pairs
at the two 9-base ISGlobal loci); read disagreements resolved against agreeing pairs. At the
M0 placeholder thresholds, ISGlobal indel-locus recovery went from 48/127 to 98/129 (DADA2
default 82/124).

**Prototype with a fixed fit** (label `tp-m1q`, against `tp-m1p0`: the old fit on the same
evidence). The fit now uses every allele present in a sample as a parent, not only a ≥ 50%
major, and drops the 30% variant rule that removed long-homopolymer stutter.

| | DADA2 default | DADA2 `pool=false` 1e-40 | old fit | new fit |
|---|---|---|---|---|
| ENV 2-strain recovery at 2 / 5 / 10% | 66 / 81 / 81% | 26 / 42 / 42% | 50 / 73 / 75% | 53 / 76 / 78% |
| ENV novel false alleles per 2-strain mixture, 1,000 / 10,000/µL | 4 / 5 | 6 / 9 | 89 / 42 | 53 / 9 |
| ISGlobal SNP recovery at 2 / 5 / 10% | 72 / 82 / 97% | | 67 / 76 / 93% | 70 / 82 / 99% |
| ISGlobal false alleles per mixture | 10 | | 101 | 88 |

What's left is what the three-stage model in caller.md targets: jackpots at 1,000/µL and,
on NextSeq, recurring single-read errors.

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

**M1b, level 1** (`teaparty call --level1-dir`). Pass-1 evidence as Parquet: 8–73 MB per run,
60–150× smaller than the gzipped FASTQs. Placeholder scores unchanged.

**M1c, first fit of the jackpot model** (`bench/model/errors_from_level1.py`,
`fit_jackpots.py`; pure 3D7, ISGlobal). Errors one substitution from the major, split by
whether both reads saw them (molecule) or one (read):

- Molecule errors at ≥ 1% share, after removing sites that recur in ≥ 3 other samples, exist
  only at 100 parasites/µL. There the model fits with *N* ≈ 10–20 genomes per locus
  (0.1–0.2 per parasite/µL), amplification noise α ≈ 7–9, A→G/T→C ≈ 3×10⁻⁵ per site per
  cycle, other substitutions ≈ 1×10⁻⁶. At ≥ 1,000/µL there are none, so pure samples only
  bound *N* below (≳ 40 at 1,000/µL). Without removing recurrent sites the fit gave *N* ≈ 35
  at 1,000/µL: hotspots posing as jackpots. PCR efficiency is not identifiable from these
  data (fits at η = 0.7, 0.9, 1.0 are equally good); it is fixed from the protocol.
- So the earlier estimates of 28–55 genomes at 1,000/µL are lower bounds at best, and the
  jackpot share at 1,000/µL is likely below 1%.

**What ENV's false alleles actually are** (`bench/model/false_alleles_by_origin.py`,
prototype `tp-m1q`). Of 2,702 novel false alleles, single-SNP ones have a median share of
3.6–4.0% at both densities, too high for template jackpots at *N* ≥ 40. 46–62% recur at
≥ 0.1% in ≥ 3 other samples. Of the single-SNP ones, **75% are at bases only one read
covered**, and 70–85% are at loci with < 1,000 read pairs. They are MiSeq sequencing errors
outside the overlap, mostly at low-depth loci, not jackpots. The run calibration of
single-read error sites (caller.md, stage 3) is therefore the main lever, ahead of *N*.

**Pass 2 in Rust** (`teaparty call --model`, `src/pass2.rs`; label `tp-m1rs`). Port of the
level-1 prototype: rates split by whether one read or both saw the base, empirical-Bayes
per-edit rates with leave-one-out, parents from 50 pairs. Identical calls to the Python
reference; 11–216 s per run including pass 1 and annotate (Python: 3–30+ min).

| | DADA2 default | DADA2 `pool=false` | prototype v1 (`tp-m1q`) | Rust pass 2 |
|---|---|---|---|---|
| ENV 2-strain recovery 2 / 5 / 10% | 66 / 81 / 81% | 26 / 42 / 42% | 53 / 76 / 78% | 60 / 80 / 81% |
| ENV false per mixture, 1,000 / 10,000/µL | 4 / 5 | 6 / 9 | 53 / 9 | 87 / 10 |
| ISGlobal false per mixture, HFS22 / BOH22 | 3 / 11 | | 17 / 104 | 10 / 136 |

Splitting single-read from both-read rates helps where read errors dominate (HFS22) and lifts
sensitivity, but run-mean rates are too low where errors are sample-specific: BOH22 (damage,
low template) and ENV at 1,000/µL. A per-sample error scale (median over loci of observed over
expected) changed nothing (87 → 83) and was dropped.

**Jackpots follow locus depth, not just density** (`bench/model/jackpot_by_depth.py`, ENV).
Non-recurrent molecule errors at ≥ 1% of the parent, per locus: 0.27 at loci with 300–1,000
pairs, 0.07 at 1,000–3,000 and 0 at ≥ 3,000 (1,000/µL); 0.18, 0.005 and 0 at 10,000/µL. Most
ENV sample-loci have under 300 pairs. Within a sample, weakly amplified loci behave as if they
captured fewer genomes, which answers caller.md open question 1 in favour of per-locus
capture: *N* has to be per sample and locus, scaled by the locus's depth relative to the
sample's, not one number per sample.

**Jackpots in pass 2** (`call --model --jackpot`, `046c44b`). ENV two-strain, by density
(`bench/envmix/by_density.py`), recovery at 2 / 5 / 10% and median novel false alleles per
mixture. *N* = κ × density, scaled by locus depth:

| | 1,000/µL recovery | false | 10,000/µL recovery | false |
|---|---|---|---|---|
| DADA2 default (pseudo-pooling) | 50 / 71 / 73% | 4 | 89 / 94 / 89% | 5 |
| DADA2 `pool=false` 1e-40 | 13 / 22 / 29% | 6 | 45 / 68 / 57% | 9 |
| no jackpots | 45 / 67 / 74% | 87 | 81 / 97 / 89% | 10 |
| κ 0.15 | 43 / 65 / 70% | 62 | 81 / 96 / 89% | 10 |
| κ 0.03 | 30 / 50 / 64% | 24 | 79 / 96 / 88% | 9 |
| κ 0.01 | 23 / 38 / 49% | 13 | 68 / 92 / 85% | 4 |
| *N* from reads | 35 / 50 / 57% | 22 | 66 / 90 / 77% | 3 |

- At 10,000/µL, κ 0.01 beats DADA2 `pool=false` on both axes (more recovery at every fraction,
  4 false alleles against 9) and is close to DADA2 with pseudo-pooling except at 2%.
- At 1,000/µL lowering κ trades recovery for false alleles along a steep curve; every setting
  recovers more than `pool=false`, at 2–4× its false alleles. This is the regime where a
  one-genome minor and a one-template error overlap (caller.md), so the database prior (M3)
  is what should separate them.
- ISGlobal's culture samples fit κ ≈ 0.15 (100/µL pure samples); ENV's DBS samples behave like
  κ ≈ 0.01–0.03. κ is per protocol, as the design assumed, and has to be fitted per lab from
  control series. *N* estimated from reads is too noisy, and real minors pull it down.

**Damage, and what is left** (`a780a96`). Per-sample damage as a cycle-0 jackpot: BOH22 92 → 72
false alleles per mixture, ENV 10,000/µL 9 → 4 (κ 0.03; DADA2 default 5, `pool=false` 9);
ENV 1,000/µL unchanged at 24; recovery −1 to −3 points. Full runs now take 8–43 s with the
fit parallel per sample (calls identical at any thread count).

Remaining ENV false alleles at 1,000/µL (κ 0.03 + damage):
- Single SNPs (412): mostly A→G/T→C, 2/3 at single-read bases, ~4% share (about 10 pairs),
  62% recurring at the same site in a median of 4 other samples. At κ 0.03 a first-cycle
  template error reaches ~0.6%, so 4% is not a jackpot of these templates; letting single-read
  site rates jackpot in full changed nothing (24 → 26). Either the genomes at these loci are far
  fewer than κ × density, or this is another mechanism (carry-over between samples). Open.
- 2+ edit alleles (309): 3–12 pairs at 0.5–1.6%, almost never recurring; only 5 are chimeras of
  the sample's top haplotypes. Several are two A→G/T→C changes or edits at read starts.

**Neon review 2 and the ablation** (2026-11-29). The same libraries sequenced in both ENV runs
carry the same minor calls at the same shares (29–84 shared per library), so the remaining
artifacts are in the amplified DNA: template jackpots, not sequencing errors or carry-over.
Neon also measured *N* flat across relative locus depth (deep loci amplify faster, they don't
hold more genomes), found two-error lineages unmodelled, and estimated α ≈ 1–2 and
κ ≈ 0.035–0.045 for ENV from minor dropouts in the density pairs. Ablation, ENV two-strain,
recovery 2 / 5 / 10% and median false per mixture:

| | 1,000/µL | false | 10,000/µL | false |
|---|---|---|---|---|
| DADA2 `pool=false` | 13 / 22 / 29% | 6 | 45 / 68 / 57% | 9 |
| κ 0.03 + damage (before) | 28 / 48 / 61% | 24 | 76 / 94 / 87% | 5 |
| + flat *N* across loci | 28 / 48 / 62% | 21 | 74 / 94 / 88% | 5 |
| + two-error lineages (now default) | 27 / 48 / 62% | 13 | 74 / 94 / 88% | 5 |
| + per-sample *N* around qPCR (σ 0.7) | 32 / 53 / 59% | 20 | 67 / 90 / 82% | 3 |
| + α 2 | 31 / 45 / 57% | 20 | 60 / 85 / 77% | 2 |
| + κ 0.04 | 31 / 46 / 58% | 20 | 60 / 85 / 77% | 2 |

Flat *N* and two-error lineages are now the defaults. Per-sample *N*, α 2 and κ 0.04 cost
recovery without a consistent gain and stay off. ISGlobal (no densities for the mixtures, so
*N* from reads, now from A→G/T→C only): 1% recovery 30 → 36%, 10% 96 → 99%, but BOH22 false
alleles 72 → 89 per mixture (damage now under-explained there).

Disk note: the caller runs had written ~1.2 GB of evidence TSVs per label and filled the Mac's
disk; they were deleted (except `tp-m0`, `tp-m0b`) and `run_caller.sh` now writes them only with
`EVIDENCE=1`.

**Allele database, first version** (`teaparty db-build`, `call --db`; `src/db.rs`). Built from
level 1, not from calls: odds rise only with major-allele evidence (≥ 20% share, ≥ 50 pairs;
log10 odds = log10(1 + major samples), capped at 2), and fall for haplotypes never major but
seen at low share in ≥ 3 samples (−1 to −2). The snapshot used for scoring comes from
AAD1017ZANZ's 579 field samples only (`ZANZ22*`, `SOUTHAFRICA22*`; its PARAV3 lab controls left
out), so no lab mixture sees itself: 2,376 alleles with positive odds, 200,623 artifacts.
Built in 23 s. A call is made when the null tail is below 10^−(6 − log10 odds).

| ENV two-strain | 1,000/µL recovery 2 / 5 / 10% | false | 10,000/µL | false |
|---|---|---|---|---|
| DADA2 default (pseudo-pooling) | 50 / 71 / 73% | 4 | 89 / 94 / 89% | 5 |
| DADA2 `pool=false` | 13 / 22 / 29% | 6 | 45 / 68 / 57% | 9 |
| teaparty, neutral prior | 27 / 48 / 62% | 13 | 74 / 94 / 88% | 5 |
| teaparty + field database | 39 / 62 / 70% | 13 | 76 / 96 / 88% | 3 |

ISGlobal with the database: SNP recovery 1% 36 → 41%, 2% 62 → 68%; BOH22 false 89 → 68 per
mixture, HFS22 6.

The database lifts sensitivity at low input (what it was designed for) but barely touches the
remaining false alleles: penalties down to 10⁻⁴ and counting single-pair sightings changed
nothing at 1,000/µL. Of the remaining false alleles there, 230 of 253 multi-edit ones never
occur in the field run (sample-specific two-error lineages), and the single SNPs that do recur
have null tails far below 10⁻¹⁰: at κ × density = 30 genomes a 4% template error is essentially
impossible, so they come from samples whose real *N* is much smaller (Neon measured 4–12 in the
worst ENV libraries).

**The remaining 1,000/µL false SNPs are sporadic jackpots at hotspot sites**
(`bench/model/stock_variants.py`). Not stock variants: of 357 distinct false single SNPs with a
parent in ≥ 5 samples, 316 sit below 0.2% of their parent in most samples and reach 1% almost
nowhere else; one is stable. Not concentrated in a few libraries (1–35 per mixture) and not
tracking the read-based *N* estimate. They are early-cycle errors at polymerase hotspot sites
that blow up in individual samples, which means those samples have far fewer genomes than
κ × density. The read-based *N* estimate can't see this because it drops recurring sites,
which is exactly where these jackpots happen. Next: estimate per-sample *N* from all sites with
site-specific rates (expected jackpot counts are linear in the per-site rate, so a parent's
sum of site rates is enough), and anchor it to qPCR.

**Per-sample *N* with site-specific rates** (`--sigma-n 0.7 --n-site-rates`, with the field
database). Keeps hotspot sites in the *N* estimate with their own rates. BOH22 false alleles
67.5 → 11 per mixture (DADA2 default: 11), ENV 1,000/µL 13 → 9, 10,000/µL 4 → 2; but recovery
falls: ISGlobal 5% minor 82 → 70%, ENV 10,000/µL 2/5% 76/96 → 59/86%. Another point on a
trade-off curve, so the next comparison sweeps the threshold per model and compares recovery
at matched false-allele rates.

**Threshold sweep: models compared at matched false-allele rates** (`bench/sweep_table.py`).
Recovery at 2/5/10% (ENV two-strain) and 1/2/5% (ISGlobal SNP), median false per mixture.
jk = jackpots (flat *N*, two-error lineages); db = + field database; sr = db + per-sample *N*
with site rates around the qPCR prior (σ 0.7).

| model | −log10p | ENV 1K | false | ENV 10K | false | ISG SNP | HFS22 | BOH22 |
|---|---|---|---|---|---|---|---|---|
| DADA2 pseudo | | 50/71/73 | 4 | 89/94/89 | 5 | 47/72/82 | 3 | 11 |
| DADA2 pool=false 1e-40 | | 13/22/29 | 6 | 45/68/57 | 9 | | | |
| jk | 4 | 41/64/71 | 47 | 76/96/89 | 11 | 41/68/83 | 11 | 159 |
| jk | 6 | 27/48/62 | 13 | 74/94/88 | 5 | 36/62/81 | 6 | 89 |
| jk | 8 | 18/36/49 | 3 | 71/92/85 | 2 | 32/53/78 | 4 | 56.5 |
| jk | 11 | 13/23/38 | 2 | 64/88/82 | 1 | 27/42/72 | 3 | 29 |
| db | 4 | 45/68/73 | 40 | 80/97/90 | 7 | 45/72/83 | 11 | 118.5 |
| db | 6 | 39/62/70 | 13 | 76/96/88 | 4 | 41/68/82 | 6 | 67.5 |
| db | 8 | 25/46/61 | 3 | 74/94/88 | 2 | 35/61/80 | 4 | 45 |
| db | 11 | 15/30/44 | 2 | 69/90/84 | 1 | 31/47/75 | 3 | 22 |
| sr | 4 | 45/66/72 | 23 | 81/95/89 | 2 | 44/71/81 | 9 | 22.5 |
| sr | 6 | 36/52/62 | 9 | 59/86/86 | 2 | 31/60/70 | 6 | 11 |
| sr | 8 | 22/30/39 | 2 | 39/61/69 | 1 | 20/45/49 | 4 | 6.5 |
| sr | 11 | 13/20/27 | 2 | 24/36/51 | 1 | 11/26/30 | 2 | 2 |

- The database dominates jackpots alone at every threshold.
- sr at 10⁻⁴ is the best training-run point at 10,000/µL and on ISGlobal: 81/95/89% with 2
  false alleles (DADA2 with plate pseudo-pooling: 89/94/89% with 5), ISGlobal 44/71/81% with
  BOH22 at 22.5 false.
- At 1,000/µL, at or below DADA2 `pool=false`'s false-allele level, recovery is about double
  (db at 10⁻⁸: 25/46/61% with 3 false, against 13/22/29% with 6). DADA2 with pseudo-pooling
  stays ahead there.
- These are training runs (evaluation rule 1); the held-out NICD run decides.

**Hold-out run NICD 230131_VH00728, first pass** (`bench/nicd/score_nicd.py`; pass 2 read from
level 1 with `call --from-level1`; field database from AAD1017ZANZ; the sr configuration at
10⁻⁴ chosen on training runs, κ 0.03). W2 at 2% in D10 (DS4-DC2), recovery by density:

| | 10/µL | 100/µL | 1,000/µL | 10,000/µL |
|---|---|---|---|---|
| DADA2 default | 18% | 86% | 99% | 97% |
| teaparty sr 10⁻⁴ | 16% | 78% | 93% | 96% |

(Correction: an earlier version of this table gave DADA2 12/40/78/93%; those were the
teaparty db 10⁻⁸ numbers, misread from a truncated score output.)

But teaparty made ~73 novel calls per pure 3D7 control (ours at ~1% share). 91% were length changes: read pairs joined with the 10-N spacer at loci whose reads
normally overlap. On this NextSeq 2000 run some reads are trimmed short (poly-G trimming), and
pass 1 decided overlap per pair. Fixed in pass 1 (level 1 version 2): overlap is decided per
locus by the majority of pairs, and short pairs at overlapping loci are dropped. The training
runs are unchanged by the fix (identical scores). NICD has to be regenerated on CoreHPC before
it can be rescored.

**NICD hold-out with the fixed pass 1** (level 1 v2, field database rebuilt from AAD1017ZANZ v2;
settings chosen on training runs, never tuned on NICD):

| | W2 2% recovery 10 / 100 / 1K / 10K per µL | novel per mixture | novel per pure 3D7 sample, 10 / 100 / 1K / 10K per µL | water negatives (calls) |
|---|---|---|---|---|
| DADA2 default | 18 / 86 / 99 / 97% | 10.5 / 73 / 64 / 43 | 31 / 59 / 35 / 60 | 373 / 263 / 116 |
| teaparty sr 10⁻⁴ | 16 / 78 / 93 / 96% | 21 / 3.5 / 0.5 / 2 | 17.5 / 6.5 / 1 / 0 | 252 / 153 / 27 |
| teaparty db 10⁻⁸ | 12 / 40 / 78 / 93% | 2 / 1 / 0 / 0.5 | 2 / 0 / 0 / 0 | 251 / 152 / 27 |

- On a run never used for tuning, teaparty gets within 1–8 points of DADA2's 2% recovery at
  100–10,000/µL, with 20–100× fewer false alleles (DADA2's pseudo-pooling also has every
  other DS4-DC2 sample on the plate as an oracle for W2's alleles).
- Low-input samples (1–10/µL) still carry 17–30 novel calls per pure 3D7 sample at 10⁻⁴; the
  stricter 10⁻⁸ setting removes them at a recovery cost.
- κ 0.15 instead of 0.03 changes almost nothing here: with site-rate *N* the reads set *N*.
- Water negatives carry 27–252 calls for every caller: contamination, for the M5 step.

**Calibrated posterior vs the fixed threshold** (`bench/model/calibrate.py`; every candidate's
evidence is now written to `candidates.tsv`). Leave-one-run-out logistic regression on −log10
tail, database odds, share, edits, *N* and depth, compared at the same number of novel calls
as the current rule (tail < 10^−(4 − odds)): real calls kept ENV_MixtureCTRL 3,408 → 3,514,
SEQ 1,086 → 1,107, NICD 456 → 485, HFS22 1,357 → 1,351, BOH22 2,794 → 2,783. The null tail
already carries most of the information. The posterior weights the database odds about 3.5×
more than the current 1:1 rule; weighting odds ×4 in the simple rule gives NICD 456 → 522
(+14%) and ENV +67, for −9 to −10 on ISGlobal. Added as `--db-weight` (default 1) until more
held-out data decides it. A penalty for 3+ edits changes nothing.

**κ from minor dropouts** (`bench/model/kappa_dropout.py`, Neon's method). ENV two-strain pairs at
1,000 and 10,000/µL: at informative loci where the major allele is present at 1,000/µL and the
minor allele at 10,000/µL, the minor dropout rate at 1,000/µL gives N by exp(−N f). Over 20
mixtures, N at 1,000/µL has median 26 (IQR 9–54; individual libraries from 4 to 78), so
κ ≈ 0.026 for ENV DBS, close to the 0.03 default. The spread between libraries is why per-sample
*N* (around the qPCR prior) matters more than the exact κ.

**Contamination step (M5, first version)** (`call --contamination`, `src/contam.rs`,
`bench/eval_flags.py`). Water/blank negatives mostly hold 1–500 read pairs (10⁻⁸–10⁻⁵ of the
run), 40–80% of them alleles that are majors elsewhere: cross-talk. A few are contaminated wells
(NICD water rep 2: 15 M pairs, 5.5% of the run). ENV's other-strain calls in QC-kept samples
(116) are well-level, at a median 14% share; 270 more sit in QC-failed (mislabelled or low-read)
samples.

`cross_talk` flags a call when its haplotype is a major elsewhere in the run and its pairs are
plausible as leakage (Poisson, rate × the haplotype's pairs in the rest of the run). Rate from
the negatives: median → 28–42% of negative calls flagged; 75th percentile with negatives above
10⁻⁴ of the run left out (default) → 53–57% on ENV and HFS22, ≤ 2% of real minor calls flagged
on every run; maximum → up to 75%, but one 23,000-pair well made SEQ flag 39% of real minors.
Well-level contamination (≥ 10% share) is real DNA in the well and isn't flagged.
`matches_plate_sample` (another sample's majors reproduced as minors at ≥ 50% of informative
loci) flags 59–77% of real minors on the lab-control ISGlobal plates, where mixtures reuse the
same strains, so it is opt-in (`--plate-match`) for field plates; the best match is always
reported in `contamination.tsv`.

**Hold-out 2: AAD1017ZANZ** (`bench/aad/score_aad.py`; 653 samples: field samples, 63 coded
lab mixtures at 10/100/1,000/µL, water negatives; never used for tuning). teaparty with the
defaults, pass 2 from level 1, database from a different field run (AE_RND3, 178 field samples,
controls excluded: 1,363 alleles, 41,213 artifacts), contamination step. DADA2 default
(pseudo-pooling over this plate) for comparison. Recovery by expected fraction ≤1 / 2 / 5 / 10%,
and novel / other-strain alleles per mixture:

| | 10/µL | | 100/µL | | 1,000/µL | |
|---|---|---|---|---|---|---|
| DADA2 default | 1/2/24/38% | 6 / 3 | 15/22/43/63% | 14 / 4 | 68/76/94/97% | 10 / 5 |
| teaparty | 1/0/19/34% | 3 / 0 | 13/22/44/63% | 17 / 1 | 63/76/93/98% | 5 / 0 |

- On a field plate the two callers recover the same minors at 100–1,000/µL (DADA2 a few
  points ahead at ≤1% and at 10/µL). teaparty makes half the novel alleles at 1,000/µL and
  10/µL (17 vs 14 at 100/µL), and almost no other-strain alleles (0–1 vs 3–5 per mixture).
- Negatives: 459 calls (DADA2 844), almost all in two contaminated wells (29,080 and 1,945
  pairs); the cross-talk rate from the other negatives is 1.9×10⁻⁷, so only 3 are flagged.
- Field samples: 236 calls per sample (DADA2 228). With `--plate-match`, 128 of 559 field
  samples reproduce another sample's majors at ≥ 50% of informative loci (3,929 calls flagged).
  Some are exact (two samples identical at all 20 informative loci); one sample is matched by
  several others. In low-transmission Zanzibar related or identical infections are expected,
  so these are candidates for review (contamination or shared clones), not verdicts.
- Runtime: 134 s for 653 samples from level 1 on the Mac, 12 GB peak.

**Non-overlapping loci from fixed segments (M4, R5; level 1 version 3).** At the 9 loci whose
reads never overlap (inserts 232–249 bases), the joined allele is now the forward read's first 100
bases, 10 Ns and the reverse read's last 100 bases (pairs with a shorter read dropped). 3D7's
alleles at joined loci are identical in BOH22 and HFS22 at 6/6 loci (DADA2: 1/6; teaparty before:
1/5), and at all 232 loci overall. Cost: joined-locus minor recovery 75% → 65% (informative loci
135 → 123), because strain differences in the 33–49 unread middle bases can't be seen and pairs
with a read under 100 bases are dropped. SNP, indel and ENV scores are unchanged. The ISGlobal
scorer now takes joined-locus strain alleles from each label's own pure samples
(`compare_settings.py`), since the joined form depends on the caller.

**Output contract.** `call --model` now writes `calls.tsv` (every call: reads, share, log10 null
tail or `major`, log10 prior odds, `needs_prior`, flags) and `samples.tsv` (pairs, loci called,
*N*, damage rate, and the detection share 1/*N* below which a locus can't see an allele).
`dada2.clusters.txt` is unchanged for annotate and v1.0 consumers. On HFS22: 6,348 calls, 98
needing the database prior, 34 flagged.

Open issue seen in `samples.tsv`: pure 3D7 at 100,000/µL gets *N* ≈ 43–68 although the qPCR
prior is 15,000 (κ 0.15). The sample's own error tail overrides the prior by > 7σ, consistent
with Neon's observation that *N* from reads saturates at ~50–70 (residual hotspots or read
errors the both-read filter doesn't remove look like jackpots).

Tested bounding *N* to the qPCR prior ± 3σ (`--n-bound 3`) on the four training runs: it hurts
clearly. Recovery barely moves (+1 allele at 2% and +1 at 10% in 2-strain ENV; +1 at 10% in
3-strain ENV; 0 on ISGlobal), while false alleles surge in bottlenecked 10,000/µL libraries and
pure controls: ENV 2-strain 10K max novel false 64 → 109 (1-SNP false 223 → 322), 3-strain 10K
median 22 → 36.5 and max 76 → 127 (1-SNP false 103 → 177), and HFS22 pure 3D7 controls +29
false calls (including +11 in `N3D710kc_S248` and +7 in `N3D7100Kc_S199`). The read-based *N*
overriding the qPCR prior is protective: it catches genuine library bottlenecks (such as
`DS4-DC5-10000` at *N* ≈ 4–6 and `N3D7100Kc_S199` at *N* ≈ 6) and reflects the real ~0.6–1.5%
residual error ceiling even in 100,000/µL controls. Dropped `--n-bound`; the gap between qPCR
prior and read-based *N* stays a QC signal rather than a hard clamp, and `samples.tsv` now
reports both `prior_genomes` (κ × density, or `NA`) and fitted `genomes`.

**Artifact flags and detectability (M2)** (`src/pass2.rs`, `src/call.rs`, `bench/eval_m2.py`).
Every called minor in `calls.tsv` now carries mechanism flags without removing calls (R2):
`chimera` (exact prefix of one more-abundant called allele + suffix of another), `stutter` (1
homopolymer ≥ 5 bp or tandem-repeat-unit ≤ 6 bp indel, share < 25%), `damage` (1 C→T/G→A with
fitted δ raising the null tail by ≥ 0.5 log₁₀ in the marginal tail range > −(log10p + 4)),
`single_read_site` (1–2 edits all outside the read overlap with at least one calibrated
single-read rate > 2× class rate, tail > −(log10p + 4)), and `low_confidence` (tail within 2
log₁₀ units of threshold and *N* × share < 2 or `needs_prior`), alongside contamination flags.

Training runs (fraction of novel false alleles flagged vs real minors flagged):

| run | novel false flagged | real minors flagged | standout mechanism flags (novel vs real) |
|---|---|---|---|
| ENV_MixtureCTRL | 73% (486/669) | 36% (1,150/3,224) | `low_confidence` 64 vs 32%, `single_read_site` 15 vs 4%, `chimera` 6 vs 3%, `stutter` 5 vs 1% |
| SEQ_051520_SA | 68% (245/358) | 31% (280/905) | `low_confidence` 65 vs 29%, `single_read_site` 15 vs 0%, `chimera` 6 vs 2% |
| BOH22 | 63% (334/526) | 21% (570/2,762) | `low_confidence` 59 vs 20%, `single_read_site` 10 vs 0%, `damage` 6 vs 2%, `chimera` 5 vs 0%, `stutter` 4 vs 0% |
| HFS22 | 39% (31/79) | 17% (225/1,342) | `chimera` 19 vs 0%, `single_read_site` 11 vs 0%, `stutter` 6 vs 1% (33/48 unflagged novel are at joined loci) |

Detectability on ENV+SEQ 2-strain mixtures at 1,000/µL: `N_prior = 0.03 × 1000 = 30` marks 100%
of 1% and 2% misses as undetectable (*N·f* < 1), and expected Poisson template dropouts
`Σ exp(−N_prior · f)` match observed misses to within 1 allele (240.0 vs 241 misses at 1%;
176.2 vs 177 misses at 2%). At 10,000/µL, detectable recovery (*N·f* ≥ 1) is 95% at 5% and 89%
at 10%.

**Separate run calibration and batch invariance (R7)** (`teaparty calibrate-run`,
`call --calibration`, `--sample`, `bench/check_batch_invariance.sh`). `calibrate-run` writes a
content-hashed TSV of class rates, run alleles with parent totals, and per-edit error pairs and
sample recurrence counts (no sample IDs; 5.9 MB for HFS22, 11 MB for ENV_MixtureCTRL, 26 MB for
NICD). Calling with `--calibration` performs exact leave-one-out from each sample's own level-1
evidence. Verified bit-for-bit identical `calls.tsv` and `samples.tsv` on both HFS22 and
ENV_MixtureCTRL: full run with `--calibration` matches direct `call --model`, and 5 samples
called individually (`--sample`) match their rows in the full run with zero differences.

**Hold-outs verified on level 1 v3 + calibrated pipeline + M2 + M5** (never tuned on):
- **NICD_230131_VH00728** (`db_zanz_p3.tsv`, calibration `984a31e239fb74ca`): all 3D7 dilution
  and DS4-DC2 W2 2% scores unchanged from level 1 v2 (16/78/93/96% recovery; 21/3.5/0.5/2 novel
  per mixture; 17.5/6.5/1/0 per pure 3D7; negatives 252/153/26). M2 flags 71% of mixture novel
  false alleles (55/78) and 68% of pure 3D7 false alleles (159/233) vs 32% of real minors
  (`single_read_site` 10 vs 2%, `stutter` 8 vs 2%).
- **AAD1017ZANZ** (`db_ae_p3.tsv`, 653 samples, calibration `26fc03a9b54889cf`): all coded
  mixture scores unchanged from level 1 v2 (10/µL 1/0/19/34% with 3/0 novel/other; 100/µL
  13/22/44/63% with 17/1; 1,000/µL 63/76/93/98% with 5/0; field median 234 calls/sample,
  negatives 458). M2 flags 79% of coded-mixture novel false alleles (478/605) vs 17% of real
  minors (663/3,823; `single_read_site` 11 vs 0%, `low_confidence` 75 vs 12%).

**Discrete read-sampling $N$ estimator + `--log10p 5.0` default** (`src/pass2.rs`, `src/main.rs`).
Inspecting $\hat{N}$ across 125 known-density controls revealed three bugs in `estimate_genomes`:
(1) 1–3 read discrete-sampling hits at low-depth (`50–125` pair) loci entered the 1–20% tail while
`expected_tail` modelled only continuous molecule share, compressing $\hat{N}$ by 5–10× on
1K–100K/µL controls; (2) empty/uninformative tails (`O = [0, 0]`) drifted to the `20,000` grid
ceiling on water blanks and low-depth samples; and (3) positive-odds `--db` alleles were not
excluded from the error tail. Fixed all three (`TAIL_MIN_READS = 4`, exact per-parent NB bin
thresholds via `nb_upper`, empty-tail guard + weak $\mathcal{N}(\log 30, 2.5^2)$ regulariser when
no qPCR prior is given, and positive-odds DB exclusion). Removing the downward $\hat{N}$ bias
revealed that `--log10p 5.0` is the better default on the four training runs:
- **ENV+SEQ 2-strain:** 10K/µL `81/96/90%` with `2.0` novel false (was `81/95/89%` / `2.0`); 1K/µL
  `53/72/71%` with `16.0` novel false (was `54/73/72%` / `24.0`, −33% false).
- **ISGlobal (HFS22+BOH22):** SNP `44/68/81/99%`, indels `78%`, joined `67%` (was `65%`), false
  median `16.0` max `46` (was `19.0` / `47`); HFS22 pure 3D7 total `107` (was `106`).
- **Hold-outs re-verified once:**
  - **NICD:** pure 3D7 novel `6.5 / 4 / 22 / 12 / 7 / 1 / 0` (down from `7 / 4.5 / 29.5 / 17.5 / 6.5 / 1 / 0`);
    `DS4-DC2` 2% minor `16/74/95/97%` recovery with `14.5 / 3 / 1 / 3` novel false (was `16/78/93/96%`
    with `21 / 3.5 / 0.5 / 2`).
  - **AAD1017ZANZ:** `10/µL` `1/0/19/34%` (`2/0` novel/other, was `3/0`); `100/µL` `13/22/44/62%`
    (`9/1`, was `17/1`); `1K/µL` `63/76/93/98%` (`10/0`, was `5/0`); field median `234` calls/sample;
    negatives `464` (was `458`; DADA2 `844`).

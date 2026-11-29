# How DADA2 calls alleles, and where minority clones are lost

A walkthrough of DADA2 1.28's denoising as mad4hatter runs it, written to decide what a
replacement or modification should change. The companion spec
`dada2-1.28-semantics.md` covers the exact behaviour needed for bit-for-bit reproduction;
this document covers what each step means for sensitivity and false positives.

Source paths are relative to `~/data/mad4hatter_bench/ref_src/dada2/`. `script:N` is
`~/Workspace/mad4hatter-rewrite/bin/dada_overlaps.R` line N.

Slides: `~/data/mad4hatter_bench/slides/dada2_walkthrough_deck.html`.

## Summary

- The step that decides whether a minority clone is called is the **abundance test**: the
  significance threshold a unique sequence must pass to become its own allele.
- A **prior** (from pseudo-pooling or a catalog) moves a sequence to a much easier test:
  p < 1e-4, uncorrected, instead of p × (number of uniques) < 1e-120. That is why the
  catalog raised sensitivity, and why it also raised false alleles.
- The **error model** shifts the threshold by tens of percent, not by an order of
  magnitude. It matters more for false positives under a lenient test than for
  sensitivity under a strict one.
- **Chimera removal** barely touched the two-strain mixtures, but they can't test the real
  risk: a true allele that is a mosaic of two more-abundant alleles, which needs three or
  more clones.
- Two more places to check: forward and reverse reads are denoised separately and must
  then merge with zero mismatches, and the inputs are filtered before DADA2 sees them.

## Setup in mad4hatter

- Each DADA2 "sample" is **one amplicon in one sample**. Forward and reverse reads are
  denoised separately, then merged.
- Parameters that differ from DADA2's defaults: `OMEGA_A = 1e-120` (default 1e-40,
  `script:21`), `BAND_SIZE = 16`, `pool = "pseudo"`.
- Defaults that matter: `OMEGA_P = 1e-4`, `OMEGA_C = 1e-40`, `PSEUDO_PREVALENCE = 2`,
  `KDIST_CUTOFF = 0.42`, `GREEDY = TRUE`, `maxMismatch = 0` in mergePairs
  (`R/dada.R:2-26`).

## Step by step

### 1. Filter and dereplicate

`filterAndTrim` (maxEE = 3, truncQ = 5, minLen = 75, trimLeft = 1) drops and truncates
reads, then identical reads collapse into **uniques** with a read count. Each unique keeps
the **average** quality at each position over its reads, rounded to an integer when it
enters the C++ core (`src/containers.cpp:34`).

Relevance: applies equally to any replacement. Averaging means a unique's qualities can
take values between the instrument's quality bins.

### 2. Learn the error model

`learnErrors` (`R/errorModels.R:244`; mad4hatter's chunked copy at `script:218`):

1. Shuffles the inputs and takes them in order until it has 10⁸ bases. On AE_RND3
   (~3×10¹⁰ bases) that is well under 1% of the data.
2. Denoises them with all error rates set to the maximum, counts every substitution
   between reads and their cluster centre by quality score, refits, and repeats until the
   rates stop changing (at most 10 rounds).

The fit (`loessErrfun`, `R/errorModels.R:28`) is, for each of the 12 substitution types,
a loess smooth of log10(error rate) against quality, weighted by the number of bases at
each quality. Rates are clamped to [1e-7, 0.25] (`R/errorModels.R:53`).

NovaSeq reports four quality values (2, 11, 25 and 37 in AE_RND3). Only those four
columns, plus whatever averaged qualities the uniques produce, carry data. The AE_RND3
fit is not monotone: A→G is 0.0095 at Q30 but 0.0071 at Q25.

### 3. Expected error reads (λ)

When a unique is compared with a cluster's centre:

- A k-mer screen runs first (k = 5). Uniques with k-mer distance > 0.42 are not aligned
  and get λ = 0 (`src/nwalign_endsfree.cpp:51`).
- Otherwise they are aligned (banded Needleman–Wunsch), and λ is the product over every
  position of the error-model rate for that position's transition (match or substitution)
  at the unique's quality there (`compute_lambda`, `src/pval.cpp:92`).
- Expected error reads E = λ × (reads in the cluster).

Relevance: λ = 0 gives p = 0, so **very different alleles are always called**. Alleles 1–2
SNPs from the major allele are the hard case.

### 4. The abundance test and cluster splitting

`run_dada` (`src/Rmain.cpp:297`) starts with every unique in one cluster centred on the
most abundant. Each round:

1. Every unique gets a p-value from its cluster: the Poisson probability of seeing at
   least its read count given E (`calc_pA`, `src/pval.cpp:44`). Without a prior, the
   p-value is divided by P(at least one read), i.e. conditioned on the sequence being
   present. Singletons without a prior get p = 1.
2. `b_bud` (`src/cluster.cpp:274`) takes the unique with the smallest p-value. It becomes
   a new cluster if:
   - **no prior:** p × (number of uniques in the input) < OMEGA_A, a Bonferroni
     correction (`src/cluster.cpp:313`), or
   - **prior:** p < OMEGA_P, no correction (`src/cluster.cpp:314`).
3. `b_shuffle2` (`src/cluster.cpp:210`) moves every unique to the cluster expected to
   produce the most copies of it, then p-values are recomputed.

The loop stops when no unique passes.

Reads a 1-SNP minor allele needs before it's called (Q37 error ~3×10⁻⁴, ~300 uniques per
input):

| Major-allele reads | No prior, 1e-120 (mad4hatter) | No prior, 1e-40 (DADA2 default) | Prior, 1e-4 |
|---:|---:|---:|---:|
| 500 | 56 (11%) | 24 (5%) | 4 (0.8%) |
| 2,000 | 72 (3.6%) | 31 (1.6%) | 6 (0.3%) |
| 10,000 | 103 (1.0%) | 49 (0.5%) | 11 (0.1%) |
| 50,000 | 170 (0.3%) | 89 (0.2%) | 29 (0.06%) |

This matches the mixture benchmark: minority clones are lost at weakly amplifying loci,
unless a prior rescues them.

### 5. Priors

A prior is a per-sequence flag that switches the unique to the OMEGA_P test.

- **Pseudo-pooling** runs every input once, flags every sequence called in at least two
  inputs, and runs everything again with those flags (`R/dada.R:400`). A minor allele
  therefore needs to pass the hard test somewhere twice before it gets the easy one.
- **User priors** (`dada(priors = ...)`, exposed as `--priors-f/-r` in the uncommitted
  rewrite options) set the flag from a list such as a catalog of alleles from earlier
  runs.

The OMEGA_P test has no multiple-testing correction and no presence conditioning, so a
recurring sequencing error that is in the catalog passes with a handful of reads. That is
the source of the catalog's extra false alleles.

### 6. Reads left uncorrected

After clustering, a non-centre unique whose p-value against its own cluster is below
OMEGA_C = 1e-40 is marked not to be corrected (`src/Rmain.cpp:248`). Its reads are
dropped from the denoised output. This loses reads, not alleles.

### 7. Merge forward and reverse

`mergePairs` (`R/paired.R:92`, chunked copy at `script:319`) maps each read pair to its
denoised forward and reverse sequences and aligns them. With `maxMismatch = 0`, one
mismatch or indel in the overlap rejects the pair (`script:358`).

Relevance (not yet measured): if a minor allele's SNP lies in the overlap, it must be
called in **both** directions. If only one direction calls it, its pairs carry a mismatch
and are rejected.

### 8. Chimera removal

`removeBimeraDenovo(method = "consensus")` → `isBimeraDenovoTable`
(`R/chimeras.R:220`, `src/chimera.cpp:179`):

- In each input, a sequence is flagged if it is an exact join of the left part of one
  parent and the right part of another, where parents have > 1.5× its reads and ≥ 2
  reads. No off-by-one tolerance (`allowOneOff = FALSE`).
- The sequence is removed everywhere if flagged in ≥ 90% of the inputs containing it
  (one non-flagging input is ignored).

Relevance: in the two-strain mixtures only 1–11 of 210–288 sequences per run were
flagged. The untested risk is three or more clones: with two SNPs, allele (SNP1 from
clone B, SNP2 from clone A) is an exact mosaic of two more-abundant alleles, and a true
minority haplotype would be removed.

## The three areas, ranked

1. **Threshold and prior (one lever).** Decides sensitivity. The design question is what
   evidence should lower the bar for a sequence: recurrence across samples, a catalog,
   or a per-locus noise model.
2. **Error model.** At 2,000 major reads, misestimating the error rate by 3× moves the
   requirement from 72 reads to 59–91 under the 1e-120 test, and from 6 to 4–9 under the
   prior test. Its larger effect is on false positives once the test is lenient.
3. **Chimeras.** Negligible in two-strain mixtures; needs three-strain mixtures to assess.

Plus two to check: the merge requirement (step 7) and pre-filtering (step 1).

## Framework for alternatives

Treat allele calling as three swappable parts, each benchmarked on the same mixtures:

| Part | DADA2's version | Alternatives to test |
|---|---|---|
| Noise model: expected error reads per locus | Loess fit of rate vs quality, learned from < 1% of the run | Per-locus empirical rates from monoclonal samples; quality-free rates |
| Calling rule: threshold, and what earns the easier test | 1e-120 with Bonferroni; prior → 1e-4 | 1e-40; catalog; recurrence across samples; per-locus thresholds |
| Artifact filters | Consensus bimera removal; exact merge; no frequency floor | Floor (e.g. 0.5%); merge with tolerance; chimera check aware of known alleles |

## Next measurements

1. Count mergePairs rejections in the existing pair runs, split by whether a minor
   allele's SNP is in the overlap.
2. Rerun the six-pair matrix at OMEGA_A = 1e-40 without a catalog, to separate "threshold
   too strict" from "needs a prior". (The earlier 1e-40 run was one pair with the
   catalog.)
3. Build three-strain mixtures to test chimera removal on mosaic alleles.

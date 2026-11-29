# Allele caller design

Status: draft, 2026-11-29. Replaces DADA2 1.28 in `R/dada_overlaps.R`.

This document says what the new caller must do, based on what the benchmarks showed DADA2
getting wrong, and proposes a design. How the caller is judged is in
[evaluation.md](evaluation.md). The evidence behind each point is in `docs/RESEARCH.md` and
`docs/spec/dada2-algorithm-walkthrough.md`.

## Problem

For each sample and amplicon, teaparty must report the true alleles and their read counts.
MAD4HAT is used to measure complexity of infection and allele frequencies, so the alleles
that matter most are minority clones at 1–10% of a sample's parasites. A false allele at 2%
is as damaging as a missed one: it adds a clone that isn't there.

## What's wrong with DADA2 for this panel

DADA2 was built for 16S communities with hundreds of taxa. It works on MAD4HAT, with six
problems the benchmarks measured:

1. **Its sensitivity is borrowed from the rest of the plate.** Without pseudo-pooling, DADA2
   recovers 9% of 2% minors and 42% of 10% minors in two-strain lab mixtures, even at
   OMEGA_A 1e-40. Pseudo-pooling lifts that to 66% and 80%, because a sequence called in two
   samples on the plate gets a test that is more than 100 orders of magnitude easier. On control
   plates every strain is the major strain somewhere, so the prior acts as an oracle. On a
   field plate the same prior helps only alleles that are common on that plate.
2. **The same mechanism carries contamination.** An allele that is real in one sample earns
   the easy test in every other sample. Lab mixtures carry a median of 2–4 alleles from
   strains that aren't in them, up to 55 in one sample. Blank DBS controls have up to 97
   calls.
3. **It is blind to some indel-only alleles.** DADA2 compares sequences by counting
   substitutions only. Two sequences that differ by an indel alone look identical unless the
   end-free alignment turns the indel into substitutions near a read end. At
   `Pf3D7_08_v3-1375056` the minor allele was called 0 of 24 times. Across all ISGlobal
   mixtures, indel-only minors are recovered at 66%.
4. **Forward and reverse reads are denoised separately and then must merge exactly.** A
   minor allele with a SNP in the overlap has to be called in both directions. If one
   direction misses it, its pairs carry a mismatch and `mergePairs(maxMismatch = 0)` drops
   them.
5. **Amplicons longer than the read pair get a run-dependent fake allele.** For about 9 D1
   loci the reads don't overlap, so v1.0 joins them with Ns. The joined sequence depends on
   read length and trimming, so the same strain calls a different allele in BOH22 than in
   HFS22. Minors at these loci are recovered at 52%.
6. **Its errors aren't uniform, and the model assumes they are.** DADA2 fits one error rate
   per substitution type and quality score for the whole run. The false alleles we see have
   structure the model can't express:
   - C→T and G→A one-edit variants make up 118 of 157 one-edit false alleles. They come
     from DNA damage in low-template samples: 145 in the low-density BOH22 run against 12
     in HFS22.
   - Repeat-length stutter recurs at the same loci, such as the GAT repeat at
     `Pf3D7_06_v3-0176138`, which appears in 25 mixtures and in pure 3D7.
   - Two-parent chimeras are rare in two-strain mixtures (about 0.5 per mixture). Mixtures
     of three or more strains are the real test, because there a true minor allele can be
     an exact mosaic of two more abundant ones.

## Requirements

**R1. Sensitivity without help from the plate.** A sample's calls must come from that
sample's reads, plus models learned per run. A minor allele at 5% must be called whether or
not another sample on the plate carries it. The baseline to beat is DADA2 `pool=false`
1e-40: 26%, 42% and 42% recovery at 2%, 5% and 10% minor in two-strain lab mixtures.

**R2. Fewer and explained false alleles.** Each call carries the evidence for it: reads,
share, the expected number of error reads, and a test statistic. Each likely artifact
carries a flag naming the mechanism: `chimera`, `stutter`, `damage`, `contamination`. Flags
let users filter, and they make the false-allele benchmark diagnosable.

**R3. Indels are first-class.** Differences are measured by alignment over the full
sequence, so an indel-only allele is tested like a SNP allele.

**R4. One haplotype per read pair.** Forward and reverse reads are combined before calling,
so there's no separate merge step that can reject a real allele.

**R5. Non-overlapping amplicons are called honestly.** The allele is the pair of segments,
forward and reverse, with the unsequenced gap left out of comparisons. It doesn't depend on
read length.

**R6. Batch invariance by default.** Running a sample alone or inside a run of 384 gives the
same calls. The one exception is the contamination step, which is plate-aware by design.
It is a separate, named step that only flags calls and never adds them.

**R7. Deterministic and fast.** Same input, same output, in any thread count. Per-amplicon
work runs in parallel. A NovaSeq run of 384 samples should denoise in minutes on one node,
not hours.

**R8. Downstream compatibility.** The caller writes `dada2.clusters.txt` in the v1.0
layout, so `teaparty annotate` and v1.0 consumers keep working. The new evidence and flags go
in extra columns or a sidecar file.

## Design

The caller is a new subcommand, `teaparty call`. It reads the demux store and writes calls.

```text
demux store ─► 1. pair haplotypes ─► 2. error model ─► 3. call ─► 4. artifact flags ─► calls
                                          ▲                            │
                                          └── per run, all samples ────┘  5. contamination (plate-aware, flags only)
```

### 1. Haplotypes from read pairs

The store already keeps, per amplicon, a table of (forward unique, reverse unique, count)
and summed qualities per position for each unique.

- **Overlapping amplicons.** Merge each unique pair into one insert sequence. In the overlap,
  where the two reads agree the base gets the combined quality. Where they disagree, take
  the higher-quality base and record the position as low-confidence. Mismatches no longer
  drop reads.
- **Non-overlapping amplicons.** The haplotype is the tuple (forward segment, reverse
  segment). Both segments are trimmed to a fixed length per locus, the shortest read length
  in the run, so the allele doesn't change with read length.
- Then dereplicate the merged haplotypes per sample and amplicon.

Merging before calling roughly doubles evidence in the overlap and removes problem 4.

### 2. Error model, per run and per locus

The expected number of reads of sequence *s* produced as errors from a more abundant
sequence *p* is `n_p × P(s | p)`. `P(s | p)` comes from an alignment of *s* to *p* and
per-event error rates:

- **Substitutions.** A rate per substitution type and quality, as in DADA2. Two additions:
  - a per-position factor per locus, for PCR and sequencing hotspots
  - a per-sample damage factor for C→T and G→A
- **Indels.** A rate per position. Inside a tandem repeat or homopolymer, the rate depends
  on unit length and repeat count, which covers stutter.

The model is fitted per run by iterating: call each sample's alleles, count the reads that
differ from those alleles, update the rates, call again. Per-position rates shrink towards
the global rate unless many samples support them. A position where the alternative base
reaches 20% in any sample is a variant, not an error, and is left out of the rate.

The per-sample damage factor is estimated from that sample's own excess of C→T and G→A
one-edit reads over other transitions. Low-template samples then need more reads for a C→T
minor allele to pass. In BOH22 that is the difference between a real 2% minor allele and
damage at 3%. Where even this can't separate them, the call gets a `damage` flag.

### 3. Calling rule

Start from the most abundant haplotype and add alleles greedily, as DADA2 does. A candidate
becomes an allele when its read count is improbable as error from all called alleles
combined, not only from its nearest parent. The probability is the Poisson upper tail with
mean `Σ_p n_p × P(s | p)`.

The threshold controls the expected number of false alleles per sample and locus, not a
Bonferroni p-value. Bonferroni over every unique sequence is why DADA2 needs 1e-120, and
it scales the bar with the number of error sequences, not with the number of real alleles.
Because the error model is fitted per locus, a moderate threshold such as 1e-6 should be
enough. The value gets tuned on the training runs only (see [evaluation.md](evaluation.md)).

Two floors apply on top of the test, both reported in the output and both adjustable:

- a minimum read count, set from negative controls (one blank DBS call had 101 reads, so
  10 reads is too low)
- a minimum share of the sample's reads at that locus, default 0.5%

There are no run-level priors. A catalog of known alleles may become an option later. It
would add prior odds into the same test rather than switch to a different one, and it would
stay off in the benchmarks.

### 4. Artifact flags

Each flag compares the call with a specific mechanism. Calls are flagged, not removed:
filtering is a reporting choice.

- **`chimera`.** The allele equals the left part of one called allele joined to the right
  part of another, both more abundant, and its count is within the range chimera formation
  could produce. In mixtures of three or more strains a real minor allele can be such a
  mosaic, so the flag only states the possibility.
- **`stutter`.** One repeat unit added to or removed from a more abundant allele, inside a
  known repeat, at a count consistent with the locus's stutter rate.
- **`damage`.** One C→T or G→A edit from a more abundant allele, in a sample whose damage
  factor is high.

### 5. Contamination (plate-aware, optional)

This step runs after every sample has been called. It flags, and never adds:

- It estimates a per-run contamination rate from blank controls, plus allele shares that
  only make sense as contamination.
- An allele gets `contamination` when it is a major allele in another sample on the plate
  and its share is within what that rate predicts.

This is the explicit version of what pseudo-pooling does by accident. The step is optional
because it needs the whole run. It is the only part of the caller that breaks batch
invariance, and it only affects flags.

### Output

`dada2.clusters.txt` keeps the v1.0 columns. Added columns per call:

| Column | Meaning |
|---|---|
| `expected_error_reads` | `Σ_p n_p × P(s | p)` at the time the allele was called |
| `log10_p` | Log10 of the calling test's p-value |
| `share` | Reads ÷ the sample's reads at the locus |
| `flags` | Comma-separated: `chimera`, `stutter`, `damage`, `contamination`, `low_confidence` |

For non-overlapping amplicons the sequence column keeps the v1.0 N-joined form for
compatibility. The two segments are also written to a separate column.

## Plan

| Step | Delivers | Done when |
|---|---|---|
| M0 | `teaparty call` skeleton that reproduces DADA2 `pool=false`'s calls closely enough to plug into the benchmark; a CoreHPC environment for the benchmark runs | the benchmark runs end to end with the new subcommand |
| M1 | Merged pairs (R3, R4) plus the per-run, per-locus error model and the calling rule (R1) | beats DADA2 `pool=false` 1e-40 at 2–10% minor on the training runs, without more novel false alleles |
| M2 | Artifact flags: chimera, stutter, damage (R2) | flagged calls account for most of the remaining novel false alleles |
| M3 | Non-overlapping amplicons (R5) | the same strain gets the same allele in BOH22 and HFS22 |
| M4 | Contamination step | most other-strain alleles in the lab mixtures are flagged, negatives have no unflagged calls |
| M5 | Hold-out evaluation | reported on runs never used for tuning; see [evaluation.md](evaluation.md) |

M1 is the step that decides whether this design works. If a per-locus error model can't
beat DADA2 without priors, the rest doesn't matter. Its result goes into this document
before M2 starts.

## Open questions

1. **Quality scores.** NextSeq and NovaSeq bin qualities into a few values. Is a
   quality-aware model worth it, or do per-position rates do better without qualities? v1.0
   passes `--use-quals false`, but that flag never reached `dada()`, so v1.0 always used
   qualities. M1 should compare both.
2. **Masking.** v1.0 masks tandem repeats and homopolymers in the pseudo-CIGAR after
   calling. That hides stutter but also hides real variation: the paper reports 14 targets
   lose more than 0.1 heterozygosity. If the stutter model works, can masking be dropped or
   narrowed?
3. **Minimum read floor.** Blank 3 in ENV_MixtureCTRL has a 101-read call. Is that
   contamination at the bench or index hopping? The answer decides whether the floor
   should be absolute or scaled to run depth.
4. **What downstream tools need.** moire and the lab's other tools read
   `allele_data.txt`. Do they want flagged calls removed, kept with flags, or both?
5. **Catalog priors.** The AE_RND3 catalog changed nothing on lab mixtures, because
   pseudo-pooling already gave every strain allele a prior. Without pseudo-pooling, a
   catalog might matter for field samples. Revisit after M1.

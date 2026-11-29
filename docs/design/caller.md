# Allele caller design

Status: draft, 2026-11-29. Replaces DADA2 1.28 in `R/dada_overlaps.R`.

This document says what the new caller must do, based on what the benchmarks showed DADA2
getting wrong and on measurements of where errors come from, and proposes a design. How the
caller is judged is in [evaluation.md](evaluation.md). The evidence behind each point is in
`docs/RESEARCH.md` (§4–6) and `docs/spec/dada2-algorithm-walkthrough.md`.

## Problem

For each sample and amplicon, teaparty must report the true alleles and their read counts.
MAD4HAT is used to measure complexity of infection and allele frequencies, so the alleles
that matter most are minority clones at 1–10% of a sample's parasites. A false allele at 2%
is as damaging as a missed one: it adds a clone that isn't there. A minor that was never in
the reaction is a third case. The caller should say so, rather than report it as absent.

## What's wrong with DADA2 for this panel

DADA2 was built for 16S communities with hundreds of taxa. It works on MAD4HAT, with seven
problems the benchmarks measured:

1. **Its sensitivity is borrowed from the rest of the plate.** Without pseudo-pooling, DADA2
   recovers 9% of 2% minors and 42% of 10% minors in two-strain lab mixtures, even at
   OMEGA_A 1e-40. Pseudo-pooling lifts that to 66% and 80%, because a sequence called in two
   samples on the plate gets a test that is more than 100 orders of magnitude easier. On
   control plates every strain is the major strain somewhere, so the prior acts as an
   oracle. On a field plate the same prior helps only alleles that are common on that plate.
2. **The same mechanism carries contamination.** An allele that is real in one sample earns
   the easy test in every other sample. Lab mixtures carry a median of 2–4 alleles from
   strains that aren't in them, up to 55 in one sample. Blank DBS controls have up to 97
   calls.
3. **It is blind to some indel-only alleles.** DADA2 compares sequences by counting
   substitutions only. Two sequences that differ by an indel alone look identical unless the
   end-free alignment turns the indel into substitutions near a read end. At
   `Pf3D7_08_v3-1375056` the minor allele was called 0 of 24 times. Across all ISGlobal
   mixtures, indel-only minors are recovered at 66%.
4. **It denoises the forward and reverse reads separately, then requires an exact merge.**
   A minor allele with a SNP in the overlap has to be called in both directions, or
   `mergePairs(maxMismatch = 0)` drops its pairs. It also never compares the two reads, and
   that comparison alone removes two thirds of all errors (problem 6).
5. **Amplicons longer than the read pair get a run-dependent fake allele.** For about 9 D1
   loci the reads don't overlap, so v1.0 joins them with Ns. The joined sequence depends on
   read length and trimming, so the same strain calls a different allele in BOH22 than in
   HFS22. Minors at these loci are recovered at 52%.
6. **Its error model has the wrong shape.** DADA2 fits one error rate per substitution type
   and quality score, for the whole run. The measured errors in pure 3D7 have different
   parts:
   - Sequencing errors seen in one read of a pair: 2×10⁻³ per base in every sample.
   - Errors in the molecule, seen in both reads: about 1×10⁻³ per base. Most that reach
     0.5% of the reads at a position (63%) recur at the same position in other samples and
     runs. They are polymerase hotspots, almost all A→G and T→C.
   - Sample-specific molecule errors, which reach high shares only at low input density.
     They include damage (C→T, G→A). Above 1% share there are 37–45 per sample at 100
     parasites/µL, and none at 100,000.
   - Indel errors: 5–11×10⁻⁵ per base, nearly all in the molecule, about 90% in
     homopolymers. Homopolymer stutter grows steeply with run length: 0.1% at 6 bases,
     0.7% at 7, 4–8% at 8–9, at the same repeats in every sample. Left unmodelled, each long
     homopolymer is a false minor.
   - Chimeras: rare in two-strain mixtures (about 0.5 per mixture). Untested with three or
     more strains, where a real minor allele can be a mosaic of two more abundant ones.
7. **It treats reads as independent evidence.** A reaction at 1,000 parasites/µL holds
   about 28 effective genomes per locus. Its 100,000 reads carry about 28 genomes' worth of
   information about which alleles are present. DADA2's test uses the read count. At that
   density, minor recovery at 1–5% matches the share of loci expected to hold any
   minor-strain genome (30% against 24% expected at 1% minor, 70% against 75% at 5%). At
   10,000 parasites/µL the genomes are there, and DADA2 misses many of them (49% against 94%
   at 1% minor).

## Requirements

**R1. Sensitivity without help from the plate.** A sample's calls come from its own reads,
models learned across runs, the sample's qPCR density, and the pinned allele database
(R8). A 5% minor must be called whether or not another sample on the plate carries it. R1 is
measured with a neutral database prior, so the database can only add to it. The baseline is
DADA2 `pool=false` 1e-40: 26%, 42% and 42% recovery at 2%, 5% and 10% minor in two-strain lab
mixtures.

**R2. Evidence and mechanism on every call.** Each call carries its posterior probability,
the error expectation it beat, and the priors that applied. Each likely artifact carries a
flag naming its mechanism: `chimera`, `stutter`, `damage`, `contamination`.

**R3. Indels are first-class.** Differences are measured by alignment over the full
sequence, so an indel-only allele is tested like a SNP allele.

**R4. One haplotype per read pair.** The two reads of a pair are combined before calling.
Where they disagree, the disagreement is evidence of a sequencing error, not grounds to drop
the pair.

**R5. Non-overlapping amplicons are called consistently.** The allele is the pair of
segments, forward and reverse, with the unsequenced gap left out. It doesn't depend on read
length.

**R6. Evidence is capped by input genomes.** The caller takes each sample's qPCR density as
a required input, turns it into an expected number of input genomes per locus, *N*, and
refines *N* from the sample's reads. Every test treats the reads as at most *N* independent
observations. Where a clone's expected genome count at a locus is too low to be sampled
reliably, the caller reports that locus as undetectable for that clone, not as absent.

**R7. Batch invariance by default.** Given the same database snapshot and calibration, a
sample called alone or inside a run of 384 gives the same calls. The one exception is the
contamination step. It is plate-aware by design, runs as a separate named step, and only
adds flags.

**R8. Priors come from across runs, not from within one.** An allele database built from
every run we have sequenced supplies prior evidence, and pseudo-pooling is dropped. A
within-run prior helps only alleles common on that plate, and it amplifies contamination. On
in-silico mixtures of AE_RND3 field samples, catalog priors lifted recovery above 5% minor
from 70–78% to 92–97%. That catalog came from the same run, with the mixed samples excluded.
The database must avoid the catalog's failure, where recurring errors in it passed an easy
test and false alleles rose.

**R9. Deterministic and fast.** Same input, same output, in any thread count. A NovaSeq run of
384 samples should be called in minutes on one node.

**R10. Downstream compatibility.** The caller writes `dada2.clusters.txt` in the v1.0
layout, so `teaparty annotate` and v1.0 consumers keep working. The new evidence and flags go
in extra columns.

## Design overview

`teaparty call` works in two passes.

- **Pass 1** reads one sample's demux store and writes an evidence table: every distinct
  haplotype at each locus, with its counts and its relationships to more abundant haplotypes.
  It uses nothing but that sample's reads and the locus error model. It runs once per sample,
  and its output is kept.
- **Pass 2** decides which haplotypes are real, from the evidence table plus information
  shared at three levels. It never re-reads reads, so it takes seconds per run and can be
  rerun whenever a shared input changes.

| Level | Learned from | Feeds into pass 2 as |
|---|---|---|
| Locus | all samples of all accepted runs | the error model: molecule error rates per position, stutter rates per repeat |
| Sample | the sample's qPCR density and all its loci | *N* (input genomes), the clone structure, the damage rate |
| Population | the allele database | prior odds per haplotype |

```text
demux store ─► pass 1 (per sample) ─► evidence table ─┐
                    ▲                                 ├─► pass 2 (per sample) ─► calls ─► contamination flags (per run, optional)
   locus error model (pinned)       qPCR density ─────┤
                                    database snapshot ┘
evidence tables of accepted runs ─► locus error model fit, database bundles
```

Pass 2 is a per-amplicon mixture model, an idea taken from VILOCA: reads come from a few
true haplotypes with frequencies, and errors from each of them. The three levels enter as
its error process, its frequency prior and its haplotype prior. The error model is our own.
VILOCA, like DADA2, draws errors independently per base from quality scores, which doesn't
fit what we measured.

## Pass 1: the evidence table

### Haplotypes from read pairs

The demux store keeps, per amplicon, a table of (forward unique, reverse unique, count) and
summed qualities per position for each unique.

- **Overlapping amplicons.** Merge each unique pair into one insert sequence. In the
  overlap, a base where both reads agree is taken as observed. A base where they disagree is
  a sequencing error in one read: take the reference-consistent or higher-quality base, and
  count the disagreement for the read-error model. Disagreements never drop the pair.
- **Non-overlapping amplicons.** The haplotype is the tuple (forward segment, reverse
  segment). Both segments are trimmed to a fixed length per locus, set by the panel, so the
  allele doesn't change with read length.
- Dereplicate the merged haplotypes per sample and locus.

### What the table holds

Per sample and locus:

- every distinct haplotype with at least 2 read pairs, with its read-pair count and a
  quality summary. Singletons are kept only as counts per likely parent.
- for each haplotype, links to more abundant haplotypes within a small edit distance. Each
  link lists the events (substitutions with their type, indels, repeat-unit changes) and
  their positions.
- per-position counts of differences from the major haplotype, split into molecule
  (both reads) and read (one read). These are what the locus error model is fitted from.

Per sample: total read pairs, qPCR density, and the panel and caller versions.

The table is small, tens of haplotypes per locus, and stored next to the demux store in a
versioned format. Pass 2, the error-model fit and the database all read it. None of them
reads reads.

## The error model

The probability that a molecule of true haplotype *p* is read as haplotype *s* combines the
measured parts:

| Part | Where it applies | How it is set |
|---|---|---|
| Sequencing errors | positions covered by one read only | per-base rates from quality scores, checked against the overlap's read-error counts |
| Sequencing errors | overlap | removed by comparing the two reads |
| Molecule errors, systematic | every position | rate per locus, position and substitution, learned across runs; shrunk towards the substitution type's overall rate where data is thin |
| Molecule errors, sample-specific | every position | spread set by *N*: an error from one template in an early cycle reaches about 1/(2*N*) of reads |
| Damage | C→T and G→A | a per-sample rate, estimated from the sample's excess of these changes over other transitions |
| Stutter | inside repeats | rate per repeat, learned across runs, with a prior by unit and run length (homopolymers: about 0.1% at 6 bases, 0.7% at 7, 4–8% at 8–9) |
| Chimeras | between called haplotypes | flagged in pass 2, not part of the error rate |

Per-position rates are fitted from the molecule-error counts in the evidence tables of
accepted runs. A position where any sample shows the alternative at ≥ 20% is a variant, not
an error, and is left out. The fitted model is pinned and versioned like the database, so
calls stay reproducible.

## Pass 2: deciding what's real

### Per locus: a mixture model

For one sample and locus, the reads come from a set of true haplotypes *H* with frequencies
*w*. Each true haplotype also produces error haplotypes at the rates of the error model.
Pass 2 chooses *H* and *w* to maximise the posterior:

- **Likelihood.** Read-pair counts given *H*, *w* and the error model, with variance capped
  by *N*. The reads are treated as an over-sample of about *N* genomes, not as independent
  observations.
- **Frequency prior (sample level).** *w* should match the sample's clone structure (next
  section).
- **Haplotype prior (population level).** Database odds for each haplotype in *H*. Neutral
  without a database.

Inference starts from the most abundant haplotype and adds candidates in order of
abundance, as DADA2 does, refitting *w* after each step. A candidate joins *H* when its
posterior probability of being real passes a threshold. Each call records that posterior,
and whether it would pass with a neutral database prior (`needs_prior`).

### Per sample: input genomes and clone structure

- ***N*.** The prior is qPCR density × a calibration factor per lab protocol, fitted from
  control mixtures. In the ENV mixtures it is about 28 genomes per locus at 1,000
  parasites/µL. *N* is refined per sample from two signals: how much each clone's share
  varies across loci beyond amplification bias, and how high its sample-specific errors
  reach. A large gap between the qPCR prior and the estimate is reported as a QC flag.
- **Clone structure.** A small set of clone proportions shared by every locus in the sample.
  A locus's frequency for an allele should be the sum of the proportions of the clones that
  carry it. The spread allowed around that sum comes from *N* (binomial sampling) plus
  amplification bias. Bias is measured about twofold across loci in noisier runs, and
  ±15–35% in a clean run. Pass 2 alternates between fitting each locus with the current
  proportions and re-estimating the proportions from all loci.
- **Detectability.** A clone at proportion *f* has *N·f* expected genomes at a locus. It is
  missing from the reaction with probability e^(−*N·f*). Where that probability is high, the
  locus is reported as undetectable for that clone, not as evidence of absence.

Measured limits of the sample level: it separates errors from minors at 5% and above in
every run, and at all fractions in a clean run. At 1–2% minor in low-input samples it
can't, because a real single-genome minor and a one-template error reach the same share
(about 1/*N* against 1/(2*N*)). There, *N* doesn't fix the call. It flags it as
`low_confidence` and says why.

The clone structure here and complexity-of-infection estimation downstream (moire) must not
both use the same evidence. Otherwise downstream estimates look more certain than they are.
Open question 5.

### Artifact flags

Each flag compares a call with one mechanism. Calls are flagged, not removed, so filtering
stays a reporting choice.

- **`chimera`.** The allele equals the left part of one called allele joined to the right
  part of another, both more abundant, at a count chimera formation could produce. In
  mixtures of three or more strains a real minor can be such a mosaic, so the flag only states
  the possibility.
- **`stutter`.** One repeat unit added to or removed from a more abundant allele, inside a
  known repeat, at a count consistent with the stutter rate.
- **`damage`.** One C→T or G→A edit from a more abundant allele, in a sample whose damage
  rate is high.
- **`low_confidence`.** The posterior passed, but the call sits where real minors and
  one-template errors overlap, given *N*.

### Contamination (per run, optional)

This step runs after every sample has been called. It flags and never adds:

- It estimates a per-run contamination rate from blank controls, plus allele shares that
  only make sense as contamination.
- An allele gets `contamination` when it is a major allele in another sample on the plate
  and its share is within what that rate predicts.

With the clone structure, contamination often shows up as an extra low clone whose alleles
match another sample on the plate at nearly every locus. That's easier to see across loci
than one locus at a time. This is the one step that breaks batch invariance, and it only
affects flags.

## The allele database

A versioned database of alleles per locus, built from every run we sequence, supplies the
haplotype prior. It replaces pseudo-pooling: it knows the population's alleles rather than
the plate's, and a contaminant on today's plate gets no help from it.

**What it stores, per locus and allele:**

- the haplotype, keyed by genomic interval plus sequence, not by amplicon name (v4
  `Pf3D7_01_v3-145388-145662-1A` is now `Pf3D7_01_v3-0145420-0145630`); the panel version is
  kept as metadata
- independent evidence: runs, labs and samples where the allele was called with a neutral
  prior, as a major allele (≥ 20% share) and as a minor
- artifact evidence: how often the sequence appears at low share, one edit or one repeat
  unit from a common allele, and never as a major
- tags: `lab_strain` for alleles of the control strains (3D7, Dd2, HB3, W2, D10, D6, FCR3,
  V1S, U659, 7G8 and others), and the region of each contributing run

**Prior odds** grow with independent evidence, mostly with the number of distinct runs and
labs where the allele was a major, and they are capped. Recurring artifacts get odds below
1. Lab-strain alleles get no extra odds from control samples, because a contaminant from the
lab's own control strains is the most common false allele.

**Errors can't reinforce themselves.** Only calls that pass with a neutral prior
(`needs_prior = false`) count towards an allele's odds. A call that needed the prior is
stored but never raises them. Otherwise an artifact that slipped in once would pass more
easily in every later run and be counted again each time.

**Snapshots.** Calling reads one immutable snapshot, identified by a content hash, and
records it in the output. Given a snapshot, calls are deterministic and batch-invariant.
Because pass 2 is cheap, recalling a run against a new snapshot takes seconds, but it stays a
deliberate step.

### Running it centrally in a lab

The shared database is a store of evidence that only grows, plus snapshots built from it.
Calling never touches the store directly.

```text
run ─► teaparty call ─► calls
                  └──► evidence bundle ─► lab bundle store ─► teaparty db build ─► snapshot.sqlite
                                          (append-only)        (chosen bundles)      + manifest
                                                                                         │
             teaparty call --db snapshot.sqlite ◄────────────────────────────────────────┘
```

- **Evidence bundle.** One file per run, written by `teaparty call`. Per locus and allele it
  holds the counts of calls that passed with a neutral prior, as major and as minor, and the
  artifact statistics. A header holds the run metadata: lab, region, platform, date, panel
  and caller versions, snapshot used, and which samples were controls. It holds no sample
  identifiers, and it is named by the hash of its contents.
- **Bundle store.** A directory, for example on the lab share. Files are added, never
  edited. A run is withdrawn by adding a withdrawal record for its hash.
- **Acceptance.** A bundle joins the lab's accepted set by a curator's decision or an
  automatic gate: clean negative controls, a low contamination rate, an accepted caller
  version. A run with heavy damage, like BOH22, can stay out of the database without being
  deleted.
- **`teaparty db build`.** Turns a list of bundles into one read-only SQLite snapshot plus a
  manifest of the bundle hashes, builder version and parameters. The same inputs always give
  the same snapshot. Leaving runs out for evaluation is a shorter list, and withdrawing a bad
  run is a rebuild.
- Snapshots are read from a path or a URL, so calls work offline.

Why not a shared database server or one shared SQLite file:

- SQLite with several writers corrupts on NFS and CIFS, and both lab share mounts are
  network storage. Write-once bundles and read-only snapshots are safe there.
- One lab needs a directory and the CLI, not a server. An HTTP service that serves snapshots
  can come later, if several labs pull from one place.
- With one bundle per run, a bad run is easy to find and remove.

**Several labs.** Each lab keeps its own bundle store. Sharing means copying bundles, which
hold allele sequences and counts per run, nothing about samples. A snapshot can combine
bundles from several labs, with a weight per lab.

**When the caller changes.** Bundles record the caller version, and the builder accepts a
configured set of versions. The archived demux stores are the source of truth. After a
change to pass 1, the lab regenerates the evidence tables and bundles. After a change to
pass 2 alone, the evidence tables stay valid.

**Bootstrapping.** The first snapshot comes from field runs called with a neutral prior,
starting with AE_RND3 and the other runs on the lab share. The truth tables for the lab
strains are loaded with the `lab_strain` tag.

The locus error model is built the same way: fitted from the evidence tables of accepted
runs, versioned, and pinned in each call's output.

## Output

`dada2.clusters.txt` keeps the v1.0 columns. Added per call:

| Column | Meaning |
|---|---|
| `posterior` | Posterior probability that the haplotype is real |
| `expected_error_reads` | Reads expected as errors from the other haplotypes in *H* |
| `share` | Reads ÷ the sample's reads at the locus |
| `prior_log10_odds` | Database prior (0 when neutral) |
| `needs_prior` | `true` if the call fails with a neutral prior |
| `flags` | `chimera`, `stutter`, `damage`, `contamination`, `low_confidence` |

A per-sample table adds *N* (qPCR prior and estimate), the clone proportions, the damage rate,
and the share below which a clone is undetectable. A per-locus table gives, for each
sample's clones, the probability that the locus was undetectable for it. Each output records
the caller version, error-model version, database snapshot and calibration.

For non-overlapping amplicons the sequence column keeps the v1.0 N-joined form for
compatibility. The two segments are written to a separate column.

## Plan

| Step | Delivers | Done when |
|---|---|---|
| M0 | `teaparty call` skeleton reading the demux store and writing `dada2.clusters.txt`; CoreHPC environment for benchmark runs | the benchmark runs end to end with the new subcommand |
| M1 | Pass 1 (merged pairs, R3, R4; evidence table), the locus error model, pass 2 per locus with *N* from qPCR and a neutral database prior | beats DADA2 `pool=false` 1e-40 at 2–10% minor on the training runs, without more novel false alleles |
| M2 | Sample level: clone structure, *N* refined from data, detectability (R6) | false alleles at ≥ 5% minor fall, and undetectable loci explain most misses at 1,000/µL |
| M3 | Allele database (R8): bundles, snapshots, prior odds | on field-sample mixtures, a snapshot built without the test runs beats M2 at 2–10% minor without more novel false alleles; recurring artifacts get odds below 1 |
| M4 | Artifact flags: chimera, stutter, damage, low confidence | flagged calls account for most of the remaining novel false alleles |
| M5 | Non-overlapping amplicons (R5) | the same strain gets the same allele in BOH22 and HFS22 |
| M6 | Contamination step | most other-strain alleles in the lab mixtures are flagged; negatives have no unflagged calls |
| M7 | Hold-out evaluation | reported on runs never used for tuning; see [evaluation.md](evaluation.md) |

M1 decides whether the error model works on its own. M2 and M3 measure what the sample and
population levels add on top. Each result goes into this document before the next step. The
database comes after M1 and M2 on purpose: its evidence must come from calls that didn't
need it.

## Open questions

1. **Stutter beyond homopolymers.** Homopolymer stutter is measured. Stutter in repeats with
   longer units was small where measured (3-base units, ≤ 0.02%), but few such repeats fall
   in the overlap. The GAT repeat at `Pf3D7_06_v3-0176138` still needs a check.
2. **Quality scores.** In the overlap, comparing the two reads replaces quality scores.
   Outside it, are binned NextSeq and NovaSeq qualities worth using, or do per-position
   rates do as well? M1 compares both.
3. **Calibrating density to *N*.** About 28 genomes per locus at 1,000 parasites/µL comes
   from one lab's protocol, assuming *N* scales tenfold from 1,000 to 10,000. Does the factor
   hold across labs and punch sizes? Each protocol needs control mixtures at two densities
   to fit it.
4. **Masking.** v1.0 masks tandem repeats and homopolymers of ≥ 5 bases in the pseudo-CIGAR
   after calling. That hides stutter but also hides real variation: the paper reports 14
   targets lose more than 0.1 heterozygosity. Measured stutter is negligible below 6 bases,
   so masking could be dropped there. Above that, the stutter model should take its place.
5. **Overlap with moire.** The clone structure in pass 2 and moire's complexity-of-infection
   model use the same cross-locus signal. Should teaparty pass moire its calls only, or its
   clone estimates too, and how do we avoid counting the evidence twice?
6. **Minimum read floor.** Blank 3 in ENV_MixtureCTRL has a 101-read call. Is it bench
   contamination or index hopping? Should the floor be absolute, scaled to run depth, or
   replaced by the contamination step?
7. **What downstream tools need.** Do moire and the lab's other tools want flagged calls
   removed, kept with flags, or both?
8. **Database prior strength and scope.** How high can prior odds go before a known allele
   passes on 2–3 reads, the range of index hopping? Should the odds come from runs in the same
   region only?
9. **Sharing the database.** Collaborators' runs (ISGlobal, NICD) would broaden it, which
   needs agreement on what leaves each lab. The design keeps sample identifiers out.

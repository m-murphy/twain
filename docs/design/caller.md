# Allele caller design

Status: draft, 2026-11-29 (third revision; "As built" section added the same day). Replaces DADA2 1.28 in `R/dada_overlaps.R`.

This document says what the new caller must do and how it is built. The requirements come
from what the benchmarks showed DADA2 getting wrong and from measurements of where errors
come from. The model comes from those measurements, from what the M1 prototype got wrong,
and from a design review. How the caller is judged is in [evaluation.md](evaluation.md). The
evidence is in `docs/RESEARCH.md` (§4–7) and `docs/spec/dada2-algorithm-walkthrough.md`.

## Problem

For each sample and amplicon, twain must report the true alleles and their read counts.
MAD4HAT is used to measure complexity of infection (COI) and allele frequencies, so the
alleles that matter most are minority clones at 1–10% of a sample's parasites. A false
allele at 2% is as damaging as a missed one: it adds a clone that isn't there. A minor that
was never in the reaction is a third case. The caller should say so, rather than report it as
absent.

## What's wrong with DADA2 for this panel

DADA2 was built for 16S communities with hundreds of taxa. It works on MAD4HAT, with seven
problems the benchmarks measured:

1. **Its sensitivity is borrowed from the rest of the plate.** Without pseudo-pooling, DADA2
   recovers 26% of 2% minors and 42% of 10% minors in two-strain lab mixtures, even at
   OMEGA_A 1e-40. Pseudo-pooling lifts that to 66% and 81%, because a sequence called in two
   samples on the plate gets a test that is more than 100 orders of magnitude easier. On
   control plates every strain is the major strain somewhere, so the prior acts as an
   oracle. On a field plate the same prior helps only alleles that are common on that plate.
2. **The same mechanism carries contamination.** An allele that is real in one sample earns
   the easy test in every other sample. Lab mixtures carry a median of 2–4 alleles from
   strains that aren't in them, up to 56 in one sample. Blank DBS controls have up to 97
   calls.
3. **It is blind to some indel-only alleles.** DADA2 compares sequences by counting
   substitutions only. At `Pf3D7_08_v3-1375056` the minor allele was called 0 of 24 times.
   Across all ISGlobal mixtures, indel-only minors are recovered at 66%.
4. **It denoises the forward and reverse reads separately, then requires an exact merge.**
   A minor allele with a SNP in the overlap has to be called in both directions, or
   `mergePairs(maxMismatch = 0)` drops its pairs. It never compares the two reads, and that
   comparison alone removes two thirds of all errors.
5. **Amplicons longer than the read pair get a run-dependent fake allele.** For about 9 D1
   loci the reads don't overlap, so v1.0 joins them with Ns. The joined sequence depends on
   read length and trimming, so the same strain calls a different allele in BOH22 than in
   HFS22.
6. **Its error model has the wrong shape.** DADA2 fits one error rate per substitution type
   and quality score, for the whole run. The measured errors have several parts, each with
   its own behaviour (RESEARCH.md §6):
   - Sequencing errors seen in one read of a pair: about 2×10⁻³ per base. Most are
     scattered, but some recur at fixed positions. In pure 3D7 at 100,000 parasites/µL on
     NextSeq, a T→A at `Pf3D7_13_v3-1146788` position 135 holds 9.2% and 8.5% of the reads
     in two replicates, and an A→T at `Pf3D7_05_v3-0395919` position 62 holds 8.9% and 8.2%.
     Both positions are read by one read only, so comparing the reads can't remove them.
   - Errors in the molecule, seen in both reads: about 1×10⁻³ per base. Most that reach
     0.5% of the reads at a position (63%) recur at the same position in other samples and
     runs: polymerase hotspots, almost all A→G and T→C.
   - Sample-specific molecule errors, which reach high shares only at low input density.
     Among those that reach a high share, damage (C→T, G→A) is 56–83% in BOH22's
     low-density samples and absent in HFS22.
   - Indel errors: 5–11×10⁻⁵ per base, nearly all in the molecule, about 90% in
     homopolymers. Homopolymer stutter grows steeply with run length (0.1% at 6 bases, 0.7%
     at 7, 4–8% at 8–9) and differs between runs (8.0% against 4.9% at the same T×8).
   - Chimeras: rare in two-strain mixtures (about 0.5 per mixture). In mixtures of three or
     more strains a real minor can be a mosaic of two more abundant alleles.
7. **It treats reads as independent evidence.** A reaction at 1,000 parasites/µL holds
   roughly 30–55 effective genomes per locus (a design-review estimate from the raw
   evidence, still to reproduce; from DADA2 calls we got 28, biased low by missed minors). Its reads carry about that many genomes' worth of information. One template error
   in an early PCR cycle reaches about 1/(2*N*) of the reads: a jackpot that a read-count
   test calls real.

## Requirements

**R1. Sensitivity without help from the plate.** A sample's calls come from its own reads,
models learned across runs, the run calibration, the sample's qPCR density, and the pinned
allele database. A 5% minor must be called whether or not another sample on the plate
carries it. R1 is measured with a neutral database prior. The baseline is DADA2 `pool=false`
1e-40: 26%, 42% and 42% recovery at 2%, 5% and 10% minor in two-strain lab mixtures.

**R2. Evidence on every call.** Each call carries its posterior probability, the error
expectation it beat, the priors that applied, and flags naming likely artifact mechanisms
(`chimera`, `stutter`, `damage`, `single_read_site`, `contamination`, `low_confidence`).
Calls are flagged, not removed.

**R3. Indels are first-class.** Differences are measured by alignment over the full
sequence, so an indel-only allele is tested like a SNP allele.

**R4. One haplotype per read pair.** The two reads of a pair are combined before calling.
Where they disagree, the disagreement is evidence of a sequencing error, not grounds to drop
the pair.

**R5. Non-overlapping amplicons are called consistently.** The allele is the pair of
segments, forward and reverse, with the unsequenced gap left out. It doesn't depend on read
length.

**R6. Evidence is capped by input genomes.** The caller takes each sample's qPCR density as
a required input and turns it into an expected number of input genomes per locus, *N*. Every
test models template sampling and PCR amplification, so the reads count as at most about *N*
independent observations. Where an allele at share *f* would have fewer than one expected
genome (*N·f* < 1), the caller reports the locus as unable to detect it, not as evidence of
absence.

**R7. Calls are reproducible from named inputs.** A sample's calls depend only on its own
level-1 evidence, its qPCR density, the run calibration, the locus error model and the
database snapshot. Called alone or inside a run of 384, with the same inputs, it gets the
same calls. Fitting the run calibration is a separate, explicit step
(`twain calibrate-run`). The contamination step is the one plate-aware step, and it only
adds flags.

**R8. Priors come from across runs, not from within one.** An allele database built from
every run we have sequenced supplies prior odds, and pseudo-pooling is dropped. Recurring
errors must not be able to build up odds in it.

**R9. No complexity of infection in the caller.** The caller decides each locus on its own,
given *N*, the damage rate and the database. It doesn't use clone structure or COI across
loci to decide which haplotypes are real. COI and clone proportions are estimated downstream
(moire, pfaser) from these calls, and using the same cross-locus signal in both places would
count it twice and make downstream estimates look more certain than they are. Downstream
tools get calibrated per-call evidence instead (R2), so they can model caller error.

**R10. Deterministic and fast.** Same input, same output, in any thread count. A NovaSeq run
of 384 samples should be called in minutes on one node.

**R11. Downstream compatibility.** The caller writes `dada2.clusters.txt` in the v1.0
layout, so `twain annotate` and v1.0 consumers keep working. The new evidence and flags go
in extra columns and side tables.

## Design overview

The caller is a layered store. Level 1 is what the reads say, written once. Everything else
is a fit over it, and each fit is versioned and pinned.

| Layer | Built from | Holds | Changes when |
|---|---|---|---|
| Level 1: evidence | one sample's demux store (pass 1) | haplotypes per locus with read support, which bases were read twice, read disagreements | pass 1 changes; then regenerated from the archived demux stores |
| Locus error model | level 1 of all accepted runs | per-locus, per-edit molecule error rates; stutter per repeat | refit as runs are accepted |
| Run calibration | level 1 of one run, shrunk toward the locus model | run-level rate scales, single-read error sites, amplification noise, contamination rate | `twain calibrate-run` |
| Sample | the sample's qPCR density and its own evidence | *N*, damage rate | every call |
| Population | the allele database | prior odds per haplotype | new snapshot |

```text
demux store ─► pass 1 ─► level 1 (immutable, per sample) ──┬─► calibrate-run ─► run calibration ─┐
                                                           │                                    │
                    locus error model (pinned) ────────────┼────────────────────────────────────┤
                    database snapshot (pinned) ────────────┤                                    │
                    qPCR density ──────────────────────────┴─► pass 2 (per sample) ◄────────────┘
                                                                     │
                                                                     ▼
                                                    calls ─► contamination flags (per run)
level 1 of accepted runs ─► locus error model fit, database build
```

Pass 2 never re-reads reads. It takes seconds per run and can be rerun whenever a pinned
input changes.

## Level 1: evidence from one sample

### Pass 1: haplotypes from read pairs

Built in `src/call.rs`. Per amplicon, the demux store holds a table of (forward unique,
reverse unique, count) and mean qualities per position for each unique. `twain demux` has
already stripped primers, trimmed read-through and 3′ quality, and dropped short and phiX pairs;
it keeps internal `N`s and applies no expected-error filter, so Pass 1 does both.

- **Overlap.** Each pair's reverse read is placed where it would end in an insert of the
  panel's length, so the overlap is decided per pair. That length is `insert_end − insert_start`
  from `amplicon_info` when the columns exist, otherwise the `--reference` record length. Pairs too short to
  overlap there are joined. (Without either, the sample's most common read pair sets
  the overlap for the whole locus, which misclassified low-depth loci and, at the AT-rich
  pfcrt-region loci, joined good pairs with garbage reverse reads into junk haplotypes.)
- **Merging.** Each read pair is placed at the reference overlap, shifted by up to ±40 bases
  for indels. Shifts beyond 8 bases need a 30-base overlap, because short overlaps at large
  shifts match by chance in AT-rich repeats. Pairs whose overlap disagrees at more than 20%
  of positions are dropped and counted (0.1–0.2% of pairs on ISGlobal).
- **Disagreements.** Where the reads disagree, one of them is wrong, so the molecule is one
  of 2^*k* candidate sequences. Each candidate is scored by the number of fully agreeing
  pairs that support it (plus 0.5) and by the probability, from both reads' qualities, that
  the chosen read is right and the other wrong. The best candidate wins. Quality alone picks
  the wrong base about 40% of the time.
- **Non-overlapping amplicons.** The haplotype is the forward read's first 100 bases, ten Ns
  and the reverse read's last 100 bases (R5); pairs with a shorter read are dropped.
- **Expected errors and `N`s.** After merging or joining, Pass 1 sums overlap-aware expected
  errors (`p₁·p₂/3` where the reads agree, `min(p₁, p₂)` where they disagree, single-read
  `p` elsewhere) and drops pairs above `--max-ee` (default 3.0). An `N` on one read inside the
  overlap is resolved from the other read; any other `N` drops the pair. Each drop has its own
  counter: `pairs_in = pairs_merged + pairs_joined + pairs_dropped_short +
  pairs_dropped_overlap + pairs_dropped_n + pairs_dropped_ee`.

### What level 1 holds

Write-once Parquet, partitioned by pass-1 version and run, queried with DuckDB. No server,
safe on the lab share.

| Table | One row per | Columns |
|---|---|---|
| `run` | run | run, pass-1 version, twain version, samples (platform, lab and date to come from a run sheet) |
| `locus` | sample × locus | expected insert length (`ref_len`), pairs in, merged, joined, dropped short, dropped for overlap disagreement, dropped for `N`, dropped for expected errors, haplotypes |
| `haplotype` | sample × locus × haplotype | rank, sequence, read pairs, pairs that needed disagreement resolution |
| `span` | haplotype × overlap interval | read pairs whose two reads both covered [ov_start, ov_end) of the haplotype; an empty interval is a joined pair |
| `disagreement` | haplotype × position × (forward base, reverse base, chosen base) | read pairs whose reads disagreed there, and which base pass 1 chose |

Implemented in `src/level1.rs` (partition `pass1=5`). `span` is what separates molecule errors
(a change inside the overlap was seen by both reads) from read errors (outside it, one read),
and what lets the run calibration find recurring single-read errors. `disagreement` gives the
read-error rate inside the overlap directly. Every haplotype is kept, singletons included;
links to parents are computed by the fits, not stored. qPCR density and sample type join from
a sample sheet when the fits run. A run's four benchmark runs take 8–71 MB.

## The error model

### Three stages

Reads at one locus in one sample come from a few true alleles through three stages, each
with its own error process.

```text
Sample s, locus l, true alleles h_1..h_K with shares w_1..w_K (free per locus; no clone structure)

1. Templates
   n_k ~ Poisson(N_s · w_k)                               N_s from qPCR (below)
   an allele with n_k = 0 is absent from the reaction: P = exp(-N_s · w_k)
   post-PCR share of allele k: proportional to n_k, times amplification noise Gamma(α, α)
   and a locus amplification bias

2. Molecule errors, from each allele k and each edit e
   damage, before PCR:        M_0 ~ Poisson(2 n_k δ_s,e)        each reaches ≈ p_k / (2 n_k)
   polymerase, PCR cycle c:   M_c ~ Poisson(2 n_k (1+η)^(c-1) μ_r,l,e)
                                                                each reaches ≈ p_k / (2 n_k (1+η)^c)
   cycles after c_max merge into a smooth background share ≈ (C - c_max) μ / (1+η)

3. Reads
   read-pair counts ~ Multinomial(R_s,l, molecule shares)
   plus read errors at rate ε_r,l,e, only at bases one read covers
```

For a candidate haplotype one edit from allele *k*, integrating out the early-cycle error
counts and the amplification noise gives a closed form: a mixture of *c*_max + 2 negative
binomials. Component *c* has weight 1 − exp(−λ_c), where λ_c is the expected number of error
molecules from cycle *c*, and mean *R*·(background + *p_k* / (2 *n_k* (1+η)^*c*)). The last
component is the background alone. For high-rate edits (long homopolymer stutter, λ_c ≳ 0.3)
it switches to a moment-matched negative binomial. Edits further away use products of
one-edit rates. Chimeras enter as a rate proportional to the product of their parents'
shares.

What the stages explain:

- **Jackpots.** The prototype's read-count negative binomial, with variance λ + φλ², turns
  into a Poisson when λ ≪ 1, so it cannot produce a one-template error at 2%. Here the 2%
  comes from component *c* = 1 at *N* ≈ 25.
- **Why damage matters more than its rate.** Damage happens before cycle 1, so every damage
  event is a full 1/(2*N*) jackpot. Per unit of mean rate it makes 25–30 times more
  high-share errors than polymerase errors (estimated). That fits damage being 11–15% of all
  molecule errors but most of the high-share ones in low-density samples.
- **Why single-read errors need their own rates.** They arise after PCR, so they never
  jackpot, but some are systematic at fixed positions. They are fitted per run and apply
  only where one read covers the base.

### Parameters by level

| Level | Parameter | Meaning |
|---|---|---|
| Global | *C*, η, α | PCR cycles, efficiency, amplification noise; from the protocol, then fitted to pure samples |
| Global | μ_class | prior molecule error rate per edit class (12 substitutions; stutter by repeat unit and length) |
| Global | κ_lab | input genomes per locus per parasite/µL, per lab protocol |
| Locus | μ_l,e | molecule error rate per locus and edit, fitted across runs, shrunk toward μ_class |
| Run | τ_r,class | run scale on the locus rates (stutter, A→G hotspots) |
| Run | ε_r,l,e | single-read error rate per site |
| Run | α_r, κ_r | amplification noise and density-to-*N* factor, when the run informs them |
| Run | contamination rate | from negatives and misplaced strain alleles; used only for flags |
| Sample | *N_s* | input genomes per locus: log *N_s* ~ Normal(log κ·density, σ_N²), refined from the sample's evidence |
| Sample | δ_s | damage rate on C→T and G→A, from the sample's excess of these changes |
| Population | ω_l,h | database prior odds per haplotype, capped |

### Fitting the rates

Locus and run rates are empirical-Bayes estimates, as in deepSNV and Shearwater: the
observed error count at an edit, summed over samples, plus a pseudo-count at the class rate,
divided by the parent's reads plus the pseudo-count. Real minors must stay out of the rates,
which is what broke the prototype:

- A haplotype that is the most abundant at its locus in any sample, or a major allele in the
  database, is never an error.
- Each allele present in a sample is a parent, not only the top one. Mixtures are fitted
  as well as pure samples.
- The parent floor is 50 reads, not 500, so low-depth loci get fitted rates. In
  ENV_MixtureCTRL several loci never reach 500 reads, fell back to class rates, and had their
  1.5–8% recurring errors called as alleles.
- A two-component fit across samples down-weights samples where an edit's share is an
  outlier. Errors recur at similar shares in most samples, while a real minor is absent from
  most samples and present at 2–10% in a few.
- Molecule rates are fitted from both-read evidence, and read rates from single-read
  evidence.

## Run calibration: `twain calibrate-run`

Fits the run-level parameters once per run and writes them to a pinned file, so pass 2 can
call each sample independently (R7).

**Inputs.** The run's level 1, the locus error model, the samples' qPCR densities and sample
types.

**Fits**, each shrunk toward the cross-run value so a run with little information stays
close to it:

1. Molecule error rate scales per class, for example stutter by homopolymer length.
2. Single-read error sites: positions where a single-read change recurs across the run's
   samples.
3. Amplification noise α, from pure or high-density samples.
4. The density-to-*N* factor, when the run has a density series or enough samples.
5. The run's contamination and index-hopping rate, from negatives and from strain alleles
   in samples that shouldn't carry them. This only feeds the contamination flags.

When a sample is called, its own contribution can be left out of the rates, so a real minor
never sets its own error rate.

**Output.** About one row per locus and edit, plus run-level scalars. Identified by a content
hash and recorded with the pass-1 version, the locus-model version and the samples used.
Stored in the run level of the store.

**Small runs.** A top-up of five samples, or a run with no pure or high-density samples, gets
a calibration close to the cross-run model and is reported as weakly fitted. A run can reuse
another run's calibration from the same flow cell.

**Controls.** Pure controls are the best source of error rates and are used for them. They
never contribute allele priors. Per-batch calibration within a run (plate, PCR batch) is
added only if residuals show batch effects.

## Pass 2: deciding what's real

### Per sample: *N* and damage

- ***N*.** The prior is the qPCR density × κ. In the ENV mixtures, the raw evidence gives
  about 32 genomes per locus at 1,000 parasites/µL, or 54 counting only minors of 5% or more
  (design-review estimate, to reproduce in M1c). The
  sample's own evidence refines it, mostly from how high its sample-specific errors reach.
  Reads alone identify *N* only up to about 50–70, so at 10,000/µL and above the qPCR prior
  carries the information. The reads may pull *N* down, for example after poor extraction,
  and a large gap from the prior is a QC flag.
- **Damage.** δ_s is the sample's excess of C→T and G→A one-edit errors over the run's
  other transitions.

### Per locus: stepwise Bayes factors

1. Haplotypes in order of reads; the most abundant is called.
2. Each candidate with at least *y*_min reads gets a Bayes factor: the probability of its
   count if it is a real allele (its share fitted) against the probability under the
   three-stage null from the called alleles. The prior odds are a neutral one-edit prior
   (about 600 single-SNP neighbours at a 200-base locus, so roughly 2×10⁻⁴), times the
   database odds.
3. A candidate is called when its posterior passes *P*_call. Shares are refit after each
   addition.
4. A backward pass re-tests each call given all the others and drops those that no longer
   pass, which fixes order effects of the greedy forward pass.

Each call records its posterior, the expected error reads, whether it passes with a neutral
database prior (`needs_prior`), and its flags.

### What separates a real minor from an error

Estimated Bayes factors for a haplotype at 2% of 1,000 reads, from the three-stage model with
assumed PCR constants (*C* = 30, η = 0.9, α = 8). These are illustrations until the constants
are fitted:

| Haplotype | log₁₀ BF, *N* = 40 (1,000/µL) | log₁₀ BF, *N* = 300 (10,000/µL) |
|---|---|---|
| one-SNP transversion in the overlap | +4.1 | +11.5 |
| A→G/T→C at a 0.5% hotspot | +1.5 | +2.1 |
| C→T/G→A in a damaged sample | +2.2 | +9.4 |
| one-SNP at a single-read base | +3.8 | +7.0 |
| two edits from the nearest allele | +8.8 | +19.5 |

Against prior odds of about 10⁻³·⁷ for a one-SNP neighbour:

- At 10,000/µL, *N* alone separates real 2% minors from errors by several orders of
  magnitude.
- At 1,000/µL, two-edit minors pass. A one-SNP minor at 2% is at the boundary. The
  database can settle it: restricting the alternatives to the alleles seen in the population
  adds about 2 log₁₀ units. Otherwise the call carries `low_confidence`. Under R9, clone
  structure is not used to settle it.
- Recurring hotspots stay hard at any density. The database's artifact evidence and the
  hotspot's fitted rate are what keep them out.

### Detectability

An allele at share *f* has *N·f* expected genomes at a locus, and is missing from the
reaction with probability exp(−*N·f*). The per-sample output gives the share below which a
locus can't detect an allele, so downstream tools can treat those loci as uninformative.

### Artifact flags

- **`chimera`.** The allele equals the left part of one called allele joined to the right
  part of another, both more abundant. In mixtures of three or more strains a real minor can
  be such a mosaic, so a hard filter cost 16 points of recovery in the 7-strain mixtures.
- **`stutter`.** One repeat unit from a more abundant allele, at a count consistent with the
  stutter rate.
- **`damage`.** One C→T or G→A from a more abundant allele, in a sample with a high damage
  rate.
- **`single_read_site`.** The edit is at a run-calibrated single-read error site.
- **`low_confidence`.** The posterior passed, but the call sits where real minors and
  one-template errors overlap, given *N*.

### Contamination (per run, optional)

Runs after every sample has been called, and only adds flags. An allele gets
`contamination` when it is a major allele in another sample on the plate and its share is
within what the run's contamination rate predicts. Lab-strain alleles in field samples are
checked first.

## The allele database

A versioned database of alleles per locus, built from every run we sequence, supplies the
haplotype prior (R8). It replaces pseudo-pooling: it knows the population's alleles rather
than the plate's, and a contaminant on today's plate gets no help from it.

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
labs where the allele was a major, and they are capped (ω_max) so a known allele can't pass
on 2–3 reads, the range of index hopping. Recurring artifacts get odds below 1. Lab-strain
alleles get no odds from control samples.

**Errors can't reinforce themselves.** Only calls that pass with a neutral prior count
toward an allele's odds. A call that needed the prior is stored but never raises them.

**Snapshots.** Calling reads one immutable snapshot, identified by a content hash, and
records it in the output.

### Running it centrally in a lab

The database is level 3 of the store: a fit over the level-1 evidence and the calls of
accepted runs.

```text
run ─► level 1 + calls ─► evidence bundle ─► lab bundle store ─► twain db build ─► snapshot
                                             (append-only)       (chosen bundles)     + manifest
```

- **Evidence bundle.** One file per run. Per locus and allele, the counts of calls that
  passed with a neutral prior, as major and as minor, and the artifact statistics. A header
  holds run metadata (lab, region, platform, date, panel and caller versions, snapshot used,
  which samples were controls). No sample identifiers. Named by the hash of its contents.
- **Bundle store.** A directory, for example on the lab share. Files are added, never
  edited. A run is withdrawn by adding a withdrawal record for its hash.
- **Acceptance.** A bundle joins the accepted set by a curator's decision or an automatic
  gate: clean negative controls, a low contamination rate, an accepted caller version.
- **`twain db build`.** Turns a list of bundles into one read-only snapshot plus a
  manifest. The same inputs always give the same snapshot. Leaving runs out for evaluation is
  a shorter list.

Write-once files suit the lab share: SQLite with several writers corrupts on NFS and CIFS,
and both share mounts are network storage. Several labs share by copying bundles, which hold
allele sequences and counts per run, nothing about samples.

**When the caller changes.** The archived demux stores are the source of truth. A change to
pass 1 regenerates level 1 and the bundles. A change to pass 2 alone reuses level 1.

**Bootstrapping.** The first snapshot comes from field runs called with a neutral prior,
starting with AE_RND3 and the other runs on the lab share. The lab-strain truth tables are
loaded with the `lab_strain` tag.

## Output

Implemented (`call --model`): `calls.tsv` (reads, share, log10 null tail, log10 prior odds,
`needs_prior`, dedicated numeric per-mechanism scores `expected_templates`, `chimera_score`,
`stutter_rate`, `damage_delta`, `single_read_ratio`, `crosstalk_p`, `plate_match_frac`, and
`;`-joined `flags`), `samples.tsv` (pairs, loci called, `prior_genomes`, fitted `genomes`,
damage, detection share 1/*N*), `candidates.tsv` (every haplotype tested), `flags.tsv` and
`contamination.tsv` (with `--contamination`). The design below is the original target; `posterior`
is not computed yet (a calibrated posterior gained little over the tail threshold, RESEARCH.md §7).

`dada2.clusters.txt` keeps the v1.0 columns. Added per call:

| Column | Meaning |
|---|---|
| `posterior` | probability that the haplotype is real |
| `log10_bf` | log₁₀ Bayes factor against the error null, before priors |
| `expected_error_reads` | reads expected as errors at this haplotype under the null |
| `share` | reads ÷ the sample's reads at the locus |
| `prior_log10_odds` | database prior (0 when neutral) |
| `needs_prior` | `true` if the call fails with a neutral prior |
| `flags` | `chimera`, `stutter`, `damage`, `single_read_site`, `contamination`, `low_confidence` |

A per-sample table gives *N* (qPCR prior and estimate), the damage rate, and the share below
which a locus can't detect an allele. A per-locus table gives each locus's detection limit
for the sample. Each output records the caller version, pass-1 version, locus-model version,
run calibration and database snapshot.

These are what downstream COI and phasing tools need to model caller error (R9): a
probability per call, and which loci could have seen a minor at all.

For non-overlapping amplicons the sequence column keeps the v1.0 N-joined form for
compatibility. The two segments are written to a separate column.

## As built (2026-11-30)

`twain call --model` implements most of the design; where it differs, the measurements
below decided it (details and every number in RESEARCH.md §7).

**Pass 1 / level 1** (`src/call.rs`, `src/level1.rs`, `pass1=5`). Overlap is decided
per locus by the majority of pairs; short pairs at an overlapping locus are dropped (joining
them made spacer haplotypes at ~1% on NextSeq 2000). Non-overlapping loci take fixed 100-base
primer-end segments joined by 10 Ns (R5). Each haplotype records its overlap spans and resolved
read disagreements. Pairs over `--max-ee` overlap-aware expected errors or with an unresolved
`N` are dropped in Pass 1, which replaced DADA2 `filterAndTrim`'s per-mate filter in `pass1=5`.
`call --from-level1` runs pass 2 on stored level 1.

**Run calibration** (`twain calibrate-run`, `call --calibration`, `src/pass2.rs`). Fits the
run-level class rates, run alleles, per-edit error pairs and sample recurrence counts into a
content-hashed TSV without sample identifiers. Passing `--calibration` (and optional `--sample`)
calls each sample independently with exact leave-one-out, bit-for-bit identical whether called
alone or inside the full run (R7).

**Pass 2** (`src/pass2.rs`):
- Error rates per (locus, parent allele, edit), empirical Bayes with leave-one-out, split by
  whether both reads or one saw the base. Alleles (top haplotype of some sample, ≥ 50 pairs)
  are never errors. Fitted per run inside `call`, or loaded from `calibrate-run`.
- Stage 2 jackpots for one- and two-edit children: early-cycle errors (and two errors on one
  lineage) reaching 1/(2T(1+η)^c) of the parent; damage as a cycle-0 jackpot with a per-sample
  rate. T = the sample's *N* × the parent's share. *N* is the same at every locus (deep loci
  amplify faster; they don't hold more genomes).
- *N* per sample: estimated from the sample's own A→G/T→C errors in [1%, 20%) (≥ 4 read pairs)
  using discrete Negative Binomial read sampling (`nb_upper`) at each parent's depth and
  site-specific rates, excluding positive-odds `--db` alleles, around a log-normal qPCR prior
  (κ × density, σ 0.7; uninformative empty tails fall back to the prior or conservative *N* = 2,
  and pure MLE uses a weak N(log 30, 2.5²) regulariser). This catches bottlenecked libraries
  that κ × density alone misses; clamping *N* to within ±3σ of the prior hurt clearly on the
  training runs.
- Calling: greedy by abundance, null tail < 10^−(5 − log10 prior odds). Per-call artifact flags
  (`chimera`, `stutter`, `damage`, `single_read_site`, `low_confidence`) and dedicated numeric
  scores (`expected_templates`, `chimera_score`, `stutter_rate`, `damage_delta`,
  `single_read_ratio`, `crosstalk_p`, `plate_match_frac`) are emitted in `calls.tsv` without
  removing calls. No backward pruning, no calibrated posterior yet.

**Allele database** (`src/db.rs`, `twain db-build`). Built from level 1, not calls: odds rise
only with major-allele evidence (≥ 20%, ≥ 50 pairs), fall for never-major haplotypes seen at
low share in ≥ 3 samples. A field-only snapshot (AAD1017ZANZ for NICD; AE_RND3 for AAD1017ZANZ;
controls left out) is the prior for every scored run.

**What didn't work, and why it's not in:** a uniform per-sample error scale (no effect);
estimating *N* without site rates (misses hotspot jackpots); heavier amplification noise
(α 2) and κ 0.04 (cost recovery); stronger database penalties (the remaining artifacts sit far
below any reasonable prior).

**Results.** Training runs, at matched or lower false-allele rates, beat DADA2 `pool=false`
everywhere and approach DADA2 with pseudo-pooling at 10,000/µL (81/96/90% recovery at 2/5/10%
with 2 false alleles per mixture, against 89/94/89% with 5; ISGlobal 44/68/81% SNP, 78% indel,
67% joined, 16 false/mixture). On the held-out NICD run (never tuned on):

| | W2 2% recovery, 10 / 100 / 1K / 10K per µL | false alleles per mixture | per pure 3D7 sample, 10 / 100 / 1K / 10K |
|---|---|---|---|
| DADA2 default | 18 / 86 / 99 / 97% | 10.5 / 73 / 64 / 43 | 31 / 59 / 35 / 60 |
| twain `--model` | 16 / 74 / 95 / 97% | 14.5 / 3 / 1 / 3 | 12 / 7 / 1 / 0 |

Matches DADA2's sensitivity to a 2% minor at 10K/µL without the plate, with 14–64× fewer false
alleles at 100–10K/µL. On held-out AAD1017ZANZ (653-sample field plate): 10/µL 1/0/19/34% (2/0
novel/other vs DADA2 6/3), 100/µL 13/22/44/62% (9/1 vs 14/4), 1K/µL 63/76/93/98% (10/0 vs 10/5),
field median 234 calls/sample, negative calls 464 vs 844. Weak spots: 1–10/µL samples, ENV at
1,000/µL (DADA2's plate oracle still recovers more), and water negatives (contamination, M5).

## Plan

| Step | Delivers | Done when |
|---|---|---|
| M0 | `twain call` skeleton; CoreHPC benchmark environment | done |
| M1a | Pass-1 fixes: indels up to 40 bases, disagreement resolution, fixed scorers | done; indel-locus recovery 38% → 76% at placeholder thresholds |
| M1b | Level-1 writer (`src/level1.rs`, `call --level1-dir`): overlap from the panel reference, per-haplotype overlap spans and resolved disagreements, Parquet tables | done; 99.2–99.98% of reads in identical haplotypes, placeholder scores unchanged; the NextSeq hotspots are correctly read-once |
| M1c | Fit the three-stage constants (*C*, η, α, κ) on pure samples and the density series | partly: *N* ≈ 10–20 at 100/µL from pure 3D7; η not identifiable; κ per protocol (culture ≈ 0.15, DBS ≈ 0.03); α kept at 8 |
| M1d | Error model and pass 2 with jackpots, *N* and damage, in Rust | done (`call --model`, `calibrate-run` + `--calibration`, R7 batch invariance verified bit-for-bit); backward pruning still optional |
| M2 | Detectability and flags (`chimera`, `stutter`, `damage`, `single_read_site`, `low_confidence`) | done: flags 63–73% of novel false alleles on ENV/SEQ/BOH22 (39% on HFS22, where 33/48 unflagged are joined loci); `N_prior` (κ × density) explains 100% of 1–2% misses at 1,000/µL (`exp(-Nf)` matches observed misses to < 1 allele) |
| M3 | Allele database | first version done (`db-build`, `call --db`): +12–14 points of 2–5% recovery at 1,000/µL with flat false alleles |
| M4 | Non-overlapping amplicons (R5) | done (level 1 v3): fixed 100-base segments; 3D7 gets the same allele in BOH22 and HFS22 at 6/6 joined loci (DADA2 1/6); joined-locus recovery 75 → 65% |
| M5 | Contamination step | first version (`call --contamination`): cross_talk flags 53–57% of negative calls with ≤ 2% of real minors flagged; well-level contamination (≥ 10% share) not flagged; plate matching opt-in for field plates |
| M6 | Hold-out evaluation | done: NICD (database from AAD1017ZANZ) and AAD1017ZANZ (database from AE_RND3) both scored on level 1 v3 |

The database comes after M1–M2 on purpose: its evidence must come from calls that didn't
need it.

## Constants that remain

| Constant | Meaning | Set from |
|---|---|---|
| κ_lab | input genomes per locus per parasite/µL | control series at two or more densities |
| *C*, η, α | PCR cycles, efficiency, amplification noise | protocol, then pure-sample error tails |
| σ_N | spread of *N* around the qPCR prior | control mixtures |
| pseudo-count | strength of shrinkage toward class rates | cross-validation on training runs |
| ω_max | cap on database prior odds | index-hopping range; blank controls |
| *P*_call, *y*_min | posterior threshold, minimum reads | training-run ROC and blank controls |
| *c*_max | early cycles modelled as jackpots | numerical; results stop changing at 4 |

## Open questions

1. **Per-locus capture.** Answered: *N* is flat across relative locus depth on the ENV density
   pairs, so low-depth loci amplify less efficiently rather than capturing fewer genomes.
2. **Stutter beyond homopolymers.** Stutter in repeats with longer units was small where
   measured (≤ 0.02% for 3-base units). The GAT repeat at `Pf3D7_06_v3-0176138` still needs a
   check.
3. **Quality scores at single-read bases.** Are binned NextSeq and NovaSeq qualities worth
   using there, on top of run-calibrated site rates? M1d compares both.
4. **Calibrating density to *N* across labs.** Does κ hold across labs and punch sizes? Each
   protocol needs control mixtures at two densities to fit it.
5. **Masking.** v1.0 masks tandem repeats and homopolymers of ≥ 5 bases after calling. That
   hides stutter but also real variation (14 targets lose more than 0.1 heterozygosity).
   Stutter is negligible below 6 bases, so masking could be dropped there and replaced by the
   stutter model above.
6. **Minimum read floor.** Blank 3 in ENV_MixtureCTRL has a 101-read call. Bench
   contamination or index hopping? The contamination step should answer this.
7. **Flagged calls downstream.** Do moire, pfaser and the lab's other tools want flagged
   calls kept with flags, removed, or both outputs?
8. **Database scope.** Should prior odds come from runs in the same region only?
9. **Sharing the database.** Collaborators' runs (ISGlobal, NICD) would broaden it, which
   needs agreement on what leaves each lab.

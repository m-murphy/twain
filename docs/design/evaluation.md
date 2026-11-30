# Caller evaluation

Status: draft, 2026-11-29. How the new caller ([caller.md](caller.md)) is judged, on which
data, and against which baselines.

## Rules

1. **Train and test on different runs.** Thresholds and model choices are tuned only on the
   training runs. The test runs are scored once per milestone and never used to pick a
   parameter. Every run we've looked at so far has had its own failure mode: damage in BOH22,
   failed samples in ENV_MixtureCTRL. A caller tuned on all runs would learn those runs.
2. **Report every run separately.** Pooled numbers hide the run effects, which are larger
   than the setting effects. BOH22 and HFS22 differ more at 1% minor (23–25% against 78–98%
   recovery) than any DADA2 setting does.
3. **Score against truth that doesn't come from the caller under test.** Strain alleles come
   from the paper's truth table (`bench/truth/paper_truth_D1.csv`) where it covers the
   locus. Elsewhere they come from pure-strain samples called with DADA2 `pool=false`
   1e-120, the method the paper used.
4. **Check QC first.** Samples with < 10,000 reads at the scored pool, or whose observed
   strain shares contradict their label by more than 25 points, are excluded and listed. The
   exclusion list is decided once, on DADA2 default calls, and applied to every caller.
5. **No run sees itself in the allele database.** A database snapshot used to score a run is
   built without that run. For test runs it is built from training runs and field runs only.
   For training runs it is built leaving the scored run out. Lab mixtures add one more
   rule: the snapshot carries no evidence from any control sample, so lab-strain alleles get
   neutral odds. Otherwise the database becomes pseudo-pooling's oracle again.
6. **Score every caller with a neutral prior first.** That number is R1. The database's
   contribution is the difference, reported with how many recovered alleles and how many
   false alleles had `needs_prior = true`.
7. **Fit shared inputs on training runs only.** The locus error model and the factor that
   turns qPCR density into input genomes are fitted on training runs, like any threshold.
8. **Compare against baselines from the same platform.** DADA2 1.28 gives slightly different
   calls on Linux x86 (CoreHPC) and macOS arm64: 3 of 17,158 calls on SEQ_051520_SA. On one
   platform it is deterministic across core counts. `teaparty call` is identical on both.

## Data

| Set | Role | Runs | What it tests |
|---|---|---|---|
| ISGlobal | train | BOH22, HFS22 (NextSeq) | 2-strain at 1–99%, low template (BOH22), damage, run-to-run differences |
| ENV coded mixtures | train | ENV_MixtureCTRL, SEQ_051520_SA (MiSeq) | 2-, 3- and 7-strain mixtures, unrelated strains, blank DBS |
| In-silico pairs | train | AE_RND3 read pairs mixed at 0.5–20% (NovaSeq) | field-sample noise, depth, known truth by construction |
| AAD1017ZANZ | test | 67 coded mixtures plus field samples and water negatives | a real field plate: mixtures without a plate-wide oracle |
| Field runs for the database | database only | AE_RND3 and other field runs on the lab share | builds snapshots; never scored |
| NICD 230131_VH00728 | test | DS4-DC2 series from 10 to 10,000 parasites/µL | another lab, parasite density |
| MedGenome `mixedctrl` | test | NovaSeq, same chemistry as AE_RND3 | the production chemistry; composition still unknown |

AAD1017ZANZ is the closest to real use: 67 mixtures among 654 samples, most of them field
samples. Pseudo-pooling still sees each lab strain in other mixtures on that plate, so DADA2
default keeps part of its oracle there. The fair comparisons are the `pool=false` baselines,
and false alleles in the field samples. It is 47 GB, so it runs on CoreHPC.

## Field data without truth

Most of the model is fitted from field runs, which have no truth: error rates (errors sit one
edit from a parent at a share proportional to it, in most samples, and never lead), single-read
error sites, per-sample damage, and the qPCR-to-*N* relation (thousands of samples across
densities). Truth is needed only to calibrate thresholds and check that posteriors mean what
they say. Plan:

1. Write level 1 for the field runs on the lab share (CoreHPC job, `--level1-dir`), holding
   out runs for evaluation.
2. Fit the locus error model from field runs alone, and compare with the rates fitted from
   controls. Agreement means field data can replace controls for error rates.
3. Calibrate posteriors on in-silico mixtures of field samples (`bench/pairs`): truth by
   construction, with field noise, per platform and density.
4. Truth-free checks at scale: predicted vs observed error shares in samples that look
   single-strain; replicate and rerun concordance; depth subsampling; lone extra alleles in
   samples that are single-strain at nearly every locus (an evaluation signal only, never used
   in calling, R9); negatives; database odds that climb without major evidence.

## Baselines

Every report includes these, run on the same demux stores:

- **DADA2 default**: v1.0 settings, `pool = pseudo`, OMEGA_A 1e-120. What users run today.
- **DADA2 `pool=false` 1e-40**: DADA2's own default without help from the plate. R1's
  baseline.
- **DADA2 `pool=false` 1e-120**: the setting the paper used to build truth.

## Metrics

Recovery is counted only at loci where the sample's major allele is called. Major-allele
dropouts are reported separately.

| Metric | Split by | Notes |
|---|---|---|
| Minor-allele recovery | run, number of strains, minor fraction (≤1, 2, 5, 10, 15–30, ≥40%), variant kind (SNP, indel-only, non-overlapping) | the main sensitivity measure |
| Novel false alleles per mixture | run, number of strains, density; all, and ≥1% share | alleles that belong to no strain |
| Other-strain alleles per mixture | run | contamination; scored apart from novel alleles |
| False alleles by flag | flag | how much of the noise each artifact flag explains |
| Misses by detectability | run, density, minor fraction | missed minors split into undetectable (expected minor genomes at the locus below 1, given *N*) and detectable; only detectable misses count against the caller |
| *N* estimates | sample | qPCR prior against the estimate from the reads; the gap is a QC signal |
| Negative controls | run | calls, reads, largest call; unflagged calls should be zero |
| Batch invariance | run | each sample called alone and in its run, with the same snapshot; differing calls should be zero outside the contamination step |
| Database contribution | run, minor fraction | recovery and false alleles with a neutral prior vs with the snapshot; calls with `needs_prior = true` split into true and false |
| Database self-reinforcement | snapshot | rebuild the database run by run in date order; count false alleles whose odds rise over time (should be zero) |
| Same-strain consistency | strain, run pair | the same strain should get the same allele in every run (fails for v1.0 at non-overlapping loci) |
| Runtime | run | wall time and peak memory on CoreHPC, 6 cores |

## Targets for M1

These are proposals, to be settled before M1 is scored. They apply to loci with at least
1,000 reads, without priors, on the training runs:

| Minor fraction | DADA2 `pool=false` 1e-40 (2-strain ENV) | Target |
|---|---|---|
| 2% | 26% | ≥ 60% |
| 5% | 42% | ≥ 85% |
| 10% | 42% | ≥ 95% |

The novel false alleles at ≥1% share must not exceed DADA2 default's median per mixture (1.5–4
on ENV, 6 on ISGlobal). BOH22 is reported but not held to the 2% target. Its missed minors
have zero raw reads at 46–58 loci per sample, so no caller can call them.

## Where things live

| What | Path |
|---|---|
| Truth tables and mixture key | `bench/truth/` |
| ISGlobal scoring | `bench/isglobal/compare_settings.py` |
| Coded-mixture scoring | `bench/envmix/score_envmix.py` |
| In-silico pairs | `bench/pairs/` |
| Settings reruns on existing demux stores | `bench/run_settings.sh` |
| Results so far | `docs/RESEARCH.md` §2, §4, §5 |

## Still to build

1. qPCR densities where we can get them. The ENV mixtures and the pure ISGlobal samples carry
   density in their names. They fit the density-to-*N* calibration and test the qPCR prior.
   The ISGlobal mixtures (`Lowdil1_10`) and the AE_RND3 field samples have no density yet.
   They are scored with *N* estimated from the reads alone, which tests that fallback.
   Production runs always have qPCR.
2. A database builder that can leave chosen runs out, so rule 5 is automatic rather than
   something to remember.
3. A common runner. Each set has its own scoring script. M0 should give them one entry point
   that takes a caller and a set of runs and writes one report.
4. The batch-invariance check: call one sample alone and compare with its in-run calls.
5. Variant-kind splits in the ENV scorer. ISGlobal already splits SNP, indel-only and
   non-overlapping loci.
6. Truth beyond D1. The paper truth covers D1 only. Strain alleles in pools R1 and R2 come from pure
   samples, so they inherit DADA2's blind spots.

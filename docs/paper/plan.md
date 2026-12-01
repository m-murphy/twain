# `twain` Manuscript Plan

Status: active working blueprint (2026-11-30).  
Target workflow: **bioRxiv preprint first**, formatted as an Intro → Results → Discussion → Methods manuscript (~4,500 words main text, 6 main figures, 2 main tables) that translates cleanly to:
1. ***Nature Methods*** (trim main text to ~3,500 words, shift 1–2 secondary panels to Extended Data; requires strong cross-domain generality beyond malaria),
2. ***Genome Biology*** or ***Genome Research*** (near drop-in from the preprint; natural fit for empirical error dissection + mechanistic modeling + strict hold-out validation), or
3. ***Nucleic Acids Research (NAR) — Methods*** (reorder Methods before Results).

---

## 1. Working Title & Core Thesis

### Title candidates
- *`twain`: Paired-end amplicon haplotype calling with a physical error model*
- *Physical error modeling and paired-read resolution for batch-invariant amplicon haplotype calling*

### Core thesis
Standard amplicon denoisers (e.g., DADA2) were built for high-diversity 16S surveys: they denoise forward and reverse reads separately, assume reads are independent of input template copy number, evaluate only substitution distances, and borrow sensitivity from the rest of the sequencing plate via pseudo-pooling. On low-input multiplexed panels where minority haplotypes at 1–10% matter, these assumptions break down—plate-dependent pseudo-pooling acts as an oracle that amplifies cross-sample contamination, while early-cycle PCR jackpots, pre-PCR DNA damage, homopolymer stutter, and single-read sequencing hotspots dominate false calls.

`twain` (**Two-read Amplicon Inference**) resolves paired-read overlaps *before* calling to separate molecule errors from single-read sequencing errors, models the three-stage physical generative process (template sampling capped by input genomes $N$, cycle-indexed PCR jackpots / pre-PCR damage / stutter, and single-read systematic sites), treats indels as first-class edits, and replaces within-plate pseudo-pooling with pinned batch-invariant run calibration and cross-run population priors—all in a single deterministic Rust binary backed by a write-once Level-1 Parquet store.

---

## 2. Section-by-Section Outline

### Abstract (~175 words)
1. **Gap:** Paired-end multiplexed amplicon sequencing underpins pathogen surveillance, viral quasispecies profiling, and low-biomass microbiome studies, yet existing callers ignore paired-read error information before calling, miss indel-only variants, fail to bound evidence by input templates, and couple sample calls to batch composition.
2. **Method:** Introduce `twain` — pre-calling paired-read overlap resolution, 3-stage physical error model (templates, early-cycle PCR jackpots + pre-PCR damage + homopolymer stutter, single-read error sites), cross-run allele priors, pinned batch-invariant run calibration, per-call mechanism flags, and Rust/Parquet implementation.
3. **Headline results:**
   - Strict multi-lab malaria hold-outs (untuned): on NICD NextSeq 2000, matches DADA2 pseudo-pooling sensitivity at 1K–10K parasites/µL (95–97% vs. 97–99% for 2% minors) with **14–64× fewer novel false alleles** (1–3 vs. 43–64 per mixture; 0–1 vs. 35–60 in pure 3D7). On the 653-sample Zanzibar field plate (`AAD1017ZANZ`), matches minor recovery at 100–1K/µL with half the novel false alleles at 10 & 1K/µL and near-zero other-strain contamination (0–1 vs. 3–5).
   - Outperforms DADA2 `pool=false`, SeekDeep, and VSEARCH UNOISE on sensitivity/specificity trade-offs across densities and variant classes (including indels and non-overlapping amplicons).
   - Cross-domain generality on low-biomass 16S dilutions (Karstens et al., `SRP155048`), qPCR-quantified Zika multiplexed amplicon mixtures (Grubaugh et al., `PRJNA438514`), and Callahan et al. 2016 mocks (`ERR777695`, `SRR2990088`).
   - Bit-for-bit batch-invariant and cross-platform identical; 17×–40× faster than existing pipelines.

### 1. Introduction (~4 paragraphs)
1. Multiplexed paired-end amplicon sequencing (microhaplotypes) in infectious disease surveillance (*P. falciparum* MAD4HatTeR, COI, relatedness, drug resistance), viral intrahost diversity, and low-biomass microbial profiling—why 1–10% minor haplotypes are the critical regime, where a false call at 2% is as damaging as a missed clone.
2. Structural failure modes of current amplicon callers (DADA2, SeekDeep, UNOISE/VSEARCH): separate R1/R2 denoising discards paired-read error evidence; read-independence mistakes early-cycle PCR jackpots and pre-PCR damage for real clones; substitution-only metrics miss indel alleles; within-plate pooling creates a batch-dependent oracle that carries cross-talk.
3. Why wet-lab UMIs/duplex sequencing don't eliminate the need: most deployed surveillance panels lack UMIs, yet routinely measure input density (qPCR) and sequence overlapping pairs across multi-sample plates.
4. Summary of `twain`: architecture, physical error model, batch-invariant calibration, cross-run priors, mechanism flags, and drop-in compatibility.

### 2. Results

#### 2.1. Empirical anatomy of errors in paired-end multiplexed amplicons
*Data sources:* [`docs/RESEARCH.md`](../RESEARCH.md) §2–6 (`isglobal`, `envmix`, pure 3D7 controls).
- **Mate-pair overlap separation:** Comparing R1 vs. R2 in the overlap eliminates ~2/3 of substitution errors outright; remaining single-read errors (~$2\times10^{-3}$/base) include reproducible NextSeq hotspots reaching 8.5–9.2% at read-once positions.
- **Molecule error taxonomy:** Both-read errors (~$1\times10^{-3}$/base) decompose into: (i) recurring polymerase hotspots (~63% of $\ge 0.5\%$ molecule errors, predominantly A→G/T→C), (ii) run-length-dependent homopolymer stutter (0% at $\le 5$ bp, 0.1% at 6 bp, 0.7% at 7 bp, 4–8% at 8–9 bp, varying across runs), and (iii) sample-specific low-density jackpots dominated by pre-PCR DNA damage (C→T/G→A = 56–83% of high-share errors in BOH22).
- **DADA2 failure modes measured directly:**
  - *Pseudo-pooling oracle & contamination:* `pool=false` 1e-40 recovers only 26/42/42% of 2/5/10% ENV minors; `pool=pseudo` jumps to 66/81/81% by borrowing from other mixtures on the control plate, simultaneously calling median 2–4 contaminant alleles per mixture (up to 56) and up to 97 calls in blank DBS controls.
  - *Indel blindness:* 66% recovery on ISGlobal indel-only minors (0/24 at `Pf3D7_08_v3-1375056`).
  - *Non-overlapping instability:* N-joined sequences vary with read length/trimming across runs (3D7 matches at only 1/6 joined loci between BOH22 and HFS22).
- **→ Figure 1.**

#### 2.2. Overview of `twain` and the three-stage physical error model
*Data sources:* [`docs/design/caller.md`](../design/caller.md).
- **Layered immutable store:** Pass 1 merges read pairs (reference-guided overlap, ±40 bp indel shifts, agreeing-pair disagreement resolution, fixed 100 bp + 10N canonical form for non-overlapping loci) into write-once Level-1 Parquet (8–73 MB/run, 60–150× smaller than FASTQ).
- **Three-stage generative error model:**
  1. *Templates:* $n_k \sim \text{Poisson}(N_s w_k)$ with Gamma amplification noise; per-sample $N_s$ estimated from the sample's discrete NB A→G/T→C error tail anchored to a log-normal qPCR prior ($\kappa \cdot \text{density}$), protecting against genuine library bottlenecks.
  2. *Molecule errors:* Pre-PCR damage as cycle-0 jackpots ($\sim 1/(2T)$); early-cycle polymerase errors as cycle-$c$ negative-binomial mixture jackpots ($\sim 1/(2T(1+\eta)^c)$) + two-error lineages; run-length homopolymer stutter.
  3. *Reads:* Multinomial/NB sampling plus run-calibrated single-read error rates applied only outside the overlap.
- **Batch-invariant calibration & cross-run priors:** `calibrate-run` emits a content-hashed, sample-ID-free calibration TSV enabling exact leave-one-out calling (`--calibration`), bit-for-bit identical whether a sample is called alone or in a full plate (R7). `db-build` computes cross-run priors from *other* field runs using major-allele evidence only (preventing self-reinforcement).
- **Decoupled design (R9) & mechanism flags (R2):** No cross-locus COI inference inside the caller; every minor call emits numeric evidence scores and mechanism flags (`chimera`, `stutter`, `damage`, `single_read_site`, `low_confidence`, `cross_talk`) without silent deletion.
- **→ Figure 2.**

#### 2.3. Component ablations, variant classes, and detectability on training runs
*Data sources:* [`docs/RESEARCH.md`](../RESEARCH.md) §7 (ISGlobal BOH22/HFS22, ENV `ENV_MixtureCTRL` & `SEQ_051520_SA`), plus new SeekDeep & VSEARCH UNOISE runs.
- **Stepwise ablation:** Separate single-read vs. both-read rates → flat $N$ jackpots + two-error lineages → pre-PCR damage → discrete NB site-rate $\hat{N}$ → cross-run field database (`--db`). Sweep curves comparing sensitivity vs. median novel false alleles per mixture.
- **Variant-class gains:** Indel-only minor recovery on ISGlobal (66% DADA2 → 78% `twain`); cross-run allele identity at non-overlapping loci (1/6 DADA2 → 6/6 `twain`, with honest reporting of the 75% → 67% joined-locus sensitivity trade-off from fixed 100-bp segments).
- **Detectability calibration:** $N_{\text{prior}} = \kappa \cdot \text{density}$ predicts Poisson template dropouts $\sum \exp(-N f)$ to within **< 1 allele** (240.0 vs. 241 misses at 1%; 176.2 vs. 177 at 2% in 1,000/µL ENV mixtures)—separating "absent" from "undetectable."
- **WSAF quantification accuracy:** Reproduce MAD4HatTeR Fig. 4E & Heterozygome Fig. 3D via [`bench/score_wsaf.py`](../../bench/score_wsaf.py).
- **→ Figure 3.**

#### 2.4. Held-out multi-lab malaria validation (untuned) vs. DADA2, SeekDeep, and UNOISE
*Data sources:* [`docs/RESEARCH.md`](../RESEARCH.md) §7 (`NICD 230131_VH00728`, `AAD1017ZANZ`), plus new SeekDeep & VSEARCH UNOISE runs on identical inputs.
- **Strict Rules 1 & 5:** Zero parameter retuning; field-only cross-run databases with all controls excluded (`AAD1017ZANZ` field → NICD; `AE_RND3` field → `AAD1017ZANZ`).
- **NICD NextSeq 2000 (10–10,000/µL, W2 2% in D10 + pure 3D7):**
  - Recovery 16/74/95/97% vs. DADA2 default 18/86/99/97%, with **14–64× fewer novel false alleles** at 100–10K/µL (3/1/3 vs. 73/64/43) and 7/1/0 vs. 59/35/60 in pure 3D7.
  - Head-to-head comparison against DADA2 `pool=false`, SeekDeep, and VSEARCH UNOISE.
- **AAD1017ZANZ (653-sample field plate with 63 embedded coded mixtures at 10/100/1,000/µL + water negatives):**
  - Matches DADA2 sensitivity at 100–1K/µL (13/22/44/62% and 63/76/93/98%), with fewer novel alleles at 10–100/µL (2 vs. 6; 9 vs. 14) and near-zero other-strain contamination (0–1 vs. 3–5 per mixture); negative-control calls cut nearly in half (464 vs. 844).
- **→ Figure 4 & Table 1.**

#### 2.5. Cross-domain generality: low-biomass 16S, viral amplicons, and deep mock communities
*Data sources:* New benchmarks + [`bench/dada2_paper/`](../../bench/dada2_paper/README.md).
- **Low-biomass 16S serial dilution — Karstens et al. (2019, `SRP155048`):** ZymoBIOMICS 8-strain mock across 8 dilutions + negatives on MiSeq. Evaluates false-positive suppression, template-limited $\hat{N}$ tracking across biomass dilutions, and `--contamination` cross-talk flagging vs. DADA2, SeekDeep, and UNOISE.
- **Multiplexed viral amplicons with qPCR input — Grubaugh et al. (2019, `PRJNA438514`):** Tiled Zika strain mixtures (1–50% minor, varying qPCR copy numbers, replicates) on MiSeq. Evaluates minor haplotype recovery, false positives, and WSAF accuracy vs. DADA2, SeekDeep, and UNOISE.
- **Deep single-sample 16S boundary test — Callahan et al. (2016) Balanced (`ERR777695`) & Extreme (`SRR2990088`):** Full BLAST/nt scoring of all unblasted calls; highlights high dynamic-range recovery (55/55 Balanced; 25/27 Extreme down to $10^{-5}$ vs. DADA2 21/27) and transparently documents the boundary regime where single-sample 500k-read depth lacks multi-sample site calibration (e.g., low-share 0.02–0.05% homopolymer indels at 100k-read parents).
- **→ Figure 5.**

#### 2.6. Mechanism flags, contamination QC, field-plate epidemiological impact, and performance
*Data sources:* `AAD1017ZANZ` (559 Zanzibar field samples), [`bench/eval_m2.py`](../../bench/eval_m2.py), [`bench/eval_flags.py`](../../bench/eval_flags.py), [`bench/check_batch_invariance.sh`](../../bench/check_batch_invariance.sh), runtime benchmarks.
- **Mechanism flags:** Capture 68–79% of remaining novel false alleles on held-out runs vs. 17–32% of real minors.
- **Contamination QC (`--contamination`):** Cross-talk fitted from negatives flags 53–57% of negative calls with $\le 2\%$ of real minors flagged; `--plate-match` separates suspected cross-well contamination from clonal relatedness on the Zanzibar field plate.
- **Zanzibar field-plate downstream vignette (DADA2 Fig. 2 equivalent):** Compare `twain` vs. DADA2 on the 559 Zanzibar field samples—downstream COI / polyclonality (`moire` or multi-locus allele counts), drug-resistance allele prevalence, and library bottleneck discovery via the qPCR-vs-fitted $\hat{N}$ diagnostic.
- **Batch invariance & computational performance:** Bit-for-bit identical calls solo vs. full plate (0 diffs) and across macOS arm64 vs. Linux x86_64 (vs. 3/17,158 platform diffs in DADA2); 17× faster pre/postprocessing; 653-sample Zanzibar plate called in 134 s from Level 1 on a laptop; optional WebAssembly/TypeScript build (`twain-wasm` / `ts/`) for local-first browser inspection.
- **→ Figure 6 & Table 2.**

### 3. Discussion (~4–5 paragraphs)
1. Separating physical error stages (template → early PCR/damage → late PCR → read) turns calling from threshold tuning into mechanistic inference and resolves sensitivity vs. batch independence.
2. Positioning against the landscape: DADA2 (`dada2-rs`), SeekDeep, UNOISE3, AmpliCI/DAUMI, Shearwater/deepSNV, Mutect2/iDES, FDSTools—why non-UMI panels need a physical model rather than UMI collapsing or within-plate pooling.
3. Why caller and downstream genetic inference (COI, IBD/relatedness) should stay decoupled (R9), connected by calibrated per-call evidence and mechanism flags.
4. Honest limitations: 1–10/µL Poisson template floor (reported via $1/N$ detectability), non-overlapping gap trade-off, ~0.6–1.5% residual error ceiling saturating read-based $\hat{N}$, lab-specific $\kappa$ calibration, and cross-lab database governance.
5. Broader applicability to any non-UMI paired-end multiplexed amplicon workflow.

### 4. Methods
1. Pass 1 & Level-1 Parquet schema (`demux`, reference-guided overlap merging, disagreement resolution, fixed-segment non-overlapping alleles).
2. Three-stage physical error model (full mathematical specification: template sampling, cycle-0 damage, cycle-$c$ NB mixture jackpots, two-error lineages, homopolymer stutter, single-read error rates).
3. Parameter estimation (`calibrate-run` empirical-Bayes shrinkage + exact leave-one-out, discrete NB per-sample $\hat{N}$ and $\hat{\delta}$, `db-build` anti-self-reinforcement priors).
4. Calling rule, mechanism flags & numeric scores, detectability, and plate-level contamination model (`--contamination`).
5. Benchmark datasets, truth construction, QC exclusions, baseline commands/versions, and strict train/hold-out evaluation rules ([`docs/design/evaluation.md`](../design/evaluation.md)).
6. Software architecture, determinism, and data/code availability.

---

## 3. Figure & Table Blueprint

| Asset | Panels / Columns | Source Data & Scripts |
|---|---|---|
| **Fig. 1** | **A** Overlap vs. single-read error spectrum (pure 3D7); **B** Homopolymer stutter vs. run length (BOH22 vs. HFS22); **C** Low-density C→T/G→A damage & jackpot regime; **D** DADA2 `pool=false` vs. `pool=pseudo` recovery & contamination | `bench/errors/`, `bench/isglobal/`, `bench/envmix/` |
| **Fig. 2** | **A** Layered store & batch-invariant workflow (`demux` → Level-1 Parquet → `calibrate-run` / `db-build` → `call` → `annotate`); **B** Three-stage physical model schematic (cycle-0 damage vs. cycle-$c$ jackpots vs. single-read errors in share × overlap space) | Design diagram + illustrative locus from Level-1 Parquet |
| **Fig. 3** | **A** Threshold-sweep sensitivity vs. novel false alleles across ablations (ENV 1K & 10K, ISGlobal); **B** Recovery by variant type (SNP, indel-only, non-overlapping) + cross-run joined-allele identity; **C** Predicted vs. observed Poisson template dropouts ($\sum \exp(-Nf)$); **D** WSAF accuracy (expected vs. observed) | `bench/sweep_table.py`, `bench/eval_m2.py`, `bench/score_wsaf.py` |
| **Fig. 4** | **A** Held-out NICD NextSeq 2000: W2 2% recovery across 10–10K/µL (DADA2 pseudo/false, SeekDeep, UNOISE, `twain`); **B** NICD novel false alleles in mixtures & pure 3D7; **C** Held-out `AAD1017ZANZ` embedded mixtures recovery & novel/other-strain false alleles across 10–1K/µL | `bench/nicd/`, `bench/aad/`, + new SeekDeep/UNOISE runners |
| **Fig. 5** | **A** Karstens (`SRP155048`) low-biomass 16S serial dilution: precision/recall, fitted $\hat{N}$ vs. dilution, & contamination flagging; **B** Grubaugh (`PRJNA438514`) Zika multiplexed amplicon mixtures: minor recovery & false calls vs. qPCR input copies; **C** Callahan 2016 Balanced & Extreme (with full BLAST scoring) | New `bench/karstens/`, `bench/grubaugh/`, updated `bench/dada2_paper/` |
| **Fig. 6** | **A** Mechanism flag enrichment (novel false vs. real minors across held-out runs); **B** Fitted $\hat{N}$ vs. qPCR density QC catching bottlenecked libraries; **C** Zanzibar (`AAD1017ZANZ`) 559 field samples: COI / polyclonality & drug-resistance comparison (`twain` vs. DADA2) + `--plate-match` diagnostic | `bench/eval_m2.py`, `bench/eval_flags.py`, new `bench/aad/field_vignette.py` |
| **Table 1** | Comprehensive benchmark summary across all datasets (training, held-out malaria, cross-domain) × all callers (DADA2 pseudo, DADA2 `pool=false`, SeekDeep, VSEARCH UNOISE, `twain`) | Aggregated from all scorers |
| **Table 2** | Runtime, peak memory, storage footprint (FASTQ vs. Level-1 Parquet), and batch/platform determinism across runs | `bench/chpc/`, `bench/check_batch_invariance.sh` |

---

## 4. Benchmark Execution Checklist & Local Tooling Audit

### Local tooling audit (checked 2026-11-30 on macOS arm64)
- **Available now:** `cargo`, `docker`, `brew`, `fasterq-dump`, `prefetch`, `python3`, `Rscript` (`~/data/mad4hatter_bench/native/bin/Rscript` with `dada2 1.28.0`, `Biostrings 2.68.1`, `ggplot2 3.5.2`).
- **Needs install / container:**
  - `vsearch` → `brew install vsearch` (fast, native arm64)
  - `SeekDeep` → Docker image (`nickjhathaway/seekdeep` or build from `bailey-lab/SeekDeep`)
  - `blastn` → `brew install blast` (or NCBI web BLAST API for the ~70 unblasted sequences in `bench/dada2_paper/`)
  - `moire` (optional for Zanzibar COI vignette) → install into `~/data/mad4hatter_bench/native/Rlib` from `EPPIcenter/moire`, or run COI/polyclonality summary directly in R/Python.

### Action items (in priority order)
- [x] **Task 1 — Finish `bench/dada2_paper/` BLAST audit:** Done (`bench/dada2_paper/blast_unblasted.py` + updated `score.R`). All 27 unblasted Balanced and 149 unblasted Extreme (`mr3`) calls queried against NCBI `core_nt` (`UnblastedOther = 0`). Balanced `mr3 [!chimera]`: 55/57 strains (matches DADA2), 34 `Exact` (+5 real contaminants DADA2 missed), 2 `OneOff`, 4 `Other` (`[!chimera&!lowconf]`: 1 `OneOff`, 2 `Other`, 9 non-ref reads = 0.0018%). Extreme `mr2 [!chimera]`: 25/27 strains (8/10 at $10^{-5}$ vs. DADA2 21/27, 4/10 at $10^{-5}$); single-sample `mr3 [!chimera&!lowconf]` documents the boundary regime (12 `OneOff`, 15 `Other`, mostly ~0.03% homopolymer indels off ~100k-read parents when `--min-share 0` has no multi-sample calibration).
- [x] **Task 2a — VSEARCH UNOISE3 baseline (`bench/baselines/run_vsearch_unoise.py`):** Installed `vsearch 2.32.0`, ran & scored on ISGlobal (`BOH22`, `HFS22`), ENV (`ENV_MixtureCTRL`, `SEQ_051520_SA`), and held-out NICD (`230131_VH00728` via CoreHPC job `3338314`, 5m). VSEARCH UNOISE3 recovers only `10/23/36/62%` at 1/2/5/10% ISGlobal SNPs (`27%` indels, 0% joined), `30/45/57%` at 2/5/10% ENV 10K/µL, and `9/31/28/28%` on held-out NICD W2 2% (vs. `twain` `16/74/95/97%`).
- [x] **Task 2b — SeekDeep v3.0.1 baseline (`bench/baselines/run_seekdeep.py` + `bench/chpc/seekdeep_array.sh`):** Done on CoreHPC via Apptainer (`seekdeep_v3.0.1.sif`, Slurm array `3338415`: `BOH22` 5m27s, `HFS22` 6m03s, `ENV_MixtureCTRL` 24m51s, `SEQ_051520_SA` 25m05s, `NICD_230131_VH00728` 1h38m on 32 CPUs each, peak RSS 7.6 GB). SeekDeep matches `twain` sensitivity on ISGlobal SNPs (`43/71/82/98%`) and indels (`79%`), ENV 10K/µL (`93/95/82%`), and held-out NICD W2 2% (`11/84/99/99%`), but without wet-lab PCR replicates suffers a massive false-allele explosion from early-cycle jackpots, pre-PCR damage, hotspots, and stutter: **281.0** median false/mix on ISGlobal (`9,065` 1-SNP + `869` 1-indel vs. `twain` `19.0`), **139.0** on ENV 1K/µL, **228.0** on ENV 10K/µL (vs. `twain` **2.0** — **114× fewer**), and on held-out NICD **`85.5 / 275 / 47.5 / 39.5`** per mixture and **`271 / 314 / 35 / 27`** per pure 3D7 sample at 10–10K/µL (vs. `twain` `log10p=5.0` **`14.5 / 3 / 1 / 3`** and **`12 / 7 / 1 / 0`** — **up to 92× fewer false alleles**).
- [x] **Task 3 — Cross-domain dataset 1: Karstens et al. 2019 (`SRP155048`):** Done (`bench/karstens/run.sh`, `score_karstens.py`). On the 10-sample ZymoBIOMICS 9-ASV 16S V4 3-fold serial dilution (`D0..D8 + Blank`), `twain` (`--min-share 0.001`, unflagged) recovers **9/9 Zymo ASVs from `D0` through `D7`** (beating DADA2 `pool=false` & VSEARCH `8/9` at `D7`) and `8/9` at `D8`, with **0 non-Zymo ASVs (100.00% Zymo reads)** in `D0`, `D1`, and `D2` (vs. DADA2 `pool=false` `8/14/106`, DADA2 `pool=pseudo` `24/41/188`, VSEARCH `15/16/261`). Across `D3..D6`, `twain` reduces non-Zymo ASVs by **4–80×** (`2/13/37/86` vs. DADA2 `pool=pseudo` `190/290/329/390`), cuts `Blank` Zymo cross-talk from `5/9` (DADA2 `pool=pseudo`) to `1/9`, and blindly detects the low-biomass collapse (`D0` $\hat{N}=796.2$ → `D8`/`Blank` $\hat{N}=31.7$, $\hat{\delta}=3.16\times10^{-3}$). DADA2 took `834.4 s` wall time vs. `11.3 s` VSEARCH and seconds for `twain`.
- [x] **Task 4 — Cross-domain dataset 2 (Viral): Di Giallonardo et al. 2014 HIV-1 5-virus-mix (`SRR961514`):** Built 31-locus 170–230 bp paired-end benchmark (`bench/hiv/run_hiv.py`) across all 5 strains (`89.6`, `HXB2`, `JR-CSF`, `NL4-3`, `YU-2`) at full depth + five 1,000-pair subsamples. `twain` recovers 143–145/155 GenBank haplotypes (plus 10/10 real stock-consensus variants shared with DADA2 at 3.7–43% share → ~99% true recall), beating DADA2 `pool=false` (137–142/155), with mechanism flags catching 77/106 non-reference calls (66 `chimera`, 32 `low_confidence`). *(Note: Grubaugh 2019 GCS bucket returned HTTP 400; `PRJNA438514` public ENA runs remain available if needed as a second viral panel.)*
- [x] **Task 5 — Zanzibar field-plate vignette (`AAD1017ZANZ`) & WSAF (`bench/score_wsaf.py`, `bench/aad/field_vignette.py`):** Done on latest `log10p=5.0` binary. WSAF matches DADA2 (`+0.000 pp` median delta, 0.76 pp MAE across 7,280 shared calls; All-$R^2$ 0.8571 vs. 0.8534 at 1K/µL). Across 546 Zanzibar/SA field samples ($\ge 50$ loci): 79.3% (8,282/10,444) of DADA2-only minor calls (median share 0.44%) are major alleles in $\ge 2$ other samples on the plate (pseudo-pooling leakage); 75.2% (6,875/9,140) of `twain`-only minors are explicitly flagged; unflagged `twain` reduces polyclonal rate ($\ge 2$ het loci) from 96.0% → 84.4%, median het loci from 15.0 → 4.0, mean 2nd-max COI from 3.44 → 2.33, and distinct ASVs at `crt` (209 → 45), `k13` (25 → 13), `mdr1` (65 → 50), `mdr2` (17 → 4). Fitted $\hat{N}$ cleanly separates field (`79.6`), controls (`27.2`), and blanks (`2.0` on 13/14, catching the 29,080-pair contaminated blank at `23.3`).
- [x] **Task 6 — Reproducible figure & table pipeline:** Done (`docs/paper/make_figures.py`). Generated publication-grade Figures 1–6 (300 DPI PNG + vector PDF) in `docs/paper/figures/` and frozen Tables 1–2 TSVs in `docs/paper/tables/`, with full visual inspection and layout polish.
- [x] **Task 7 — Draft preprint:** Done (`docs/paper/manuscript.md`). Complete bioRxiv-ready preprint (Abstract, Introduction, Results 2.1–2.6, Discussion, Methods 4.1–4.6 with verified mathematical specification from `src/pass2.rs`/`src/db.rs`/`src/contam.rs`, References, Figure 1–6 legends, and Tables 1–2).

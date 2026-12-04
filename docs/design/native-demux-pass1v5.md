# Native `twain` Demux & Preprocessing (`pass1=5`)

> **Status: implemented in `pass1=5`.** See `.scratch/native-demux-pass1v5/spec.md` for the
> as-built contracts (counters, Parquet schemas, CLI flags, provenance, WASM JSON).
>
> The implementation deviates from the text below in two places:
>
> - Pass 1 has a `pairs_dropped_short` counter, for pairs too short to place at an overlapping
>   locus or to join at a non-overlapping one. The as-built identity is
>   `pairs_in == pairs_merged + pairs_joined + pairs_dropped_short + pairs_dropped_overlap + pairs_dropped_n + pairs_dropped_ee`.
>   There are no `filter_dropped_*` counters; EE and `N` drops are `pairs_dropped_ee` and
>   `pairs_dropped_n`.
> - `max_ee` is recorded in a separate `Pass1ParamsProvenance { max_ee }`, not in
>   `DemuxParamsProvenance`. `FilterProvenance` is deleted. Provenance schema version is 2.
> - Primer-dimers (same-target, cross-target heterodimers, and ambiguous-primer dimers whose
>   opposite-primer read-through—including 3′-overlapping dimers—collapses the insert below
>   `--min-len` and below the target's expected insert length) are broken out into a dedicated
>   pre-`demuxed_pairs` counter `dropped_primer_dimer` rather than landing in `dropped_short` or
>   `dropped_mismatched_primers`. Neither `trimmed_readthrough` nor per-amplicon derep `reads_in`
>   counts dimers.
>
> Everything after this banner is the original design proposal, kept as a historical record.
> Flags and counters it describes as removed (`--nextseq`, `--write-fastq`, `--no-fastq`,
> `--summary-dir`, `dropped_dimer`, `.SAMPLEsummary.txt`/`.AMPLICONsummary.txt`, `filter_dropped_*`)
> no longer exist.

## Context & Goal

`twain` has not been released yet, so we do **not** need backwards compatibility with `mad4hatter` v1.0's `cutadapt 4.4` + DADA2 `filterAndTrim` quirks. Today, `twain demux` reproduces three sequential `cutadapt` passes (hardcoded TruSeq dimer removal, R1-only exact `-e 0` primer demux + quality trim, R2 primer trim + second quality trim) followed by DADA2's `filterAndTrim` (`trimLeft = 1`, `truncQ = 5`, `minLen = 75`, `maxEE = 3.0`, `rm.phix = TRUE`).

Those choices were designed for DADA2's limitations (separate R1/R2 denoising, zero-mismatch merging), not `twain`'s paired-read overlap resolution and physical error model. Replacing them with a native, single-pass, paired-read-aware preprocessing pipeline will:

1. Recover valid reads currently lost to exact-only primer matching, `truncQ = 5` / per-mate `maxEE` inside overlaps, double 3′ trimming, and `trimLeft = 1`.
2. Support shared primers across targets and kit-agnostic 3′ read-through / dimer trimming (TruSeq, Nextera, Element AVITI, 16S, viral panels).
3. Simplify the CLI, `DemuxStats`, `sample.parquet`, WASM, `twain-ts`, and `twain-web` by removing legacy cutadapt/DADA2 artifacts.

---

## Confirmed Design Decisions

1. **Bump `PASS1_VERSION` from `"4"` to `"5"`** (`src/call.rs`, `src/level1.rs`, `src/db.rs`, `src/pass2.rs`, `src/provenance.rs`).
2. **Drop `trimLeft = 1` (default `0`) and fix bundled panel reference handling:**
   - All 14 bundled malaria panels in `panel/` (`v1`, `v2`, `D1.1`, `R1.2`, `AMPLseq`, `spotmalaria_*`, etc.) have `*_reference.fasta` sequences pre-trimmed by **2 bp** (`insert_end - insert_start - fasta_len == 2`) to match `mad4hatter` v1.0's `trimLeft = 1`.
   - With `trimLeft = 0`, Pass 1 receives the full primer-stripped insert (2 bp longer than the pre-trimmed MAD4HatTeR reference FASTA).
   - **Required fix:**
     - In Pass 1 (`src/call.rs`, `src/demux.rs`), derive expected `ref_len` from `amplicon_info`'s `insert_end - insert_start` when present (or detect `insert_len == fasta_len + 2`), falling back to `reference.fasta` record length when `insert_start`/`insert_end` columns are absent (e.g. 16S/HIV/custom panels).
     - In `twain annotate` (`src/annotate.rs`), handle 1-bp leading/trailing reference overhangs cleanly (semi-global / end-gap-free or end-trimmed alignment against the reference so full-insert ASVs aligned to pre-trimmed MAD4HatTeR FASTAs do not emit spurious leading/trailing `1I` insertions in pseudo-CIGARs and preserve reference-relative SNP/codon coordinates — and/or support full-insert reference FASTAs transparently).
3. **Overlap-aware expected-error filtering in Pass 1 (replacing DADA2 `truncQ = 5` + per-mate `maxEE = 3.0`):**
   - In `demux`, run **one** chemistry-aware 3′ quality trim (`nextseq_trim` for 2-color or `quality_trim` for 4-color, default `-q 20`) + `trim_n` on ends — **no** double trimming and **no** `truncQ = 5` hard chop.
   - Keep `rm_phix` enabled by default (`--keep-phix` to disable) and a single pre-merge `--min-len` gate (default `50` bp; Pass 1 still enforces `SEGMENT = 100` bp at non-overlapping loci).
   - Move expected-error filtering (`--max-ee`, default `3.0`) into **Pass 1** (`src/call.rs::merge_pair` / `evidence`), where both mates' per-position Phred qualities (`fq`, `rq`) and overlap coordinates (`[ov_start, ov_end)`) are already available:
     - **`Region::Both` agreeing bases (`a == b`):** combined error probability is `p1 * p2 / 3.0` (or conservatively `p1 * p2`), so a Q2 base on one mate backed by Q37 on the agreeing mate does not kill the pair.
     - **`Region::Both` disagreeing bases (`a != b`):** contribute `min(p1, p2)` (the quality of the surviving resolved base); pairs with `>20%` overlap disagreement are still dropped.
     - **`Region::One` overhang bases (and non-overlapping 100+100 bp joined segments):** contribute single-mate `error_prob(q)`.
     - Drop pairs whose total post-merge expected errors exceed `--max-ee` (and track them cleanly in `sample.parquet` / `locus.parquet`).
   - Internal `N` handling: reject pairs with an unresolved internal `N` (in `Region::One` or `N` on both mates at an overlap site); optionally allow a single-mate `N` inside `Region::Both` to resolve to the non-`N` mate!
4. **Retain `--derep-dir`, remove `--write-fastq` and legacy summary text files:**
   - Keep `--derep-dir` (opt-in) so `R/dada_overlaps.R` and benchmark harnesses can still compare against DADA2 on dereplicated inputs.
   - Remove `--write-fastq`, `--no-fastq`, `-o / --out-dir` (on `demux`), `--summary-dir`, and legacy `.SAMPLEsummary.txt` / `.AMPLICONsummary.txt` generation. Per-sample QC funnels live in `sample.parquet` and `demux.provenance.json` (and WASM JSON summaries).

---

## Detailed Component Specifications

### A. Per-File Chemistry Auto-Detection (`src/chemistry.rs`, `src/main.rs`)
- Make `--chemistry auto` the default across CLI, WASM, `twain-ts`, and `twain-web`.
- Remove the legacy `-g / --nextseq` boolean flag from CLI, `DemuxOptions` (`wasm/`, `ts/`, `web/`), and `DemuxParamsProvenance`. Retain `nextseq_used` / `resolved_chemistry` in run metadata & provenance so every sample records whether 2-color or 4-color trimming was actually applied.

### B. Joint `(R1_fwd, R2_rev)` 5′-Anchored Primer-Pair Demultiplexing (`src/align.rs` → clean native matcher)
- Replace cutadapt-quirk `BackAligner` / `PrefixComparer` / `PrimerMatcher` in `src/align.rs` with a clean, fast **joint primer-pair matcher**:
  - Supports IUPAC wildcards on primers (`A,C,G,T,R,Y,S,W,K,M,B,D,H,V,N`); reads are strictly ACGT (non-ACGT in read counts as mismatch unless primer has `N`).
  - Anchored at 5′ start of R1 (forward primers) and 5′ start of R2 (reverse primers), **mismatches only** (no indels).
  - **Shared-primer safe:** Deduplicate unique forward primer sequences and unique reverse primer sequences; map `(fwd_id, rev_id) -> target_id` (allowing multiple targets to share a forward primer or share a reverse primer).
  - **Default mismatch tolerance:** `--primer-errors 1` (accepts integer `≥ 1` = max mismatches per primer, or float `< 1.0` = max error rate per primer; `0` = exact).
  - **Tie-breaking & ambiguity:** Among all valid `(fwd, rev)` target pairs within budget, pick the target with minimum total mismatches `e_fwd + e_rev`; break ties by longest total primer length `len(fwd) + len(rev)`. If two distinct targets tie identically, reject the pair as `dropped_ambiguous_primer`.
  - **Exact loss accounting:**
    - R1 matches no forward primer → `dropped_no_fwd_primer`
    - R1 matches ≥1 forward primer, R2 matches no reverse primer → `dropped_no_rev_primer`
    - R1 matches forward primer(s) and R2 matches reverse primer(s), but no panel target pairs them → `dropped_mismatched_primers` (catches cross-amplicon chimeras & primer-dimer mis-pairs!)
    - Exact tie between ≥2 targets → `dropped_ambiguous_primer`

### C. Kit-Agnostic 3′ Opposite-Primer Read-Through Trimming
- Remove hardcoded TruSeq `ADAPTER_R1` / `ADAPTER_R2` dimer removal (`dropped_dimer`).
- Immediately after stripping matched `fwd` from R1 and `rev` from R2:
  - Precompute `rc_rev = revcomp(rev)` and `rc_fwd = revcomp(fwd)` per target in `DemuxContext`.
  - Scan R1 for `rc_rev` (full internal match within `primer_errors` mismatches, leftmost wins; or 3′ suffix overlap ≥ `min_readthrough_overlap = 8` bp with ≤ `primer_errors` scaled, or exact 3′ suffix ≥ `6` bp) and trim from the match start onward.
  - Symmetrically scan R2 for `rc_fwd` and trim from the match start onward.
  - Increment `trimmed_readthrough` counter whenever either mate is trimmed.
  - Primer-dimers collapse to length `< min_len` (often 0 bp) and are cleanly counted as `dropped_short`.

### D. Single Chemistry-Aware Trim + Pre-Merge Sanity Filter + Pass-1 Overlap-Aware EE
1. Run **one** 3′ quality trim (`nextseq_trim` or `quality_trim`, `-q 20`) + `trim_n` on R1 and R2.
2. Pre-merge length check: drop if `len(R1) < min_len || len(R2) < min_len` (`--min-len 50` default) → `dropped_short`.
3. PhiX check (unless `--keep-phix`): drop if `phix.is_phix(R1) || phix.is_phix(R2)` → `dropped_phix`.
4. Dereplicate per amplicon (preserving per-position mean Phred qualities in `Derep` / `PairTable`).
5. In Pass 1 (`src/call.rs::evidence`):
   - Place R2 using `ref_len` (adjusted for `insert_end - insert_start` when available) with ±40 bp shift search.
   - Compute post-merge **overlap-aware expected errors** (`--max-ee 3.0` default) and drop pairs exceeding `--max-ee` (counted in `pairs_dropped_ee` / `filter_dropped_ee`) and pairs with unresolved internal `N`s (`filter_dropped_n`).
   - Note: `twain call --from-level1` doesn't re-run Pass 1; `twain call --derep-dir` accepts `--max-ee` and passes it to Pass 1.

### E. Updated `DemuxStats`, Level-1 `sample.parquet` (`pass1=5`) & Provenance
- Update `DemuxStats` accounting identity:
  - `input_pairs == dropped_no_fwd_primer + dropped_no_rev_primer + dropped_mismatched_primers + dropped_ambiguous_primer + demuxed_pairs`
  - `demuxed_pairs == dropped_short + dropped_phix + filtered_pairs` *(plus `trimmed_readthrough` as a non-mutually-exclusive counter)*
  - In Pass 1 (`sample.parquet` / `locus.parquet`): `pairs_in == pairs_merged + pairs_joined + pairs_dropped_overlap + pairs_dropped_ee + pairs_dropped_n` (exact accounting!).
- Update `src/level1.rs` schema for `pass1=5` (`sample.parquet` and `locus.parquet` columns).
- Update `src/provenance.rs` (`DemuxParamsProvenance`, `FilterProvenance`, `Level1Provenance`) to remove `nextseq`, `trim_left`, `trunc_q`, `filter_min_len` and record `chemistry`, `primer_errors`, `min_len`, `quality`, `max_ee`, `rm_phix`.

### F. Full-Stack Propagation (`wasm/`, `ts/`, `web/`, `tests/`, `docs/`)
- **`wasm/src/lib.rs`:** Update JSON option/summary structs (`DemuxOptionsJson`, `SampleSummaryJson`, `DemuxStatsJson`) and streaming demux/Pass-1 entrypoints.
- **`ts/src/` (`twain-ts`):** Update `DemuxOptions`, `DemuxSummary`, `serializeDemuxOptions`, `buildReadCountsByStage`, provenance types, and parity tests (`ts/test/`).
- **`web/src/` (`twain-web`):** Update `RunOptions` (drop `nextseq` toggle, default `chemistry: "auto"`), `DemuxStats` types, `qc.ts` read-loss funnel chart/metrics, `runner.ts`, `NewRunView.tsx`, and Vitest unit tests (`web/test/`).
- **Tests:** Update `tests/demux_dummy.rs`, `tests/provenance.rs`, and unit tests in `src/align.rs`, `src/trim.rs`, `src/filter.rs`, `src/demux.rs`, `src/call.rs`, `src/level1.rs`, `src/annotate.rs`. Remove obsolete cutadapt-4.4 quirk tests where cutadapt semantics were intentionally replaced, and add thorough new tests for:
  - shared forward/reverse primers,
  - 1-mismatch joint primer matching, tie-breaking, and `dropped_ambiguous_primer` / `dropped_mismatched_primers`,
  - 3′ opposite-primer read-through trimming on short amplicons & dimers,
  - overlap-aware EE filtering (e.g., Q2 inside overlap backed by Q37 survives; bad `Region::One` overhang drops),
  - `trimLeft = 0` full-insert ASVs aligned cleanly against pre-trimmed MAD4HatTeR `panel/*_reference.fasta` in `twain annotate`,
  - end-to-end CLI ≡ WASM byte-for-bit parity.

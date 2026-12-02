# mad4hatter postprocessing chain: behavioral spec for `m4h annotate`

Scope: everything in `DENOISE_AMPLICONS_2` plus `BUILD_ALLELETABLE`, from DADA2's `dada2.clusters.txt` to the
published `allele_data.txt` and `allele_data_collapsed.txt`, and the aligned/masked table handed to the resistance
marker module. The `pairwiseAlignment` call is a black box here. It returns `(aligned refseq, aligned hapseq, score)`
and is specified in `biostrings-2.68-pairwiseAlignment.md`. TRF also stays external; this spec covers only how its
`.mask` output is consumed.

Repository: `/Users/mmurphy/Workspace/mad4hatter` at `bbd31cc`. Paths such as `bin/x.R:12` are relative to it.

Provenance tags:
- **[src file:line]**: read from source.
- **[emp]**: confirmed by running the real code (R 4.3.3, dplyr 1.1.4, stringr 1.5.1, Biostrings 2.68.1, pandas 2.0.3,
  numpy 1.25.2, macOS `/usr/bin/awk` 20200816 and gawk) or by comparing against the reference run.
- **[inf]**: inferred, not tested.

Reference run: `~/data/mad4hatter_bench/runs/pipeline_test_dataset/native-seeded/` (shortened to `RUN/` below).

| Process | work dir (`RUN/work/...`) |
|---|---|
| COLLAPSE_CONCATENATED_READS | `cf/735d2f866e0c6e7eb1013426d9403a` |
| ALIGN_TO_REFERENCE | `71/c0ab1165ae576e7adbc3e87568e5fd` |
| FILTER_ASVS | `56/3d6260b923bb25325598a9f0b8e2e2` |
| MASK_REFERENCE_TANDEM_REPEATS | `b2/994c095eaf6404eb5abdffb8474246` |
| MASK_REFERENCE_HOMOPOLYMERS | `1e/f770488c9d6ed2bde683d215cb4147` |
| MASK_SEQUENCES | `7a/46e73d20bdb8f5c733c523d3400a15` |
| BUILD_PSEUDOCIGAR (`.unmasked`) | `0d/0c924e970b4d0c6fd876ea1f9afbc3` |
| BUILD_MASKED_PSEUDOCIGAR (`.masked`) | `7a/137d6f623ccde9a40ed5baca56ff28` |
| BUILD_ALLELETABLE | `1a/969a39c16ff62204770ea16d889607` |
| BUILD_RESISTANCE_TABLE | `22/67213553ff309b511925d5d77ad90e` |
| POSTPROCESS_COVERAGE | `54/aecdb3ef238c44ac8273ed280de1ce` |

### Validation status

A dependency-free Python oracle was written from this spec. It covers every step except the alignment, which it
takes from the real `alignments.txt`:
`~/data/mad4hatter_bench/spec/experiments/postprocessing/postprocessing_oracle.py`.

The oracle reproduces every intermediate file and both published files of the reference run **byte-for-byte**
(`postprocessing_oracle_check.py`) **[emp]**. Files checked: `clusters.concatenated.collapsed.txt`,
`filtered.alignments.txt`, `refseq.homopolymer.fasta.mask`, `masked.alignments.txt`, both pseudo-CIGAR tables,
`results/allele_data.txt` and `results/allele_data_collapsed.txt`.

The oracle's core functions were also fuzzed against the original R functions, sourced verbatim (`gen.py`, `fuzz.R`,
`cmpfuzz.py`). There were **0 mismatches** in each of these sets:
- 3000 random pseudo-CIGAR alignments with random N-masks, insertions and deletions.
- 3000 random `mask_aligned_sequence`/`mask_aligned_hapseq` cases.
- 4000+ homopolymer-masking sequences, including the edge cases in section 6.

Separate synthetic tests also passed:
- The real `collapse_concatenated_reads.py`, with actual collapsing and with the no-concatenation path.
- The real `build_alleletable.R`, with duplicate rows, a missing pool, collapsing and C-locale ordering.

The oracle is the recommended executable reference for Rust tests.

---

## 1. Data flow, configuration branches, and what annotate must produce

### 1.1 Process graph (complete workflow) [src workflows/denoise_amplicons_2.nf, main.nf:127-160]

```
dada2.clusters.txt (DADA2_ANALYSIS, published to results/raw_dada2_output/)
  ├─► [just_concatenate] COLLAPSE_CONCATENATED_READS ─► clusters.concatenated.collapsed.txt  (= "denoise_ch" of DA2)
  │                                                       │
  │       reference.fasta ─────────────┐                  │
  │                                    ▼                  ▼
  │                         ALIGN_TO_REFERENCE ─► alignments.txt
  │                                    ▼
  │                         FILTER_ASVS ─► filtered.alignments.txt
  │                             ├─► BUILD_PSEUDOCIGAR(".unmasked") ─► alignments.pseudocigar.unmasked.txt
  │                             ▼
  │   [masking on] MASK_REFERENCE_TANDEM_REPEATS(reference) ─► reference.fasta.2.7.7.80.10.<min>.<max>.mask
  │                MASK_REFERENCE_HOMOPOLYMERS(reference)   ─► refseq.homopolymer.fasta.mask
  │                MASK_SEQUENCES(masks, filtered)          ─► masked.alignments.txt   (= "aligned_asv_table")
  │                             ▼
  │                BUILD_MASKED_PSEUDOCIGAR(".masked")      ─► alignments.pseudocigar.masked.txt
  ▼
BUILD_ALLELETABLE(amplicon_info, collapsed clusters, masked pc, unmasked pc, aligned_asv_table)
  ─► allele_data.txt, allele_data_collapsed.txt   (both published to results/)
QUALITY_CONTROL:POSTPROCESS_COVERAGE(allele_data.txt, *raw* dada2.clusters.txt, ...)
RESISTANCE_MARKER_MODULE:BUILD_RESISTANCE_TABLE(allele_data.txt, aligned_asv_table, resmarker_info, reference.fasta)
```

- `QUALITY_CONTROL` receives `DENOISE_AMPLICONS_1.out.denoise_ch`, the **raw** `dada2.clusters.txt`, not the
  collapsed file. **[src main.nf:148-153]**
- `RESISTANCE_MARKER_MODULE` receives `DENOISE_AMPLICONS_2.out.aligned_asv_table`, which is `masked.alignments.txt`
  when masking ran and `filtered.alignments.txt` otherwise. **[src main.nf:155-160, denoise_amplicons_2.nf:41-67]**
- `POSTPROC_ONLY` (`--workflow_name postprocessing`) runs the same `DENOISE_AMPLICONS_2` and `BUILD_ALLELETABLE` on a
  user-supplied clusters file. It runs no QC or resistance marker module. **[src workflows/postproc_only.nf]**

### 1.2 Configuration branches [src nextflow.config:25-58, denoise_amplicons_2.nf]

| param (default) | effect |
|---|---|
| `just_concatenate` (true) | If false, COLLAPSE is skipped and the raw clusters file flows into ALIGN and BUILD_ALLELETABLE. **[src denoise_amplicons_2.nf:25-26]** |
| `alignment_threshold` (60) | FILTER_ASVS keeps `score > 60` (strict). **[src filter_asvs.nf:23]** The `--alignment-threshold` argument of `align_to_reference.R` exists but is never passed or used. **[src bin/align_to_reference.R:6]** |
| `mask_tandem_repeats` (true), `trf_min_score` (25), `trf_max_period` (3) | TRF mask. |
| `mask_homopolymers` (true), `homopolymer_threshold` (5) | Homopolymer mask. |
| `masked_fasta` (null) | **Quirk:** if non-null, all masking is skipped and the file is never read. **[src denoise_amplicons_2.nf:50; grep: no other use]** |

If masking is skipped (`masked_fasta` set, or both mask flags false):
- `BUILD_MASKED_PSEUDOCIGAR` runs on `filtered.alignments.txt`. Its output therefore equals the unmasked table
  except for the filename.
- `aligned_asv_table` is `filtered.alignments.txt`, which has no `masked_hapseq` column.
- `BUILD_ALLELETABLE` then renames `hapseq` to `masked_hapseq`, so `asv_masked` becomes the gapped, unmasked aligned
  hapseq. **[src bin/build_alleletable.R:29-35]**

The resistance marker module then reads `filtered.alignments.txt`.

If only one mask type is enabled, MASK_SEQUENCES receives a single mask file. **[src mask_low_complexity_regions.nf:47-50]**

### 1.3 Files annotate must produce

**Published, must be byte-identical:**

| file | publishDir | columns (in order) |
|---|---|---|
| `allele_data.txt` | `${outDIR}/` **[src build_alleletable.nf:11]** | `sample_name, target_name, asv, pseudocigar_unmasked, asv_masked, pseudocigar_masked, reads, pool` |
| `allele_data_collapsed.txt` | `${outDIR}/` **[src build_alleletable.nf:12]** | `sample_name, target_name, asv_masked, pseudocigar_masked, reads, pool` |

No other file in this chain is published. Every `publishDir` in the repo was checked: dada2 clusters, coverage,
resistance tables, panel_information and the reference. None of them comes from this chain. **[src grep publishDir]**

**Consumed downstream, must be byte-identical or at least parse-identical:**

| file | consumer | what it reads |
|---|---|---|
| `allele_data.txt` | `bin/asv_coverage.R` (POSTPROCESS_COVERAGE) | `read.table(header=TRUE, sep="\t")`; uses only `sample_name`, `target_name`, `reads`, which are summed per sample and per (sample, target). **[src bin/asv_coverage.R:28,46-50,72-74]** |
| `allele_data.txt` | `bin/resistance_marker_module.py` | `pd.read_csv(sep='\t')`. Renames `asv→ASV` and `pseudocigar_masked→PseudoCIGAR`. Uses `sample_name`, `target_name`, `ASV`, `PseudoCIGAR`, `reads`. Takes the mask coordinates per locus from the **first row per `target_name`** via `groupby('target_name').first()`, so allele_data row order is observable. **[src bin/resistance_marker_module.py:21-27,124-135,309-318,370-383]** |
| aligned table (`masked.alignments.txt`, or `filtered.alignments.txt` when masking is off) | `bin/resistance_marker_module.py` | Left-merged on `sample_name,target_name,ASV` ↔ `sampleID,refid,asv`. Uses `hapseq` (the **unmasked** gapped hap) and `refseq` (the **masked** gapped reference) to extract codons. All other columns ride along unused. Duplicate keys in this table would multiply rows. **[src :24-27,173-200,482-484]** |

Annotate must produce the aligned table with the exact columns of `masked.alignments.txt`:
`sampleID, asv, refid, hapseq, refseq, masked_hapseq, score, indels`. When masking is off it must use the
`filtered.alignments.txt` layout instead: `sampleID, asv, hapseq, refseq, refid, score, indels`. The consumer reads
the file by column name, so only the names must match. Byte-identity is still the cheapest guarantee.

**Not consumed downstream (optional, useful as regression intermediates):** `clusters.concatenated.collapsed.txt`.
BUILD_ALLELETABLE reads only `sampleID, locus, asv, reads` from it, and its `allele`, `norm.reads.locus` and
`n.alleles` columns go nowhere. The same applies to `alignments.txt`, `filtered.alignments.txt`, the two mask FASTAs
and the two pseudo-CIGAR tables. **[src]**

---

## 2. Cross-cutting I/O and formatting rules

### 2.1 R `write.table(..., quote=FALSE, sep="\t", col.names=TRUE, row.names=FALSE)` (all R writers here)

- The header is the column names joined by tab. Records end with `\n`, with no trailing tab and no quoting.
  **[emp]**
- `NA` is written as the literal `NA`, for character and numeric columns alike. **[emp]**
- Integer columns (`reads`, `indels`, integral `score` read back by `read.table`) are written as plain decimal. **[emp]**
- Double columns use 15 significant digits and choose fixed or scientific notation by width. Fixed wins ties, and
  scipen is 0. **[emp]**

  | value | written |
  |---|---|
  | `1/3` | `0.333333333333333` |
  | `1e-4` | `1e-04` |
  | `1e5` | `1e+05` |
  | `123456.7` | `123456.7` |
  | `352` | `352` |
  | `0.1+0.2` | `0.3` |

  The only double written by this chain is `score`. With match 2, mismatch -1, gapOpening -8 and gapExtension -5 the
  score is always integral and far below 1e5, so in practice it is written like an integer (`352`, `-15`). **[emp, inf]**
- Positions inside pseudo-CIGAR strings come from `paste0` on doubles, which is `as.character`: 15 significant digits
  with the same width rule. Values of 100000, 200000, 1e6 and so on would print as `1e+05` etc. That is unreachable
  for amplicons, but a faithful port would need it. **[emp: `paste0(100000)` gives `"1e+05"`]**

### 2.2 pandas 2.0.3 `to_csv(sep='\t', index=False)` (COLLAPSE only)

- Defaults are `QUOTE_MINIMAL` (fields containing tab, `"` or newline would be quoted) and `na_rep=''`, so NaN
  becomes the empty string. **[emp]**
- float64 is written as **Python `repr`**: shortest round-trip digits. Fixed notation is used when
  `1e-4 <= |x| < 1e16`, always with at least one fractional digit (`1.0`, `123456789.0`). Otherwise the output is
  scientific, `d[.ddd]e±XX` with an exponent of at least 2 digits. **[emp]**

  | value | written |
  |---|---|
  | `1.0` | `1.0` |
  | `1/3` | `0.3333333333333333` |
  | `1e-5` | `1e-05` |
  | `5e-5` | `5e-05` |
  | `1e-4` | `0.0001` |
  | `0.1+0.2` | `0.30000000000000004` |
  | `1e16` | `1e+16` |
  | NaN | (empty) |

  Rust's `{}` for f64 does **not** match this: it gives `1` and `0.00001`. You need a Python-repr emulation.
- int64 is written as plain decimal.

### 2.3 Read-side type inference (affects round-trips)

- `pd.read_csv` infers each column. A column whose values are all integer-like becomes int64. **[emp]** A `sampleID`
  column made entirely of strings like `001` would therefore be rewritten as `1`. Default NA tokens (`NA`, `N/A`,
  `null`, `nan`, empty, and so on) become NaN and are written back as empty. **[emp for int; inf for NA tokens]**
  Inference is per column, so a single non-numeric sample ID keeps the whole column as strings.
- R `read.table`/`read.csv` call `type.convert` per column. An all-numeric column becomes integer or double, and a
  column made entirely of `T`/`F`/`TRUE`/`FALSE` becomes logical. `NA` becomes NA. Real data never hits these cases;
  if annotate sees all-numeric sample IDs or pools it should either refuse or emulate. **[inf]**
- **`align_to_reference.R` and `mask_sequences.R` use `read.table(header=TRUE)` with the default `sep=""`**
  **[src bin/align_to_reference.R:29, bin/mask_sequences.R:31]**. Consequences:
  - Any run of whitespace separates fields, so empty fields collapse.
  - `quote="\"'"` and `comment.char="#"` are active.
  - A clusters file containing an **empty `allele` field** makes ALIGN_TO_REFERENCE crash with
    `line N did not have 7 elements` **[emp]**. See quirk Q3.
  - Sample IDs containing spaces, `'`, `"` or `#` would break parsing. **[inf]**
- `build_pseudocigar.R` and `build_alleletable.R` use `read.csv(sep="\t")`: `quote="\""`, `comment.char=""`, empty
  field becomes NA. **[src]**

### 2.4 Sorting and locale

- dplyr 1.1.4 `arrange()` sorts character keys in the **C locale** (byte order) and is stable. **[emp]**
  `arrange(c("pa","Pf","PK","Pa","_x","a-b","a_b"))` gives `PK Pa Pf _x a-b a_b pa`, whereas base `sort()` gives a
  locale order. **[emp]** The reference run's target order is C-sorted. **[emp]**
- pandas `sort_values(by=[...multiple...])` is a stable lexicographic sort. Python `str` comparison is by code point,
  which equals byte order for ASCII. **[emp: oracle uses Python stable sort and matches]**
- dplyr `distinct()` keeps the first occurrence in current row order. `left_join` and `inner_join` keep **x** row
  order, and each x row expands to all matching y rows in y order. **[emp/known dplyr semantics; matches oracle]**

---

## 3. Steps

### 3.1 COLLAPSE_CONCATENATED_READS (`bin/collapse_concatenated_reads.py`, only when `just_concatenate`)

**Input:** `dada2.clusters.txt`, tab-separated with a header:
`sampleID, locus, asv, reads, allele, norm.reads.locus, n.alleles`. It is written by R `write.table`
**[src bin/dada_overlaps.R:168-176]**. `norm.reads.locus` therefore uses R's 15-significant-digit format (`1`,
`0.998939179632249`, `1e-04`). `allele` is `<locus>.<k>`.

**Output:** `clusters.concatenated.collapsed.txt` with columns
`sampleID, locus, asv, reads, allele, norm.reads.locus, n.alleles`. **[src :58-61]**

Algorithm **[src :19-63, 72-127]**:

```
df = read_tsv(input)                         # pandas type inference (2.3)
nN(asv) = count of uppercase 'N' in asv
conc   = rows with nN == 10      (file order)
unconc = rows with nN != 10      (file order)
if conc non-empty:
    for r in conc:
        parts = r.asv.split("NNNNNNNNNN")      # literal; the 10 N must be contiguous (see Q2)
        r.left, r.right = parts[0], parts[1]
    collapsed = []
    for (sampleID, locus) group g in order of first appearance in conc:     # groupby(sort=False)
        opts = [(r.left, r.right) for r in g]  # every row, duplicates included, in row order
        for r in g:
            nl, nr = r.left, r.right
            for (ol, or) in opts:
                lm = r.left.startswith(ol) or ol.startswith(r.left)        # uses r.left, NOT nl
                rm = r.right.endswith(or)  or or.endswith(r.right)
                if lm and rm:
                    if len(ol) < len(nl): nl = ol      # strict <; earliest shortest wins
                    if len(or) < len(nr): nr = or      # left and right chosen independently
            r.new = (nl, nr)
        sums = sum reads by (sampleID, locus, nl, nr); emit groups sorted by (nl, nr)   # groupby default sort=True
        allele_df = distinct (locus, original asv, allele) over g, in row order
        for each (nl, nr) in sorted order:
            a = nl + "NNNNNNNNNN" + nr
            matches = allele_df rows with locus==locus and asv==a           # left merge
            for each match (or once with allele=NaN if none):
                collapsed.append(sampleID, locus, asv=a.replace("NNNNNNNNNN","N"), reads=sum, allele)
    final = unconc ++ collapsed                       # concat, ignore_index
    tot[(s,l)] = Σ reads over final; cnt[(s,l)] = number of rows in final for (s,l)
    every row (unconc rows too): norm.reads.locus = reads / tot  (float64); n.alleles = cnt   # :47-50
else:
    final = unconc                                   # columns untouched, values as parsed by pandas
final = final[desired cols]; stable-sort by (sampleID, locus, asv)   # str: code-point order
write with pandas to_csv (2.2)
```

String transformations:
- **`NNNNNNNNNN` becomes `N`** in collapsed ASVs. The output `asv` holds one `N` at the junction.
- The `allele` lookup happens **before** that replacement, against the original 10-N ASVs of the same group.
- Non-concatenated ASVs pass through unchanged.

Numeric formatting:
- **Concatenated path:** `norm.reads.locus` is recomputed for **all** rows in a (sampleID, locus) group that contains
  a concatenated read, and also for every other group, since `transform` covers all rows. It is written as Python
  repr. Reference run: `1.0`, `0.998939179632249`. **[emp]**
- **Concatenated path:** `n.alleles` becomes the row count of the final group.
- **No-concatenation path:** values are re-parsed and rewritten as Python repr. R's `1` becomes `1.0` and `1e-04`
  becomes `0.0001`. `n.alleles` keeps the stale DADA2 value. **[emp synthetic test]**
- `reads` stays int64.

Real run: 3837 input rows, of which 16 have exactly 10 N. All 16 survive unchanged; no real merging occurred. Example
row: `...1016155571_1A  Pf3D7_11_v3-1294305-1294547  TATT…CCAATNAATGAC…  1  Pf3D7_11_v3-1294305-1294547.2  1.0  1`.
**[emp]**

Synthetic test, run with the real script **[emp]**. Input group (s2, L1):
- `ACGTAC|GGTT` with 5 reads
- `ACGT|TTGGTT` with 7 reads
- `ACGTACGTAC` (unconcatenated) with 8 reads

Both concatenated rows collapse to `ACGT|GGTT` with 12 reads, and their `allele` is empty because that ASV was not
an original. The unconcatenated row's `norm.reads.locus` becomes 0.4 and its `n.alleles` becomes 2.

### 3.2 ALIGN_TO_REFERENCE (`bin/align_to_reference.R`), excluding the aligner

**Inputs:**
- Clusters file, from `read.table(header=TRUE)` with whitespace separation (2.3).
- `reference.fasta`, read with `readDNAStringSet`. Names are the full header line after `>`. Sequences are uppercase
  DNA.

**Output:** `alignments.txt` with columns `sampleID, asv, hapseq, refseq, refid, score, indels`. **[src :59-64]**

```
U = distinct(clusters[locus, asv])          # first-occurrence order (order irrelevant to output)
for each (locus, asv) in U:                  # foreach %dopar% .combine=bind_rows (order preserved; irrelevant)
    ref  = reference[locus]                  # exact name match; missing name → R error (crash)
    hap0 = asv with every uppercase 'N' removed     # str_remove_all(asv, "N")  :45
    (refA, hapA, score) = pairwiseAlignment(pattern=ref, subject=hap0, global, sigma(2,-1), -8, -5)   # BLACK BOX
    indels = count('-' in refA) + count('-' in hapA)    # :47
out = clusters LEFT JOIN U-results ON (locus, asv)  → one row per clusters row, clusters order
rename locus→refid; select sampleID, asv, hapseq=hapA, refseq=refA, refid, score, indels
```

Notes:
- Removing N joins the left and right reads of a collapsed concatenated ASV directly. It also removes any stray N.
  **[src :45]**
- Row order and row count equal the clusters file, which is sorted by (sampleID, locus, asv) when COLLAPSE ran.
  Duplicate clusters rows stay duplicated. **[src, emp: line counts 3838/3838]**
- `sampleID`, `asv` and `refid` pass through `read.table` and `write.table` and come out unchanged for ordinary
  strings. **[emp]**
- `score` is written as described in 2.1.

**twain ≥ `pass1=5` (not part of v1.0):** ASVs are full primer-to-primer inserts, because twain no
longer applies `trimLeft = 1`. The bundled MAD4HatTeR reference records are pre-trimmed by 1 bp at
each end, so for each locus annotate computes the overhang `d = insert_len − fasta_len` from
`amplicon_info`'s `insert_start`/`insert_end` (`insert_len = insert_end − insert_start`). When
`1 ≤ d ≤ 4`, it clips `d` bases from the N-stripped ASV before the global alignment, trying every
split between the two ends and keeping the best score (ties: most even split, then fewest bases
clipped on the left). The aligner itself is unchanged. Coordinates in `refseq`, the masks and the
pseudo-CIGARs therefore stay 1-based in the pre-trimmed reference record, and a reference-identical
ASV gets the pseudo-CIGAR `.`. With `d = 0` or no insert columns, alignment is exactly as above.

### 3.3 FILTER_ASVS (`bin/filter_asv_process.sh`)

```
col = 1-based index of the header field equal (case-insensitive, whole word) to "score"  # head -1 | tr '\t' '\n' | nl | grep -iw score
awk -v col=col -v thresh=60 'NR == 1 || $col > thresh' in > out          # :42,50
```

**[src]**

- The header line is always kept. Every other line passes through **verbatim** (same bytes) and in order.
- awk uses the **default FS** (runs of spaces or tabs), not tab. `col` is computed from tab-split header fields. The
  two agree only because no field contains whitespace and no field is empty. **[src, inf]**
- Comparison: both operands look numeric (`$col` is a strnum and `thresh` from `-v` is a strnum), so the comparison
  is numeric and **strictly greater**. A score of 60 is dropped. **[emp]**
- If the field is not numeric, awk compares **strings**: `"NA" > "60"` is true, so an `NA` score row is kept. An
  empty field is dropped. **[emp: macOS awk and gawk agree]**
- Real run: 3837 data rows in, 3831 out. The 6 dropped rows all have score ≤ 60, including -435. **[emp]**

### 3.4 MASK_REFERENCE_TANDEM_REPEATS (TRF, external) and how it is consumed

- Command: `trf <reference.fasta> 2 7 7 80 10 <trf_min_score> <trf_max_period> -h -m`. Output:
  `<reference.fasta>.2.7.7.80.10.<min>.<max>.mask`. **[src mask_reference_tandem_repeats.nf:16; emp filename]**
- The `.mask` file is a FASTA with the same record names and order as the input, and the same sequence lengths.
  Repeat regions are replaced by uppercase `N`, lines wrap at 60, and an empty line separates records.
  `readDNAStringSet` tolerates this layout. **[emp: 243/243 names equal; lengths equal]**
- Real run: 28 of 243 references contain TRF Ns. **[emp]**
- **Consumption:** only the set of 1-based positions where the sequence has `N` or `n` matters. **[src mask_sequences.R:50-66]**

### 3.5 MASK_REFERENCE_HOMOPOLYMERS (`bin/mask_homopolymers.R`)

Output is `refseq.homopolymer.fasta.mask`, written by `writeXStringSet` (`>name`, sequence wrapped at 80, no blank
lines) **[src :6,43; emp]**. Like the TRF mask, it is consumed only as N positions, so annotate can compute the
positions directly.

Each sequence is processed independently. T is `homopolymer_threshold`, default 5. **[src :18-37]**

```
(v[1..k], l[1..k]) = run-length encoding of the sequence characters (any letter, including N)
H  = [l_i > T]                                   # strict: runs of length >= T+1 are masked
for i with H_i: v_i = 'N'; l_i += 2               # :22, :24
H2 = [l_i > T]   (recomputed; equals H)
for i in 2..k with H2_{i-1}: l_i -= 1             # dplyr::lag(..., default=FALSE) :26 (run after a homopolymer gives 1 base)
H3 = [l_i > T]   (recomputed; equals H)
for i in 1..k-1 with H3_{i+1}: l_i -= 1           # dplyr::lead :27 (run before gives 1 base)
M  = [l_i == -1]  (snapshot)
for i in 1..k-1 with M_{i+1}: l_i -= 1            # :29 a length-1 run squeezed between two homopolymers
                                                  #     went to -1; take the extra base from the LEFT homopolymer
l_1 -= (v_1 == 'N');  l_k -= (v_k == 'N')         # :31 vector assignment; if k == 1 only ONE decrement happens
l_i = max(l_i, 0)                                 # :33
out = concat(v_i repeated l_i)
```

Effect: each run longer than T becomes N, extended by one base on each side. The flanks merge with neighbouring
masked runs.

Real example **[emp]**, `Pf3D7_01_v3-0145420-0145630`. Positions 25-49
`GAAAAAACTTTTTTTATTTTTTTTG` become 25 Ns. The three homopolymers merge because the single bases `C` and `A` between
them are consumed. Further masks: 169-176 and 188-196.

Edge cases, all checked against R **[emp]**:

| input | output | note |
|---|---|---|
| `AAAAAA` | `NNNNNNN` | **Quirk:** a whole sequence that is one homopolymer grows by 1, because the `c(1,k)` duplicate-index assignment applies only one decrement. |
| `AAAAAAAAAA` | 11 N | Same quirk. |
| `CAAAAAA` | `NNNNNNN` | Homopolymer at the end: no right flank. |
| `AAAAAAC` | `NNNNNNN` | Homopolymer at the start. |
| `AAAAAACTTTTTT` | 13 N | Single base between two homopolymers. |
| `AAAAAACCTTTTTT` | 14 N | Two bases between: both consumed as flanks. |
| `NACGT` | `ACGT` | **Quirk:** a reference whose first or last run is a literal `N` loses that run (the length check is on the value `'N'`). The mask sequence becomes shorter, so every later mask position is shifted. Real references have no N. **[emp]** |

The number of `N` in any run is compared against T too, so an N-run longer than T in the reference is handled like
any other homopolymer.

### 3.6 MASK_SEQUENCES (`bin/mask_sequences.R`)

**Inputs:**
- One or two mask FASTAs. Their order on the command line follows Nextflow `mix().collect()` order and does not
  matter, since the positions form a union.
- `filtered.alignments.txt`, from `read.table` with whitespace separation.

**Output:** `masked.alignments.txt` with columns
`sampleID, asv, refid, hapseq, refseq, masked_hapseq, score, indels`. **[src :151-158]**

| column | content |
|---|---|
| `hapseq` | **original** aligned hapseq, unchanged |
| `refseq` | **masked** aligned reference |
| `masked_hapseq` | masked aligned hap |

Row order and row count equal `filtered.alignments.txt`. Joins are many-to-one in practice. **[src, emp]**

#### 3.6.1 Mask position union **[src :59-66,128-134]**

```
for each mask file f:  pos_f[name] = sorted 1-based positions where seq[name] ∈ {N, n}  (NA if none)
merged = Reduce(merge(by="refid", all=TRUE)) over files     # missing name in one file → NA
P[refid] = union over files of pos_f[refid] (NA/absent contribute nothing)
```

**Quirk in the `apply(..., function(x) unlist(x[!is.na(unlist(x))]))` line [emp]:**
- Indexing the 2-element list `x` with a logical vector as long as the concatenated positions yields stray elements.
  When file 1 has 2 or more positions and file 2 has none, `P` contains an extra `NA`. For example, `a.fa` has 3,4,5
  and `b.fa` has none, giving `3 4 5 NA`.
- The stray `NA` is harmless downstream: R ignores `NA` subscripts in `x[NA] <- "n"` with a length-1 value. Treat
  `P` as a set of positions.
- `apply` simplifies its result in two ways. If **no** reference has any N in any mask file, it returns `NULL`, the
  column is never created and the script **crashes** with "undefined columns selected". If **every** reference has
  the same number k ≥ 2 of masked positions, `apply` returns a matrix. That is a crash when nrow ≠ k and **silently
  scrambled positions** when nrow = k. Both are unreachable for real panels (243 references with varying counts).
  Annotate should treat them as errors. **[emp mg.R/mg2.R]**

A `refid` that appears in the alignments but in no mask file gets an empty `P` and stays unmasked. **[src :137-138]**

#### 3.6.2 Masked reference (`mask_aligned_sequence`, :69-90)

The mask is computed once per distinct (refid, refseq). The join is on (refid, refseq). For each non-gap column of
the aligned refseq, take its 1-based ungapped index j. If j ∈ P, the character becomes uppercase `N`. Gaps (`-`)
stay where they are. If P is empty, refseq is unchanged. **[src, emp fuzz]**

#### 3.6.3 Masked hap (`mask_aligned_hapseq`, :92-120)

The mask is computed once per distinct (refid, refseq, hapseq). The join is on (refid, hapseq).

```
if P empty: return hapseq                     # no gsub either (equivalent: gsub would be a no-op)
cols = aligned columns of the ORIGINAL (unmasked) aligned refseq whose ungapped index ∈ P
       (the code's "shift by each '-' at or before" loop is exactly "p-th non-gap column"; fuzz-verified)
h = hapseq; h[c] = 'n' for c in cols          # lowercase n; overwrites bases AND '-' in the hap
h = gsub("n[ACTG]n", "nn", h)                 # regex, non-overlapping, left to right, uppercase ACTG only
```

Consequences, all **[emp]**:
- A hap deletion (`-`) inside a mask becomes `n`.
- **A hap insertion inside a masked region keeps its bases in uppercase** (ref `-` columns are not masked). Real
  example, `Pf3D7_07_v3-1028361-1028570`:

  ```
  ref NNNNNNNNNN---NNNNNNNNNNNNNNNNNGG…
  hap TATTATTATTATTGTTGTTGTTGTTGTTGTGG…
  mh  nnnnnnnnnnATTnnnnnnnnnnnnnnnnnGG…
  ```
- **The gsub shortens the sequence.** Any single uppercase base between two `n`s is deleted, not masked. Inputs:
  - "n[ACTG]n" → "nn"
  - "nAnAn" → "nnAn" (non-overlapping matches)
- This catches a 1-base hap insertion inside a mask. It also catches **a real reference base between two masks
  separated by exactly one base**, for example a TRF mask and a homopolymer mask one base apart. Real example,
  `Pf3D7_06_v3-1235427-1235625`:

  ```
  ref NNNNNNNANNNNNNNNAATT…
  hap TTTTTTAATAAAAAACAATT…
  mh  nnnnnnnnnnnnnnnAATT…
  ```

  The ref `A` column is gone and `masked_hapseq` is 195 characters against an aligned length of 196.
- Real run: 20 of 3831 rows (6 distinct haps) have `len(masked_hapseq) != len(refseq)`. 29 rows have `-` in
  `masked_hapseq`. **[emp]**
- `masked_hapseq` feeds only `asv_masked` in the allele table. The masked pseudo-CIGAR uses the unmasked `hapseq`
  column (3.7), so the shortening does not reach pseudo-CIGARs. **[src]**

### 3.7 BUILD_PSEUDOCIGAR (`bin/build_pseudocigar.R`), run twice

| run | input | (ref, query) used |
|---|---|---|
| unmasked | `filtered.alignments.txt` | (`refseq`, `hapseq`) |
| masked | `masked.alignments.txt` | (`refseq` = masked ref, `hapseq` = **unmasked** hap) |

**[src :302,308,316-319]**

**Output:** `alignments.pseudocigar<suffix>.txt` with columns `sampleID, refid, asv, pseudo_cigar`. It has one row
per input row in input order (left join on (refseq, hapseq) against the distinct pairs). **[src :323-332; emp]**

Reference algorithm. It is a simplification of the grouping code, equivalent on all fuzz cases and on real data
**[emp]**:

```
ref, q: equal-length strings (else R stop() → crash)
rp[i] = number of non-'-' chars in ref[1..i]          # 1-based ref coordinate; 'N' counts
masks  = non-overlapping left-to-right matches of regex N+(-*N*)*  ≡  N[N-]*  on ref   # str_locate_all, :100
         (starts at an uppercase N, greedily absorbs every following N or '-')
masked[i] = i inside some mask
events (keyed by first aligned column):
  mask   [s..e]: "{rp[s]}+{count of non-'-' in ref[s..e]}N"                      # :194-200
  insertion: maximal run of unmasked columns with ref=='-'  (start s):
             "{rp[s]+1}I={q[s..e]}"                                              # :136-139 (ifelse(rp==0,1,rp+1) ≡ rp+1)
  deletion:  maximal run of unmasked columns with q=='-' (start s):
             "{rp[s]}D={ref[s..e]}"                                              # :165-168
  substitution: unmasked column with ref!='-', q!='-', ref!=q:  "{rp[i]}{q[i]}"  # :213, :273
pseudo_cigar = concat(events sorted by start column), or "." if empty            # :277-284
```

Why the R grouping reduces to this **[src :19-71, 254-262; emp fuzz]**:
- Insertion groups are runs of `-` in ref, and deletion groups are runs of `-` in query, numbered by `cumsum` over
  RLE runs.
- Then `+1` is added to every position at or after each masked column. This "group shifted by masks" step keeps group
  ids unique. It **splits a query `-` run that is interrupted by a mask** into separate deletions, one per unmasked
  segment.
- Masked columns then have insertion, deletion and substitution set to NA, so they emit only the mask event.
- A ref `-` run is never split this way. It is either entirely inside a mask (the regex absorbs gaps that follow an
  N) or entirely outside.

Group-key semantics:
- `group_by(mask, ins, del, sub)` with NA as a key value.
- Then `reframe` with `case_when`, whose first true branch wins, in priority order: mask > insertion > deletion >
  substitution.
- Then results that are NA or `""` are dropped and the rest are `arrange(start_position)`.

Quirks and edge cases:
- **Asymmetric absorption:** an insertion immediately **after** a masked region (`NN-A`) is absorbed into the mask,
  because the regex takes trailing `-`. The mask length excludes those gaps. An insertion immediately **before** a
  mask (`A-NN`) is reported. **[src :100; emp fuzz]**
- Masks swallow every hap difference in their span, whether insertion, deletion or substitution.
- A deletion run straddling a mask boundary is reported only for its unmasked part, starting at that part's own
  `rp`. A run with masks inside is split into several `D` events.
- Two masks separated by one unmasked ref base are two mask events. A substitution at that base is reported
  (`…+7N8A9+8N…`).
- In the unmasked run a reference containing `N` would still produce mask events (`N` is matched literally). Real
  references have none. **[emp]**
- Case: comparisons are case-sensitive. Only uppercase `N` defines masks.
- If ref and query are both `-` in the same column, R warns and the column emits nothing. That cannot come from a
  pairwise alignment. **[src :233-237; inf]**
- Zero input rows: `foreach(ii = 1:0)` iterates over `ii = 1, 0` and crashes. **[inf]**

Real examples **[emp, RUN/work/0d…, 7a/137…]**:

| refid | unmasked | masked |
|---|---|---|
| Pf3D7_01_v3-0145420-0145630 | `94A` | `25+25N94A169+8N188+9N` |
| Pf3D7_01_v3-0162888-0163092 | `91I=ATAATA` | `15+12N34+8N91I=ATAATA129+10N` |
| Pf3D7_05_v3-0550834-0551043 | — | `6D=ATA107+8N141C` |
| Pf3D7_03_v3-0085539-0085723 | `144D=TCT173G` | — |
| Pf3D7_07_v3-1028361-1028570 | `120I=ATT202C` | `55+8N101+36N177+8N202C` (insertion absorbed; mask contains `---`) |
| Pf3D7_06_v3-0176138-0176305 | `36D=GAT` | `1+38N` (deletion absorbed) |

Counts in the real run: 1197 unmasked `.`, 367 masked `.`, 33 masked rows with `I=`, 29 with `D=`. **[emp]**

### 3.8 BUILD_ALLELETABLE (`bin/build_alleletable.R`)

**Inputs**, all read with `read.csv(sep="\t", header=TRUE)` **[src :16-20]**:

| input | file |
|---|---|
| amplicon_info | `amplicon_info.tsv`; uses `target_name`, `pool` |
| denoised | collapsed clusters, or raw clusters when `just_concatenate=false` |
| masked pseudo-CIGAR table | `alignments.pseudocigar.masked.txt` |
| unmasked pseudo-CIGAR table | `alignments.pseudocigar.unmasked.txt` |
| aligned table | `masked.alignments.txt`, or `filtered.alignments.txt` when masking is off |

```
T = denoised
  INNER JOIN unmasked_pc ON (sampleID, locus=refid, asv)       # drops rows filtered out by FILTER_ASVS
  INNER JOIN masked_pc   ON (sampleID, locus=refid, asv)       # pseudo_cigar → pseudocigar_masked
  INNER JOIN aligned     ON (sampleID, locus=refid, asv)
  (if no masked_hapseq column: rename hapseq → masked_hapseq)
  SELECT sampleID, locus, asv, reads, pseudo_cigar, pseudocigar_masked, masked_hapseq
  ARRANGE(locus)              # stable, C-locale byte order → overall order = (locus, then input order = sampleID, asv)
  RENAME sample_name, target_name, pseudocigar_unmasked, asv_masked
  DISTINCT()                  # whole-row; first occurrence kept
T = T LEFT JOIN amplicon_info[target_name, pool] ON target_name    # dup target_name in amplicon_info → dup rows; missing → pool NA
write allele_data.txt: sample_name, target_name, asv, pseudocigar_unmasked, asv_masked, pseudocigar_masked, reads, pool

C = T[sample_name, target_name, asv_masked, pseudocigar_masked, reads, pool]
C.reads = Σ reads within (sample_name, target_name, asv_masked, pseudocigar_masked)   # group_by + mutate, integer sum
C = ARRANGE(target_name)      # no-op on already-sorted T (grouped arrange ignores groups); stable
C = DISTINCT()                # whole-row, first occurrence (pool is constant per target)
write allele_data_collapsed.txt
```

**[src :22-62; emp synthetic + real]**

Order facts:
- `allele_data.txt` is sorted by `target_name` in byte order, and within a target it keeps the denoised-file order,
  which is (sampleID, asv) by code point after COLLAPSE.
- `allele_data_collapsed.txt` keeps the first-occurrence order of `allele_data.txt`. **[emp]**
- Real run: 3837 clusters rows give 3831 allele rows (the 6 filtered ASVs are gone) and 3781 collapsed rows. Targets
  are C-sorted. **[emp]**

Field facts:
- `reads` is an integer and the sums are integer. R integer overflow above 2^31-1 would give `NA`. **[inf]**
- `pool` is copied as text, and a missing target writes `NA`. Comma-joined pools such as `D1.1,R1.2` are copied
  verbatim. **[emp]**
- `asv_masked` is `masked_hapseq`: gapped, may contain `-`, lowercase `n` masks, and is possibly shortened (3.6.3).
- `asv` is the collapsed-cluster ASV, which may contain one `N` for concatenated reads.

Duplicate handling, from the synthetic test **[emp]**:
- Duplicate denoised rows, for example the same (sampleID, locus, asv) with two alleles, multiply through the inner
  joins and are then removed by `distinct()`, because the selected columns are identical.
- Two ASVs with the same (sample, target, asv_masked, pseudocigar_masked) become one collapsed row with summed reads.
  In the test, `CCG` (2 reads) and `CCT` (4 reads) both have `CCn` and `3+1N`, giving one row with 6 reads.

---

## 4. Downstream consumer details (inputs that must not change)

### 4.1 `bin/asv_coverage.R` (POSTPROCESS_COVERAGE)

`allele.data` is read with `read.table(header=TRUE, sep="\t")`. The script uses:
- `sum(reads)` by `sample_name`, which feeds `OutputPostprocessing` in `sample_coverage.txt`
  **[src :46-50]**.
- `sum(reads)` by (`sample_name`, `target_name`), which feeds `amplicon_coverage.txt` **[src :72-75]**.

The other input is the **raw** DADA2 clusters (`OutputDada2`). Only the multiset of
(sample_name, target_name, reads) in allele_data matters here. `read.table` uses `quote="\"'"` and `comment.char="#"`,
so pseudo-CIGARs and ASVs must never contain those characters. They cannot.

### 4.2 `bin/resistance_marker_module.py` (BUILD_RESISTANCE_TABLE)

1. `allele_data = read_csv(allele_data.txt)`, renamed `asv→ASV` and `pseudocigar_masked→PseudoCIGAR`, then
   `merge(aligned, left_on=[sample_name,target_name,ASV], right_on=[sampleID,refid,asv], how='left')`. **[src :21-27]**
2. Mask coordinates per target come from `groupby('target_name').first()['PseudoCIGAR']`, which is the first non-null
   value in **row order**. They are parsed with regex `\d+\+\d+N` into `start .. start+len-1`. **[src :101-135]**
   Masks depend only on the masked reference, so they are the same across ASVs of a target in practice. Row order
   still has to match.
3. Codon extraction indexes `refseq` (masked, gapped) and `hapseq` (unmasked, gapped), counting `-` in the reference
   to shift the codon start. A pseudo-CIGAR of `.` short-circuits to the reference codon. **[src :144-200]**
4. The all-mutations table parses `PseudoCIGAR` with `(\d+)([ID\+]?)\+?(\d+|[ACGTN]+)?` after removing `=`. Mask
   tokens are skipped, and substitution positions index the **unmasked** reference FASTA. **[src :203-283]**
   The pseudo-CIGAR grammar (`{pos}{base}`, `{pos}I={bases}`, `{pos}D={bases}`, `{pos}+{len}N`, `.`) must therefore
   be preserved exactly.
5. `reads` is summed and cast to int.

---

## 5. Pseudocode for `m4h annotate` (end to end)

```
inputs: clusters.tsv, reference.fasta, amplicon_info.tsv, [trf .mask path(s)], params
1. clusters' = just_concatenate ? COLLAPSE(clusters) : clusters            (3.1; emit file if desired)
2. aln = for each row of clusters': ALIGN(ref[locus], strip_N(asv)) via memo on (locus, asv)   (3.2)
3. filt = rows of aln with score > alignment_threshold (numeric, strict; header-only file if none)   (3.3)
4. pcU = PSEUDOCIGAR(refseq, hapseq) per filt row (memo on (refseq, hapseq))                          (3.7)
5. if masking:
       P[refid] = ∪ N-positions of TRF .mask (if enabled) ∪ N-positions of HOMOMASK(ref) (if enabled)   (3.4–3.6)
       masked rows: refseq_m = mask_ref(refseq, P), mh = mask_hap(refseq, hapseq, P)
       aligned_table = masked.alignments layout; pcM = PSEUDOCIGAR(refseq_m, hapseq)
   else:
       aligned_table = filt (filtered.alignments layout); pcM = pcU; masked_hapseq := hapseq
6. ALLELETABLE(clusters', filt-keyed pcU/pcM/aligned, amplicon_info)                                  (3.8)
outputs: allele_data.txt, allele_data_collapsed.txt, aligned table (masked.alignments.txt or filtered.alignments.txt)
```

The joins in step 6 key on (sampleID, locus, asv). Every filtered row has exactly one pseudo-CIGAR and one aligned
row, so they reduce to: walk `clusters'`, keep rows whose (sampleID, locus, asv) survived the filter, emit one row per
(clusters' row × matching filt rows). Duplicate keys need the cross-product followed by `distinct()`. Then
stable-sort by target in byte order, `distinct()`, attach pool.

---

## 6. Quirk register (must reproduce unless noted)

| # | quirk | where | status |
|---|---|---|---|
| Q1 | `NNNNNNNNNN` becomes a single `N` in collapsed ASVs. Alignment strips **all** N. | collapse :126, align :45 | src+emp |
| Q2 | A row is "concatenated" iff it has exactly 10 uppercase N anywhere. 10 non-contiguous Ns lead to `right=NaN` and an AttributeError, so the script exits 1. Other N counts pass through as ordinary ASVs. | collapse :31-32,75-76 | src; crash inf |
| Q3 | A collapsed ASV that is not one of the group's originals gets an empty `allele`. ALIGN's whitespace `read.table` then fails with "line N did not have 7 elements". Pipeline failure: any real collapse to a new left/right combination kills the run. Decide whether annotate reproduces the failure. | collapse :123-124, align :29 | emp |
| Q4 | Concatenated path: `norm.reads.locus` and `n.alleles` are recomputed for all rows. No-concatenation path: values are re-formatted as Python repr and `n.alleles` is stale. Neither is consumed. | collapse :47-54 | emp |
| Q5 | Collapse matching uses the original `left`/`right`, chooses left and right independently, uses strict `<` (earliest shortest wins), and includes the row itself and duplicates. | collapse :95-112 | src+emp |
| Q6 | FILTER keeps `score > thresh` (strict). A non-numeric score is compared as a string, so `NA` is kept. awk uses the default whitespace FS. | filter :42,50 | emp |
| Q7 | Homopolymer: strict `> T`. ±1 flank. The single base between two homopolymers is consumed (taken from the left run). Start and end handling. A sequence that is a single homopolymer grows by 1. A literal N at sequence start or end is deleted. | mask_homopolymers :20-35 | emp |
| Q8 | Mask union by FASTA name. Stray `NA` from the `apply` indexing is harmless. Crash when no reference has any N. Crash or scramble when all references have equal mask counts. | mask_sequences :128-134 | emp |
| Q9 | `masked_hapseq` uses lowercase `n` and overwrites hap `-` inside masks. Uppercase inserted bases stay inside masks. `gsub("n[ACTG]n","nn")` deletes single bases between masked columns, so the string is shorter. | mask_sequences :112-117 | emp (20 real rows) |
| Q10 | The masked pseudo-CIGAR uses the masked **refseq** with the **unmasked** `hapseq`. `masked_hapseq` affects only `asv_masked`. | build_pseudocigar :308-319 | src+emp |
| Q11 | Mask regex `N+(-*N*)*` absorbs trailing ref gaps, so an insertion right after a mask disappears. Mask length counts only non-gap characters. | build_pseudocigar :100,197 | emp |
| Q12 | Deletion groups are split by masks; insertion position is `rp+1`; deletion and substitution position is `rp`; `.` when empty. | build_pseudocigar | emp |
| Q13 | Allele table: inner joins drop filtered ASVs; stable C-locale `arrange(locus)`; whole-row `distinct()`; pool left join (`NA` if missing). Collapsed table sums reads over (sample, target, asv_masked, pseudocigar_masked) and keeps first-occurrence order. | build_alleletable | emp |
| Q14 | `masked_fasta` param disables masking and is otherwise ignored. With masking off, `asv_masked` is the gapped unmasked hap. | denoise_amplicons_2.nf:50 | src |
| Q15 | All-numeric sample IDs or pools are converted to numbers by pandas and R (`001` becomes `1`). Whitespace, quotes or `#` in sample IDs break `read.table`. | various | inf (pandas emp) |
| Q16 | Zero rows after FILTER causes the pseudo-CIGAR `foreach(1:0)` to crash. | build_pseudocigar :311 | inf |

## 7. Edge-case checklist for Rust tests

1. No concatenated reads: Python-repr rewrite of `norm.reads.locus` (`1` becomes `1.0`, `1e-04` becomes
   `0.0001`, `2e-05` stays `2e-05`).
2. Concatenated reads:
   - collapse to an existing ASV (allele kept);
   - collapse to a novel combination (empty allele; Q3);
   - mixed groups.
3. Score exactly at the threshold (dropped), negative scores, and `NA`.
4. Homopolymer cases from the 3.5 table, plus runs of exactly T (not masked) and T+1 (masked).
5. A reference in neither mask, only TRF, only homopolymer, or both. A single mask file. TRF and homopolymer masks
   overlapping, adjacent, or one base apart (gsub shortening).
6. Pseudo-CIGAR cases:
   - leading insertion (`1I=`) and trailing insertion;
   - deletion at position 1;
   - insertion right after a mask (absorbed) and right before a mask (reported);
   - deletion straddling or containing a mask (split);
   - substitution between two masks;
   - a mask at the alignment start (`1+38N`) and at the end;
   - an empty result (`.`).
7. Allele-table cases: duplicate clusters rows, missing pool, comma-joined pool, targets whose C order differs from
   locale order (`PK…` before `Pa…`), and two ASVs collapsing to one (asv_masked, pseudocigar_masked).

Experiment files: `~/data/mad4hatter_bench/spec/experiments/postprocessing/`:
- `postprocessing_oracle.py` and `postprocessing_oracle_check.py`: oracle and byte-for-byte check against the
  reference run.
- `gen.py`, `fuzz.R`, `cmpfuzz.py`, with `pc_funcs.R`, `ms_funcs.R` and `hp_funcs.R` taken verbatim from `bin/`: the
  fuzz tests.
- `mg.R` and `mg2.R`: the mask-merge `apply` quirk.
- `rs`: an Rscript wrapper with the bench R library.

# dada2 1.28.0 behavioral spec for the mad4hatter DADA2 step

> **Historical.** twain ≥ `pass1=5` no longer emulates cutadapt or `filterAndTrim`; kept for
> reference and the mad4hatter v1.0 comparison. Current preprocessing is described in
> [`docs/design/native-demux-pass1v5.md`](../design/native-demux-pass1v5.md).

Scope: the exact calls in `mad4hatter/bin/dada_overlaps.R`. The goal is to let a Rust tool
replace filtering and dereplication, hand derep objects to R `dada()`, and still reproduce
current outputs bit-for-bit.

## Conventions

- **from source (file:line)** means read directly in the cited source. **inferred** means a
  reasoned conclusion that isn't a single literal line, or that depends on code not in
  the reference tree (base R).
- `R/…` and `src/…` are relative to `~/data/mad4hatter_bench/ref_src/dada2/` (dada2 1.28.0,
  DESCRIPTION:12).
- `SR:…` is ShortRead 1.58.0, the version that pairs with Bioconductor 3.17, which the Docker
  image pins (`docker/Dockerfile.arm64:20-21`). Its source was downloaded for reading only
  to `~/data/mad4hatter_bench/ref_src/shortread_dl/ShortRead/`. Several key behaviors live in
  ShortRead, not dada2: `trimTails`, quality-encoding auto-detection, `srsort`/`srrank`, and
  `as(quality,"matrix")`.
- `script:N` is `/Users/mmurphy/Workspace/mad4hatter/bin/dada_overlaps.R` line N.

## 0. The script's data flow

- Inputs are per-sample×amplicon pairs `*_R1.fastq.gz` / `*_R2.fastq.gz`, sorted by path
  (`script:26-27`). Sample names are the basename up to `_R1` (`script:30`). Each dada2
  "sample" is therefore **one amplicon in one sample**.
- `filterAndTrim(..., maxN=0, maxEE=c(3,3), truncQ=c(5,5), rm.phix=TRUE, trimLeft=1, trimRight=c(0,0), minLen=75, matchIDs=TRUE)` (`script:40-45`).
  maxEE comes from `--maxEE`, an integer with default 3 (`script:16`).
- Files with 0 output reads are dropped (`script:47-48`).
- `learnErrors(F files)` and `learnErrors(R files)`, each with `MAX_CONSIST=10, randomize=TRUE`
  and default `nbases=1e8` (`script:50-51`). The script never calls `set.seed` anywhere.
- `dada(files, err, selfConsist=FALSE, pool="pseudo", BAND_SIZE=16, OMEGA_A=1e-120)` is run
  separately for F and for R (`script:60-61`). The defaults `--self-consist` absent and
  `--pool pseudo` apply.
- With `--concat-non-overlaps`, each sample×amplicon goes to one of two branches based on
  `insert_length + 10 < mean(nchar(dadaF$sequence)) + mean(nchar(dadaR$sequence))`. The mean
  is unweighted over the denoised sequences (`script:82-83, 87-104`).
  - Overlapping branch: `mergePairs(justConcatenate=FALSE, trimOverhang=TRUE, minOverlap=10, maxMismatch=--max-mismatch (default 0))`.
  - Non-overlapping branch: `justConcatenate=TRUE`.
  - Without the flag, everything goes through the overlapping parameters (`script:118-127`).
- `makeSequenceTable(mergers)` and then `removeBimeraDenovo(method="consensus", multithread=TRUE)`
  (`script:132-133`). Rows of the table are sample×amplicon.

---

## 1. filterAndTrim → fastqPairedFilter (paired mode)

`filterAndTrim` validates its inputs and then calls `fastqPairedFilter` once per file pair through
`mcmapply` (from source `R/filter.R:460-468`). Each pair of files is processed independently and
streamed in chunks of `n = 1e5` records (from source `R/filter.R:406` default, `R/filter.R:909-911`).
Scalar parameters are doubled to c(F, R) (from source `R/filter.R:889-896`). Filtering is
**per file pair**, so results don't depend on which other files are in the call (inferred).

Derived constants for this script (from source `R/filter.R:898-906`):
- `startF = startR = max(1, trimLeft+1) = 2`.
- `truncLen = 0`, so `endF = 0 < startF` → `NA`, which disables the truncLen length filter and
  truncation.

### Per-chunk pseudocode (exact order)

```
loop:
  fqF = yield(F stream, n=1e5); fqR = yield(R stream, n=1e5)        # filter.R:934-935
  if both empty: break                                               # filter.R:936
  reads_in += len(fqF)            # counts raw F records BEFORE matchIDs   filter.R:938

  # --- matchIDs (filter.R:940-991) ---
  if first chunk and id.field unset: detect id.field from the FIRST F record (see below)
  else: fqF = remainderF ++ fqF; fqR = remainderR ++ fqR            # filter.R:962-963
  idsF = field[id.field] of split(id, regex "\\s") for each F read  # filter.R:972
  idsR = same for R                                                  # filter.R:973
  (if "Old" CASAVA format: strip "#..." suffix from idsF only)       # filter.R:974-976
  lastF = max index i with idsF[i] in set(idsR) (0 if none)          # filter.R:977
  lastR = max index i with idsR[i] in set(idsF)                      # filter.R:978
  remainderF = fqF[lastF+1 ..]; remainderR = fqR[lastR+1 ..]         # filter.R:979-988
  fqF = fqF[idsF in set(idsR)]  (keeps F file order)                 # filter.R:989
  fqR = fqR[idsR in set(idsF)]  (keeps R file order)                 # filter.R:990
     # NOTE: pairing is positional after this filter. It assumes the same relative order
     # in F and R. Unmatched records before lastF/lastR are silently dropped. Unmatched
     # records after them carry to the next chunk. Records still unmatched at EOF are
     # dropped (loop exits at filter.R:936).
     # Duplicated IDs aren't deduplicated (%in% semantics).

  # orient.fwd = NULL → skipped (filter.R:994)
  # maxLen = Inf → skipped (filter.R:1009)

  # --- trimLeft (pair) ---
  keep = width(F) >= startF AND width(R) >= startR                   # filter.R:1015
  F = F[keep][startF..]; R = R[keep][startR..]   (drop first base)   # filter.R:1016-1019
  # trimRight = 0 → skipped (filter.R:1021-1030)

  # --- truncQ (per read) ---
  truncQ int 5 → quality char via encoding() of this chunk's quality class   # filter.R:1033-1040
  F = F[1 .. end_F], end_F = trimTails(F, k=1, a=char(5))            # filter.R:1041-1044
  R likewise                                                          # filter.R:1045-1048
  keep = width(F) > 0 AND width(R) > 0                               # filter.R:1052-1054

  # --- truncLen: endF/endR NA → no length filter, narrow(end=NA) no-op  filter.R:1057-1064

  # --- minLen (pair, AFTER trimLeft and truncQ) ---
  keep = width(F) >= 75 AND width(R) >= 75                           # filter.R:1066-1068

  # --- maxN (pair) ---
  keep = nonACGT(F) <= 0 AND nonACGT(R) <= 0                          # filter.R:1071-1072
     # .nFilter = alphabetFrequency(baseOnly=TRUE)[,"other"] <= maxN (filter.R:1291-1295):
     # any character other than A/C/G/T fails.

  # --- minQ: minQ=0 is not > truncQ=5 → skipped                      filter.R:1075,1078

  # --- maxEE (pair) ---
  keep = EE(F) <= 3 AND EE(R) <= 3                                   # filter.R:1074-1080

  # --- rm.phix (pair): drop if isPhiX(F) OR isPhiX(R)                 filter.R:1086-1097
  # rm.lowcomplex = 0 → skipped                                       filter.R:1100-1111

  reads_out += len(F); append F, R to gz outputs                      # filter.R:1113-1122
if reads_out == 0: delete both output files                          # filter.R:1134-1138
return (reads.in, reads.out)
```

Every keep step is a **pair AND**: if either read fails, the pair is dropped (from source,
the lines above).

### truncQ exact definition

- `trimTails(fq, k=1, a)` dispatches ShortReadQ → XStringQuality → BStringSet (from source
  `SR:R/methods-ShortReadQ.R:272-279`, `SR:R/methods-Misc.R:235-242, 203-233`).
- `a_map[c] = 1` iff byte(c) <= byte(a), over the alphabet of bytes 0..127 (from source
  `SR:R/methods-Misc.R:207-208, 225`).
- The C loop `trim_tails` with `successive=FALSE` and k=1 walks j = 0.. and stops at the
  **first** j where the quality char is ≤ `a`. It returns `end = j` (from source
  `SR:src/trim.c:79-88`). If no base fails, end = length.
- Rule: find the first position, after trimLeft, whose Q ≤ 5. **That base and everything after
  it is removed.** Positions before it are kept. If the first remaining base has Q ≤ 5, the read
  becomes 0-length and the pair is dropped (filter.R:1052).
- truncQ=5 to char: for FastqQuality (Phred+33), `encoding` maps chars 32..126 to -1..93
  (from source `SR:R/methods-QualityScore.R:257-263`), so 5 → `'&'` (ASCII 38). In bytes, the
  base fails iff its byte is ≤ 38.

### maxEE exact definition

- `qmat = as(quality(F), "matrix")` is an integer matrix with `Q = byte - 33` (FastqQuality) or
  `byte - 64` (SFastqQuality), padded with NA past each read's width (from source
  `SR:R/methods-QualityScore.R:222-224, 231-233`; `SR:src/alphabet.c:200-210`).
- `C_matrixEE`: `ee = 0.0; for j in 0..ncol: if NA break; ee += pow(10.0, -Q/10.0)` (from
  source `src/filter.cpp:35-48`). The sum is in double, left to right (5'→3'), over the
  positions **remaining after trimLeft + truncQ** (+ truncLen, a no-op here). The test is
  `ee <= maxEE` (from source `R/filter.R:1076,1079`).
- Rust: `ee += 10f64.powf(-(q as f64) / 10.0)` in position order. `-(q)/10.0` rounds the same
  way as C. `pow` vs `powf` both call the platform libm pow. Equality at the threshold could
  only differ if libm pow differs in the last ulp. Treat as negligible, but test it (inferred).

### Phred offset handling (important edge case)

- `qualityType = "Auto"` (from source `R/filter.R:406`). Each `yield()` builds a new
  `ShortReadQ(..., qualityType)` (from source `SR:R/methods-FastqStreamer.R:16-61`, line 60), so
  **detection runs per chunk** (per 1e5 records here, per 1e6 in derepFastq).
- `.qualityTypeAuto` looks at the first 10,000 quality strings of the chunk. It chooses
  **SFastqQuality (Solexa/+64)** iff `min byte > ':' (58)` **AND** `max byte > 'J' (74)`.
  Otherwise it chooses FastqQuality (+33) (from source `SR:R/methods-ShortReadQ.R:32-42`).
- If a chunk were detected as Solexa:
  - truncQ=5 maps to `'E'` (SFastqQuality encoding maps chars to -32.., restricted to -5..41;
    from source `SR:R/methods-QualityScore.R:265-271`).
  - EE would use Q = byte-64.
  - In dada, negative quals would make `dada()` stop (from source `R/dada.R:287-289`).
- Standard Illumina +33 data never has Q>41, so this shouldn't fire, but the Rust tool should
  assert it (inferred).

### matchIDs: Illumina ID parsing (from source `R/filter.R:941-958`)

- `id.sep = "\\s"` (regex whitespace), `id.field = NULL` (from source `R/filter.R:405`).
- Detection uses the first F record of the first chunk. The header (without `@`) is split on
  `\s`. For each field, `ncolon = length(gregexpr(":", field))`. A field with **zero** colons
  also yields 1, because gregexpr returns -1.
  - If `max(ncolon)==6` and exactly one field has 6 → "Current" (CASAVA 1.8+), and that field
    is the id. Example: `M00123:45:000000000-ABCDE:1:1101:15589:1331 1:N:0:1` → field 1.
  - Else if `max==4` and exactly one field has 4 → "Old"; the `#…` suffix is stripped from F
    ids only (filter.R:974-976).
  - Otherwise `stop()`. That includes headers with a UMI (7 colons).
- The field index found from that first F read is then applied to every F and R read.

### rm.phix: isPhiX (from source `R/filter.R:1180-1187`, `src/filter.cpp:7-32`)

- Defaults `wordSize=16, minMatches=2, nonOverlapping=TRUE` (filter.R:1180). fastqPairedFilter
  passes only `...`, which is empty here.
- Reference: `system.file("extdata","phix_genome.fa", package="dada2")`, which is
  `inst/extdata/phix_genome.fa` in the source tree. It holds a single record `>phix` of
  5386 bp, uppercase ACGT only (A 1291, C 1157, G 1254, T 1684), sha256
  `19beaeb235899980ec5019a475e25fc41dd6ea98a7bf7afb51dace28b73cc19a` (from source, file
  inspected).
- Both strands are checked: `C_matchRef` runs on the genome and on `rc(genome)`
  (Biostrings reverseComplement, `R/misc.R:272-280`).
- `C_matchRef(seqs, ref, 16, TRUE)`:
  ```
  ref_ext = ref + ref[0:16]                  # circularize
  K = { ref_ext[i:i+16] for i in 0..len(ref)-1 }   # 5386 16-mers, incl. wrap-around
  for each read s:
    hits = 0
    if len(s) < 16: hits = 0
    else:
      j = 0
      while j <= len(s)-16:
        if s[j:j+16] in K: hits += 1; j += 16   # then the for-loop's j++ ALSO runs
        j += 1
  ```
  After a hit the next window starts at **j+17**, not j+16 (from source `src/filter.cpp:24-28`).
  Reproduce this exactly.
- A read is phiX iff `hits_fwd >= 2 OR hits_rc >= 2`. The two counts are separate, not summed
  (filter.R:1186). Reads are the post-trim reads, and maxN guarantees they are ACGT only.

---

## 2. derepFastq and the derep-class (what dada/mergePairs consume)

### derepFastq (from source `R/sequenceIO.R:45-124`, `qtables2` 150-183)

```
per file: stream chunks of n=1e6 (qualityType Auto, per chunk)
  chunk → qtables2:
    drop 0-length reads (map NA for them)                              # 154-176
    srt = reads sorted by sequence (srorder), rank = srrank            # 160-161
    uniques (chunk) = one entry per distinct sequence, in SORTED order, value = count  # 162-167
    map (chunk) = per read (file order) index into chunk uniques       # 169-170
    cum_quals = rowsum(integer Q matrix of srt, group=rank)            # 178-181
                (integer sums per position, NA past the sequence length)
  merge chunks: existing sequences add counts/quals; new sequences APPEND in chunk order  # 73-93
derepQuals = cum_quals / counts            # mean Q per position, double     # 95
ord = order(counts, decreasing=TRUE)                                         # 98
uniques = uniques[ord]; quals = quals[ord,]; map = match(map, ord)           # 99-101
return as(list(uniques=, quals=, map=), "derep")                             # 110-111
```

Sorting details:
- `srorder` uses `qsort` with `stable_compare_Chars_holder`. That is `memcmp` on the
  DNAStringSet internal byte codes, shorter-prefix-first, with ties broken by original index
  (from source `SR:R/methods-Misc.R:36-52`, `SR:src/alphabet.c:239-261`).
- Biostrings DNA codes for A,C,G,T are increasing (1,2,4,8), so for ACGT-only data this is
  plain lexicographic A<C<G<T, shorter prefix first (inferred; the Biostrings encoding table
  isn't in the tree).
- `srrank` assigns each read the sorted position of the first member of its group (from source
  `SR:src/alphabet.c:306-329`).

Resulting **uniques order**:
- Decreasing abundance.
- Ties keep pre-sort order. R's `order()` on an integer vector uses the radix method, which is
  stable, including with `decreasing=TRUE` (inferred from R documentation; base R source is not
  in the tree).
- For any file under 1e6 reads (single chunk), the full order is
  **(count desc, then sequence lexicographic asc)**.
- For files over 1e6 reads, tie order is: sequences first seen in chunk 1 (lexicographic among
  them), then sequences new in chunk 2 (lexicographic), and so on.

`quals`:
- A numeric matrix, rows = uniques (same order), ncol = max read width in the file (which equals
  the max unique length), NA past each unique's length.
- Values are `(integer sum of Q over all reads of that unique) / count`. That is a single
  IEEE division of an exact integer by an integer, so there is no summation-order dependence
  (inferred from 84, 95, 180). In Rust, compute it with integer sums and one f64 division.

`map`:
- An integer vector, one entry per input read in file order. The value is a 1-based index into
  the final (sorted) `uniques`. NA marks zero-length reads, which can't occur here because
  minLen=75.

### What dada() reads from a derep object (from source `R/dada.R:172-173, 266-352`)

Accepted forms: a `derep`, a list of `derep` (each element must satisfy `is(x, "derep")`), or a
character vector of fastq paths. Paths are dereplicated with `derepFastq` defaults (n=1e6,
Auto) via `getDerep` (from source `R/sequenceIO.R:311-318`).

It uses only `$uniques` (names and values) and `$quals`. **`$map` is not used by dada().**
Validations:
- Every `names(uniques)` must be A/C/G/T only (dada.R:269-271; `src/evaluate.cpp:184-203`).
- `quals` non-NULL; `nrow(quals) == length(uniques)`; `ncol(quals) >= max nchar`; no NA within
  each unique's length; `min >= 0`; `ceiling(max) <= 250` (dada.R:273-291).
- In C, `t(quals)` must have **exactly** `maxlen` rows, so **`ncol(quals)` must equal the max
  unique length exactly** (from source `src/Rmain.cpp:69-74`).
- In C, all sequence lengths must be > 5 (KMER_SIZE) and < 9999 (from source
  `src/Rmain.cpp:64-65`, `src/dada.h:24,27`).
- `uniques` values go to `std::vector<int>` (Rmain.cpp:30). Pass an R **integer** vector.
- Order matters, because the C core tie-breaks on raw index:
  - The center is the first raw with the strict maximum reads (from source
    `src/cluster.cpp:371-386`).
  - b_bud picks the minimum p, ties go to the larger reads, then the first encountered
    (`src/cluster.cpp:284-308`).
  - The output representative sequence is the first max-reads raw (`src/error.cpp:19-34`).
  - So the hand-built `uniques` **must be in exactly derepFastq's order** (inferred).

### Hand-constructed derep objects

Yes, they work. Build them as derepFastq does: `as(list(uniques=<named integer>,
quals=<numeric matrix>, map=<integer>), "derep")` (from source `R/sequenceIO.R:110-111`;
the class is just `setClass("derep", contains="list")`, `R/allClasses.R:17`). There's no S4
validity method. All checks are the runtime ones listed above. Name the list of derep objects
with the sample names, because `names(dada output) <- names(derep)` (dada.R:477), and the script
derives amplicon names from them.

### mergePairs requirements on derep (from source `R/paired.R:112-122`)

- `getDerep(derepF[[i]])$map` and the R map must be R **integer** vectors (`is.integer`, so
  double fails).
- `length(mapF) == length(mapR)`.
- `max(mapF, na.rm=TRUE) == length(dadaF$map)` (number of uniques given to dada), and the
  same for R.
- F and R maps must index reads in the **same pair order** (position k in both = read pair
  k). `uniques`/`quals` aren't read by mergePairs.

### learnErrors with derep objects (from source `R/errorModels.R:244-274`)

- It accepts a single derep or a list of derep (errorModels.R:251, 256-257), or file paths
  (dereplicated with `derepFastq(qualityType=…)`, errorModels.R:259).
- `if (randomize) fls <- sample(fls)` (errorModels.R:254). This is a permutation of the input
  vector/list using R's RNG.
- Then it walks the permuted list, accumulating `NBASES += sum(uniques * nchar(names))`, and
  stops right after the file that makes `NBASES > nbases (1e8)` (errorModels.R:255-266). The
  learning set is the shortest prefix of the permutation whose total bases exceeds 1e8, or all
  files.
- It runs `dada(drps, err=NULL, selfConsist=TRUE, MAX_CONSIST=10, OMEGA_C=0, multithread)` with
  default OMEGA_A=1e-40, *not* the 1e-120 used later (errorModels.R:271-272; `R/dada.R:2`).
  It returns `getErrors(dds, detailed=TRUE)`, a list with `$err_out` (errorModels.R:273,
  301-333).
- Reproducibility:
  - The subset is reproducible given the same RNG state **and** the same input order and
    length, because `sample()` permutes positions (inferred).
  - The script never seeds, so **the current pipeline's error model is non-reproducible run to
    run whenever a direction's total filtered bases exceed 1e8** (inferred).
  - If the total is ≤ 1e8, all files are used. The result is then independent of order and
    seed, because each sample is denoised independently and the transition counts are integer
    sums (inferred from dada.R:266-368, errorModels.R:373-382).
- Note on the dada matrix after learning: during learnErrors the initial matrix has
  `ncol = max(41, qmax+1)` per sample (dada.R:297-299). The learned matrix has ncol = max over
  the learning samples (accumulateTrans, errorModels.R:373-382).

---

## 3. dada(): core behavior for these arguments

### Option handling

- `opts` = defaults (dada.R:1-26) overridden by `...`: BAND_SIZE=16 (already the default),
  OMEGA_A=1e-120. Other relevant defaults: OMEGA_P=1e-4, OMEGA_C=1e-40, USE_KMERS=TRUE,
  KDIST_CUTOFF=0.42, MATCH=5, MISMATCH=-4, GAP_PENALTY=-8, VECTORIZED_ALIGNMENT=TRUE,
  GAPLESS=TRUE, GREEDY=TRUE, MIN_FOLD=1, MIN_HAMMING=1, MIN_ABUNDANCE=1, MAX_CLUST=0,
  PSEUDO_PREVALENCE=2, PSEUDO_ABUNDANCE=Inf, DETECT_SINGLETONS=FALSE (from source
  `R/dada.R:2-26, 155-163`).
- `err` is validated by `getErrors(err, enforce=TRUE)`. For a learnErrors list this returns
  `$err_out` (dada.R:204; errorModels.R:316-317).
- `multithread = cores` (numeric) → `setThreadOptions(numThreads=cores)` and multithread=TRUE
  (dada.R:242-244). The parallel compare path is always used (cluster.cpp:152-204).
  - `compute_lambda` and `compute_lambda_ts` do the same product in the same order (from
    source `src/pval.cpp:92-141, 144-197`).
  - Thread count shouldn't change results (inferred).

### pool = "pseudo" with selfConsist = FALSE: exact procedure

The setup (from source `R/dada.R:186-196, 250-405`):
- If `length(derep) <= 1`, then `pool <- FALSE` **before** the pseudo check. A single-sample call
  never does pseudo pooling (dada.R:187).
- Otherwise `pseudo = TRUE`, `pool = FALSE`.
- `nconsist = 1` (err supplied).

```
PASS 1 (nconsist = 1):
  errs[[1]] = err_in (learnErrors output)                       # 264
  for each sample i (in list order):                            # 266
    erri = err; extend columns by repeating the last column if ncol < ceiling(max qual)+1   # 300-313
    res_i = dada_uniques(seqs, abunds, prior = seq %in% c(priors=∅, pseudo_priors=∅), erri, t(quals), ...)  # 335-352
    trans_i = res_i$subqual (integer 16 × ncol(erri) matrix)    # 361
  cur = accumulateTrans(trans_1..n)    # integer elementwise sum, padded to max ncol   # 368; errorModels.R:373-382
  err = loessErrfun(cur)   (tryCatch → NULL on error)           # 371-381   <-- ERR IS REPLACED
  not selfConsist, but pseudo && nconsist < 2 → do not break    # 391-395
  st = makeSequenceTable(list of res_i$clustering)              # 399
  pseudo_priors = colnames(st)[ colSums(st>0) >= 2  |  colSums(st) >= Inf ]   # 400
  nconsist = 2
PASS 2 (nconsist = 2):
  errs[[2]] = err   # = loessErrfun(cur from PASS 1), NOT the learnErrors matrix
  for each sample i:
    erri = err (+ column extension as above)
    res_i = dada_uniques(..., prior = seq %in% pseudo_priors, erri, ...)
  cur = accumulateTrans(...); err = loessErrfun(cur)  (only affects $err_out)
  break
OUTPUT from PASS 2 only:                                        # 419-440
  $denoised = getUniques($clustering); $clustering; $sequence; $quality; $map; $trans; $pval
  $err_in = errs[[1]] (the learnErrors matrix, which is misleading); $err_out = final loess fit
```

Key consequences (inferred from the lines above):
1. **The error matrix used for the final (pass-2) denoising is `loessErrfun` of the pass-1
   transition counts summed over *every sample in the `dada()` call*.** It isn't the learnErrors
   matrix.
2. If `loessErrfun` throws in pass 1 (for example, too few reads), `err` becomes NULL and pass 2
   fails at `ncol(erri) < qmax+1` (dada.R:303). A pseudo-pooled call with very few reads can
   therefore error.
3. Pseudo-priors are the pass-1 denoised sequences present (abundance > 0) in ≥ 2 samples of
   the call. Priors act only through `b_bud`'s prior branch with `OMEGA_P=1e-4`, using a
   non-conditional Poisson p-value (`src/cluster.cpp:300-346`, `src/pval.cpp:44-64, 86`).
4. Each sample is denoised independently within a pass. Sample **order** in the list doesn't
   affect any sample's result: the integer sums are commutative, and the prevalence counting
   doesn't depend on order. The **set** of samples matters through (1) and (3).

### Per-sample C++ core (dada_uniques → run_dada)

Summarized from source `src/Rmain.cpp:30-336`, `src/cluster.cpp`, `src/pval.cpp`:
- One Raw per unique, in input order. Quals are rounded once to `uint8_t` with C `round()`
  (half away from zero) (from source `src/containers.cpp:31-34`).
- `b_init` puts all raws in cluster 0 and makes the center the first raw with the strict
  maximum reads (containers.cpp:111-137; cluster.cpp:371-386).
- Each raw is compared to the center (kmer screen, then banded vectorized NW, BAND_SIZE=16).
  `lambda = Π_pos err[transition(pos), roundedQ(pos)]`, multiplied left to right
  (pval.cpp:144-197).
- Abundance p-value, `b_p_update` (pval.cpp:14-40, 44-89):
  - `ppois(reads-1, λ·cluster_reads, lower=FALSE)`, divided by `1-exp(-E)` unless the raw is a
    prior.
  - Singletons that aren't priors get p=1.
- `b_bud` takes the global minimum p (ties: more reads, then first encountered).
  - If `p·nraw < OMEGA_A`, it splits the raw off as a new cluster.
  - Else, if the min-p *prior* raw has `p < OMEGA_P`, it splits that one.
  - Then `b_compare` runs against the new center and `b_shuffle2` moves raws to the cluster with
    the highest `λ·reads`, at most 10 rounds (cluster.cpp:206-350; Rmain.cpp:316-331).
- Output:
  - `map[u]` = cluster index, or **NA if the unique's final p < OMEGA_C (1e-40)** (uncorrected)
    (Rmain.cpp:240-279).
  - `clustering$abundance` = sum of reads of *corrected* raws (error.cpp:52-66).
  - `subqual`/`trans` = integer counts of center→raw transitions by rounded raw quality,
    corrected raws only, gaps excluded (error.cpp:131-172).

### Quality handling (question 5)

- The C++ core uses **rounded integer** quals: `(uint8_t) round(mean_q)` (containers.cpp:34;
  dada.h:67 comment "the rounded average qualities"). They index error-matrix columns directly
  (pval.cpp:114, 166, 191). There's no interpolation.
- The R-side column extension uses `ceiling(max(quals))` (dada.R:290). A mean of 40.2 rounds
  to 40 but still forces ncol ≥ 42. That changes `trans` ncol and therefore the column set
  `loessErrfun` sees (inferred).
- Float-order dependence:
  - derep means are integer-sum/count (exact).
  - λ is a fixed-order product.
  - `trans` and `accumulateTrans` are integer.
  - `loessErrfun` uses R `loess` (deterministic for identical input on the same platform,
    inferred).
  - The only order-sensitive float sum is the clustering `$pval` column (error.cpp:105-119),
    which nothing downstream uses.
  - So no summation-order sensitivity, provided derep quals are bit-identical to `sum/count`
    (inferred).

---

## 4. mergePairs (from source `R/paired.R:92-202`)

Per sample i:
```
rF = dadaF$map[mapF]    # per read: F cluster index or NA     (121)
rR = dadaR$map[mapR]                                          (122)
pairdf = data.frame(sequence="", abundance=0, forward=rF, reverse=rR)
ups = unique(pairdf)    # distinct (F,R) pairs in order of first appearance in READ order (125)
ups = ups[!is.na(forward) & !is.na(reverse)]                  (126-127)
Fseq = dadaF$clustering$sequence[ups$forward]
Rseq = rc(dadaR$clustering$sequence[ups$reverse])     # R is reverse-complemented (138-139)
if justConcatenate:
   sequence = Fseq + "NNNNNNNNNN" + Rseq   (10 N; list column via mapply SIMPLIFY=FALSE) (142-143)
   nmatch=nmismatch=nindel=0, prefer=NA, accept=TRUE                                (144-148)
else:
   alignment scores: maxMismatch==0 → MATCH=1, MISMATCH=-64, GAP=-64; else 1/-8/-8      (153-160)
   al = nwalign(Fseq, Rseq, band=-1) → C_nwalign(endsfree=TRUE) → nwalign_endsfree  (159; misc.R:179-191; evaluate.cpp:18-61)
   (nmatch, nmismatch, nindel) = C_eval_pair(al): counts inside the region after leading and before trailing end-gaps  (161-164; evaluate.cpp:73-113)
   prefer = 1 + (R.n0 > F.n0)  (2 only if the reverse cluster's n0 is strictly greater)  (165)
   accept = nmatch >= minOverlap(10) AND nmismatch+nindel <= maxMismatch(0)             (166)
   sequence = C_pair_consensus(al_F, al_R, prefer, trimOverhang=TRUE)                    (168)
abundance = table(forward, reverse)[cbind(ups$forward, ups$reverse)]                    (175-176)
   # = number of read pairs with exactly this (F cluster, R cluster); pairs with NA on
   #   either side are excluded. The table is indexed positionally, which equals the
   #   cluster index because every cluster 1..n has ≥1 non-NA read (its center), so all
   #   levels are present (inferred).
sequence[!accept] = ""
ups = ups[order(abundance, decreasing=TRUE)]   # stable: ties keep first-appearance order (185)
ups = ups[accept]                               # returnRejects=FALSE (190)
```

`nwalign_endsfree` (from source `src/nwalign_endsfree.cpp:76-216`):
- Full DP (band=-1). The first row and column are 0 (free leading gaps).
- In the last row, the left move is free. In the last column, the up move is free (free
  trailing gaps).
- Ties prefer **up (gap in s2) > left (gap in s1) > diagonal** (lines 147-156). Traceback starts
  from (len1, len2).

`C_pair_consensus` (from source `src/evaluate.cpp:124-174`):
- Columns where the bases agree, or where one side is a gap, take the non-gap base.
- On a mismatch the `prefer` side wins.
- With trimOverhang, columns before F's first base and after R's last base are blanked.
- Gaps are then removed.

The return value is a list of data.frames named by `names(dadaF)`. A single sample returns a
bare data.frame (paired.R:199-200). The script only guards the non-overlap case against this
(`script:111-115`). If `mergers.overlap` is a single data.frame, `c()` would splice its columns,
which is a latent bug (inferred).

---

## 5. makeSequenceTable and removeBimeraDenovo(method = "consensus")

`makeSequenceTable` (from source `R/multiSample.R:31-55`):
- `unqs = lapply(mergers, getUniques)`. For a data.frame this gives
  `as.integer(abundance)` named by `sequence` (misc.R:42-44).
- **Duplicate merged sequences within one sample are summed via `tapply`**, whose output is
  re-sorted by name (misc.R:53-56).
- Columns are unique sequences in first-appearance order (rows in list order, within a row in
  mergers order), then `order(colSums, decreasing=TRUE)`, which is stable (inferred).
- Rows are `names(mergers)`. The type is an integer matrix.

`removeBimeraDenovo(seqtab, method="consensus", multithread=TRUE)` →
`isBimeraDenovoTable(seqtab, minSampleFraction=0.9, ignoreNNegatives=1, minFoldParentOverAbundance=1.5, minParentAbundance=2, allowOneOff=FALSE, maxShift=16)`
(from source `R/chimeras.R:294-336, 220-248`). It requires an integer matrix with unique column
names (chimeras.R:222-225).

```
for each column j (candidate sequence):                  # chimera.cpp:103-171
  nsam = 0; nflag = 0
  for each row i with x[i,j] > 0:
    nsam++
    parents = { k : x[i,k] > 1.5 * x[i,j]  AND  x[i,k] >= 2 }     (same row only)
    for each parent k: align j vs k (nwalign_vectorized2, MATCH 5 / MISMATCH -4 / GAP -8,
        end-gap penalty 0, band 16), get_lr → (left, right) exact-match coverage from each end;
        if left+right >= len(j) the parent is ignored (left=right=0)       # 122-142, 228-269
    max_left = max over parents of left; max_right = max over parents of right
    if max_left + max_right >= len(j): nflag++
  bimera(j) = nflag >= nsam  OR  (nflag > 0 AND nflag >= (nsam - 1) * 0.9)  # chimeras.R:240-243
drop bimera columns
```

- Each pair (j, k) is aligned at most once per column and reused across rows (lefts[k] cache).
  The result doesn't depend on row or column order. Threading only splits columns.
- Parent eligibility is **per row**. In this pipeline a row is one amplicon in one sample, so a
  sequence's candidate parents always come from the same amplicon.
- Cross-row coupling exists only through `nsam`/`nflag` for a column present in several rows
  (inferred).

---

## 6. Derep hand-off interface (Rust → R)

For each sample×amplicon `s` and direction d ∈ {F, R}, Rust emits:

| Field | Type in R | Exact semantics |
|---|---|---|
| `uniques` | named **integer** vector | Names: ACGT sequences of the filtered reads. Values: counts. Order: count desc, ties by sequence lexicographic asc (A<C<G<T, prefix first). For a file of over 1e6 reads, the chunked tie rule in §2 applies; prefer reproducing the single-chunk rule only if every sample×amplicon has ≤ 1e6 reads, and assert it. |
| `quals` | numeric (double) matrix, nrow = length(uniques), **ncol = max unique length exactly** | `[u, p] = (Σ_reads-of-u Q_p as integer) / count_u` as one f64 division. NA for p > len(u). Q = byte−33. |
| `map` | **integer** vector, length = number of filtered pairs | Per filtered pair in output order, the 1-based index into `uniques`. F and R maps use the same pair order. |

Wrap with `as(list(uniques=, quals=, map=), "derep")`, and name the list by sample name (the
`sample.names` used today).

The Rust filter must produce the same surviving reads, in the same order, as §1. The order
matters only for `map`, which affects only tie order in mergePairs output, which affects
seqtab column order and the downstream allele numbering in the script (`script:159-166`).

---

## 7. Can per-amplicon execution reproduce current results exactly?

**Not by calling the same functions per amplicon.** It can be done exactly with an explicit
orchestration.

| Stage | Partition-invariant? | Why |
|---|---|---|
| filterAndTrim | **Yes** | Strictly per file pair (§1). |
| learnErrors | **No, if run per amplicon** | It learns from a random subset of *all* sample×amplicon files, up to 1e8 bases (§2). Fix: run it **once globally** on the same ordered list of the same derep objects. Still non-reproducible against historical runs when a direction has > 1e8 bases, because the script never seeds the RNG. With ≤ 1e8 bases it's deterministic. |
| dada pass 1 | Yes, given the same `err` | Samples are independent (§3). |
| dada pass 2 error matrix | **No** | `err₂ = loessErrfun(Σ_all samples trans₁)` across every F (or R) file in the call. Per-amplicon calls fit a different loess per amplicon. |
| pseudo-priors | Yes, *iff* no pass-1 denoised sequence appears in files of two different amplicons | Prevalence ≥ 2 is counted across all files in the call. Shared sequences across amplicons (for example amplicons sharing a primer or start, or identical truncated R1/R2) would add priors globally that per-amplicon runs miss. |
| single-sample amplicons | **No, under naive per-amplicon pseudo** | `dada()` with one derep disables pseudo (dada.R:187), so it would use the learnErrors matrix with no priors. Globally that sample used err₂ and global priors. |
| mergePairs | Yes | Per sample. |
| makeSequenceTable / consensus chimeras | Yes, given disjoint sequences across amplicons | Parents are same-row only. nsam/nflag only couple rows that share a column. Relative column order within an amplicon is preserved when the table is restricted, provided rows keep their global relative order (inferred). |

### Exact-reproduction recipe (per amplicon, using public API plus one internal helper)

Do this separately for F and for R:
1. `err₁ = learnErrors(<all derep objects, same order as today's sorted file list>, multithread, MAX_CONSIST=10, randomize=TRUE)`, with the same RNG state. Cross-check: for a dataset with ≤ 1e8 bases per direction, it must equal today's matrix exactly.
2. **Pass 1, per amplicon:** `d1_a = dada(dereps_a, err=err₁, selfConsist=FALSE, pool=FALSE, BAND_SIZE=16, OMEGA_A=1e-120, multithread)`.
   - With pool=FALSE and no priors, each sample is computed exactly as in pseudo pass 1.
   - The trailing loess fit is wrapped in tryCatch, so it's harmless.
   - A one-sample call returns a bare `dada` object, so re-wrap it in a list.
3. **Global step:**
   - `trans_all = dada2:::accumulateTrans(lapply(all d1, `[[`, "trans"))`. `accumulateTrans` isn't exported, but it's a trivial integer sum padded to max ncol with colnames 0..ncol−1.
   - `err₂ = loessErrfun(trans_all)` (exported).
   - `st = makeSequenceTable(lapply(all d1, `[[`, "clustering"))`.
   - `pp = colnames(st)[colSums(st > 0) >= 2]`.
   - Only samples that were in today's single dada() call should be included: the files with `reads.out > 0`.
4. **Pass 2, per amplicon:** `d2_a = dada(dereps_a, err=err₂, selfConsist=FALSE, pool=FALSE, priors=pp, BAND_SIZE=16, OMEGA_A=1e-120, multithread)`.
   - Prior flags become `names %in% c(pp, ∅)`, identical to pseudo pass 2 (dada.R:183, 335).
   - `getErrors(err₂, enforce=TRUE)` returns the matrix unchanged. loessErrfun clamps to [1e-7, 0.25], so the 0..1 checks pass.
   - `$denoised/$clustering/$map` will match. `$err_in/$err_out` won't, and nothing downstream uses them.
   - Passing the full global `pp` instead of a per-amplicon subset is the safest exact choice.
5. mergePairs per sample, then concatenate per-amplicon results in the global sample order, then `makeSequenceTable` and `removeBimeraDenovo` (globally, or per amplicon if the disjointness assertion below holds).

Steps 2-4 are a barrier: every amplicon's pass 1 must finish before any pass 2 starts. That
limits how far per-amplicon parallelism goes, but it costs no exactness.

Assertions to add:
- No pass-1 denoised sequence appears under two different amplicons. Run this check separately
  for F and for R.
- No merged sequence appears in rows of two different amplicons.
- Every chunk is detected as Phred+33.
- No file has over 1e6 reads (or implement the chunked tie order).

---

## 8. Open questions

1. **RNG in learnErrors.** The script never calls `set.seed`. Do any production or benchmark
   datasets exceed 1e8 filtered bases per direction? If yes, today's outputs are not
   reproducible run to run, and "exact" must be defined against a seeded reference run. Check
   the per-direction total `sum(reads.out × length)` for `pipeline_test_dataset` and `AE_RND3`.
2. **Cross-amplicon sequence sharing**, which decides whether priors and chimera calls are
   partition-invariant. Verify empirically on the pass-1 outputs. It's most likely for R1 (or
   R2) reads of amplicons that share a primer and start position.
3. **R `order(decreasing=TRUE)` stability for integer vectors** (radix method). Inferred from R
   docs, not read from source. A one-line test against `derepFastq` on a real file would
   confirm the derep tie order.
4. **Biostrings DNA byte codes** (A<C<G<T under memcmp). Inferred, and it doesn't matter for
   ACGT-only data if the codes are monotone. Confirm with a derep test.
5. **libm `pow` parity** for maxEE at the threshold (Rust vs R on the same machine). Cheap to
   test on all 94 Q values.
6. **Whether R-side quality columns beyond the error matrix occur**: does max mean Q exceed 40
   (40.x triggers `ceiling` → column extension)? This affects pass-2 loess input. It's
   reproduced automatically if derep quals are bit-identical, but worth knowing.
7. **ID format.** CASAVA 1.8+ with exactly one 6-colon field is assumed. If the Rust tool pairs
   strictly by position, confirm that inputs never have F/R membership differences (cutadapt
   paired output should guarantee this). Otherwise replicate the `%in%` plus remainder
   semantics in §1.
8. **Thread-count invariance.** Inferred from code (deterministic per-index work). Not
   empirically verified.

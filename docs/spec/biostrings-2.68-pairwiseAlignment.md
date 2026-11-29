# Biostrings 2.68.1 `pairwiseAlignment`: behavioral spec for mad4hatter `align_to_reference.R`

Scope: the single call in `bin/align_to_reference.R`:

```r
sigma <- nucleotideSubstitutionMatrix(match = 2, mismatch = -1, baseOnly = TRUE)
aln <- pairwiseAlignment(refseq, str_remove_all(asv, "N"), substitutionMatrix = sigma,
                         gapOpening = -8, gapExtension = -5, scoreOnly = FALSE)
patt <- c(alignedPattern(aln), alignedSubject(aln))
# refseq_out = patt[1], hapseq = patt[2], score = score(aln), indels = total '-' count
```

Source: `Biostrings_2.68.1.tar.gz` from Bioconductor 3.17, unpacked at
`~/data/mad4hatter_bench/ref_src/biostrings/Biostrings/` (DESCRIPTION: `Version: 2.68.1`).
Paths below are relative to that directory.

Tags: **[src file:line]** means read from source. **[emp]** means confirmed by an R experiment against the installed
Biostrings 2.68.1 (`~/data/mad4hatter_bench/native/Rlib`). **[inf]** means inferred.

Experiment scripts and outputs: `~/data/mad4hatter_bench/spec/experiments/`
(`pa_experiments.R`, `model.py` (Python reference model), `gen_pairs.py`, `gen_long.py`, `r_batch.R`,
`pairs*.txt`, `r_out.tsv`/`r_long.tsv` (R outputs), `model_out.tsv`/`model_long.tsv`).

---

## 0. Dispatch path

- `pattern` is a `DNAStringSet`, `subject` is a `character`. Method `("ANY","ANY")` applies. Both are converted with
  `XStringSet(seqtype, x)`, which turns the character subject into a `DNAStringSet`. **[src R/pairwiseAlignment.R:526-548]**
- `substitutionMatrix` is non-NULL, so the path is `mpi.XStringSet.pairwiseAlignment`, then `XStringSet.pairwiseAlignment`
  (no MPI, single pattern), with `useQuality <- FALSE`. Quality-based scoring is **not** used.
  **[src R/pairwiseAlignment.R:550-556, 404-413, 141]**
- `type = "global"` gives `typeCode = 1`. For global, `align1Info.endGap = align2Info.endGap = 1`, so end gaps are
  penalized on both sequences. align1 is the pattern (refseq) and align2 is the subject (ASV).
  **[src R/pairwiseAlignment.R:118-120; src/align_pairwiseAlignment.c:670-676, 832]**

## 1. Gap scoring model

- `gapOpening <- as.double(abs(gapOpening))` and `gapExtension <- as.double(abs(gapExtension))`. The sign is discarded:
  -8 becomes 8 and -5 becomes 5. **[src R/pairwiseAlignment.R:121, 124]**
- In C, both values are converted to `float` (32-bit). **[src src/align_pairwiseAlignment.c:640-641]**
- Opening a gap from a non-gap state costs `gapOpening + gapExtension`. Extending costs `gapExtension`.
  **[src src/align_pairwiseAlignment.c:301, 495-514]**
- **A gap of length k costs `open + k*ext = 8 + 5k`.** The first gap position pays open plus one extension:
  k=1 costs 13, k=2 costs 18, k=10 costs 58. **[src :301,437,440,447,450] [emp]**: `AAAAC` vs `AAAC` scores 4·2 − 13 = −5,
  `AAAAC` vs `AAC` scores 3·2 − 18 = −12, and the long deletion of 10 scores 7·2 − 58 = −44.
- End gaps (leading or trailing) are penalized identically to interior gaps for global alignment. The boundary rows are
  initialized to `-open - k*ext`. The `noEndGap` branches are inactive for global.
  **[src :270-282, 302, 406, 518-543] [emp]**: `ACGTACGT` vs `CGTACGT` scores 7·2 − 13 = 1.
- A gap in the pattern can directly follow a gap in the subject, and vice versa. That switch pays a fresh open.
  **[src :502-503, 512-513]** With these parameters, such an adjacent I/D pair is never optimal, because replacing it
  with a mismatch is always cheaper. **[inf]**
- Degenerate case: an empty subject (an ASV that is all N) returns a score of `-open - n1*ext` with no traceback
  **[src :251-264]**. However, `alignedPattern()` then **errors** ("Invalid sequence coordinates") **[emp]**, so the R
  script would crash on that input. The Rust code should mirror this as an error, or the caller should handle it.

## 2. Substitution scoring

- `nucleotideSubstitutionMatrix(match=2, mismatch=-1, baseOnly=TRUE)` computes
  `abs(match)*submat - abs(mismatch)*(1-submat)` over the letters `A C G T` (identity, because baseOnly is set).
  **[src R/pairwiseAlignment.R:23-24, 34-41, 50]** The result is: diagonal = 2, off-diagonal = -1. **[emp]** (printed matrix):
  ```
     A  C  G  T
  A  2 -1 -1 -1
  C -1  2 -1 -1
  G -1 -1  2 -1
  T -1 -1 -1  2
  ```
- The matrix is restricted to `intersect(alphabet letters, rownames)`, which is A, C, G, T. The lookup table maps only
  these 4 letters. `fuzzyMatrix` is the identity, and the substitution array's 3rd dimension holds two identical copies
  of the matrix, so the fuzzy index has no effect. **[src R/pairwiseAlignment.R:158-178]**
- Any other letter in either sequence (N, IUPAC codes, `-`, `+`, `.`) raises `error("key %d not in lookup table")`.
  **[src src/align_pairwiseAlignment.c:35-41, 475-477]**
  **[emp]**: ref `ACGTNCGT` gives `ERROR: key 15 not in lookup table`, and ref `ACGTRCGT` gives `key 5`.
  An N in the **reference** therefore makes the R step fail. N in the ASV is stripped beforehand by `str_remove_all`,
  but only uppercase `N` is stripped. A lowercase `n` would become `N` and then error. **[inf]**
- Lowercase input: the DNA codec maps lowercase letters to their uppercase codes
  **[src R/XStringCodec-class.R:158-166]**. The stored sequences are uppercase, and the **output aligned strings are
  uppercase** even if the FASTA or ASV was lowercase. **[emp]**: ref `acgtACGT` gives `refseq=ACGTACGT`, and subject
  `acgtacgt` gives `hapseq=ACGTACGT`. The Rust code must uppercase both inputs before aligning.
- Scores are computed in `float` (f32) **[src :225-226, 268-269, 303, 708-709]**. With integer parameters and
  sequences of a few hundred bp, every value is an exactly representable integer. **[inf]**

## 3. DP recurrence and traceback

### 3.1 Coordinates: the DP runs on reversed strings
The column loop runs `jElt = n2-1` down to 0, and the row loop runs `iElt = n1-1` down to 0
**[src :400, 474]**. DP cell `(i, j)` therefore scores the alignment of the **suffixes**
`P[n1-i..]` and `S[n2-j..]`. The traceback starts from the full strings and walks **left to right through the original
strings** **[src :145-147, 191]**. As a result, every tie-break below is decided at the leftmost point first. Ties
prefer emitting a substitution column now, which pushes gaps as far **right** as possible. **[emp]** (§3.5)

### 3.2 Three matrices (Gotoh)
`S` = the next column (leftmost) is P-char vs S-char. `D` ("DELETION") = the next column is gap in the pattern vs
S-char (consumes the subject). `I` ("INSERTION") = the next column is P-char vs gap in the subject (consumes the
pattern). **[src :266-267, 166-182, 149-165]**

Initialization **[src :270-282, 405-407]**, with O=8, E=5:
```
S(0,0)=0      D(0,0)=-O      I(0,0)=-O
S(i,0)=-inf   D(i,0)=-inf    I(i,0)=-O-i*E        (i>=1)
S(0,j)=-inf   I(0,j)=-inf    D(0,j)=-O-j*E        (j>=1)
```

Recurrence for i in 1..=n1 and j in 1..=n2, with `v = sub(P[n1-i], S[n2-j])` **[src :485-514]**:
```
# S, with ties broken S > D > I
if S(i-1,j-1) >= max(D(i-1,j-1), I(i-1,j-1)):   tS=S; S(i,j)=S(i-1,j-1)+v
elif D(i-1,j-1) >= I(i-1,j-1):                  tS=D; S(i,j)=D(i-1,j-1)+v
else:                                           tS=I; S(i,j)=I(i-1,j-1)+v

# D (from cell (i, j-1)): extend only if STRICTLY better; ties open from S, then from I
if D(i,j-1) > max(S(i,j-1), I(i,j-1)) - O:      tD=D; D(i,j)=D(i,j-1)-E
elif S(i,j-1) >= I(i,j-1):                      tD=S; D(i,j)=S(i,j-1)-O-E
else:                                           tD=I; D(i,j)=I(i,j-1)-O-E

# I (from cell (i-1, j)): extend only if STRICTLY better; ties open from S, then from D
if I(i-1,j) > max(S(i-1,j), D(i-1,j)) - O:      tI=I; I(i,j)=I(i-1,j)-E
elif S(i-1,j) >= D(i-1,j):                      tI=S; I(i,j)=S(i-1,j)-O-E
else:                                           tI=D; I(i,j)=D(i-1,j)-O-E
```
The trace pointer of cell (i,j) is stored at trace index (i-1, j-1), and it names the **state of the predecessor
cell**. **[src :426-453 (local), 486-513 (global)]**

### 3.3 Start of traceback and score
At the full-string cell (n1,n2), the starting state is chosen with S > D > I priority **[src :554-566]**:
```
if S(n1,n2) >= max(D,I): state=S, score=S(n1,n2)
elif D(n1,n2) >= I:      state=D, score=D(n1,n2)
else:                    state=I, score=I(n1,n2)
```

### 3.4 Traceback walk
The walk begins at `(a, b) = (n1-1, n2-1)` (trace index, i.e. cell (n1,n2)) **[src :145-146]**. It loops while
`a >= 0 && b >= 0` **[src :147]**:
- state S: emit column (P[n1-1-a], S[n2-1-b]); state = tS[a,b]; a--, b--   **[src :183-199]**
- state D: emit column ('-', S[n2-1-b]); state = tD[a,b]; b--              **[src :166-182]**
- state I: emit column (P[n1-1-a], '-'); state = tI[a,b]; a--              **[src :149-165]**

When either sequence is exhausted, the walk stops. The remaining characters of the other sequence become a trailing
end gap **[src :147; R/PairwiseAlignments-class.R:296-313]**. Leading end gaps are runs of I with `b == n2-1` or runs
of D with `a == n1-1`. These are not counted as indels. Instead, they advance `startRange` **[src :151-153, 168-170]**.

### 3.5 Effective tie-break rules, in original left-to-right terms **[src + emp]**
1. When a substitution column and a gap column give equal totals at the current position, **take the substitution
   now**, pushing the gap right. Among gaps, a gap in the pattern (D) beats a gap in the subject (I).
2. Inside a gap, if continuing the gap and closing it (next column a substitution) give equal totals, **close it**
   (the strict `>` in the extend test).
3. The result is that indels in homopolymers and STRs are placed at the **rightmost** equivalent position. A
   mismatch-vs-mismatch placement ambiguity puts the mismatch at the leftmost position. An end-gap placement ambiguity
   puts the gap at the end.

Crafted experiments (`pa_experiments.R`), showing R output verbatim **[emp]**:

| ref (pattern) | asv (subject) | refseq out | hapseq out | score |
|---|---|---|---|---|
| AAAAC | AAAC | AAAAC | AAA-C | -5 |
| AAAC | AAAAC | AAA-C | AAAAC | -5 |
| ACGTTTGA | ACGTTGA | ACGTTTGA | ACGTT-GA | 1 |
| ACGTTGA | ACGTTTGA | ACGTT-GA | ACGTTTGA | 1 |
| CAAAA | CAAA | CAAAA | CAAA- | -5 |
| AAAAC | AAC | AAAAC | AA--C | -12 |
| ACACACGT | ACACGT | ACACACGT | ACAC--GT | -6 |
| ACGT | ACGT | ACGT | ACGT | 8 |
| ACGT | AGGT | ACGT | AGGT | 5 |
| ACGTACGT | CGTACGT | ACGTACGT | -CGTACGT | 1 |
| ACGTACGT | ACGTACG | ACGTACGT | ACGTACG- | 1 |
| CGTACGT | ACGTACGT | -CGTACGT | ACGTACGT | 1 |
| ACGTACG | ACGTACGT | ACGTACG- | ACGTACGT | 1 |
| ACGTAAAAAAAAAACGT | ACGTCGT | ACGTAAAAAAAAAACGT | ACGT----------CGT | -44 |
| GATTACA | GCATGCA | GATTACA | GCATGCA | 5 |
| AT | TA | AT | TA | -2 |
| ACGTCAGT | ACGTGAGT | ACGTCAGT | ACGTGAGT | 13 |
| A | C | A | C | -1 |
| ACGT | TTTTTTTTTTTTTTTTACGT | ----------------ACGT | TTTTTTTTTTTTTTTTACGT | -80 |
| AAAAA | A | AAAAA | A---- | -26 |
| CAAAAAG | CAG | CAAAAAG | CA----G | -22 |
| ACGTACGT | acgtacgt | ACGTACGT | ACGTACGT | 16 |
| acgtACGT | ACGTACGT | ACGTACGT | ACGTACGT | 16 |
| ACGTNCGT | ACGTACGT | ERROR: key 15 not in lookup table | | |
| ACGTRCGT | ACGTACGT | ERROR: key 5 not in lookup table | | |
| ACGT | NNNN (becomes "") | ERROR in alignedPattern: Invalid sequence coordinates | | |
| ACGT | ACNGT | ACGT | ACGT | 8 |
| AC | CA | AC | CA | -2 |
| GGGAAAGGG | GGGTTTGGG | GGGAAAGGG | GGGTTTGGG | 9 |

Ambiguous cases from the randomized set. Each row has at least 2 co-optimal alignments, and R matches the model
**[emp]**. The "mirror" column shows the other co-optimal alignment that a right-to-left implementation would return:

| ref | asv | refseq out | hapseq out | score | mirror (wrong) |
|---|---|---|---|---|---|
| GGGG | GGG | GGGG | GGG- | -7 | GGGG / -GGG |
| CACCC | CACC | CACCC | CACC- | -5 | CACCC / CA-CC |
| GAGC | GGGGAGC | G---AGC | GGGGAGC | -15 | ---GAGC / GGGGAGC |
| CCACACAC | CACACAC | CCACACAC | C-ACACAC | 1 | CCACACAC / -CACACAC |
| TTC | AC | TTC | A-C | -12 | TTC / -AC |
| C | TACACGTCAG | C--------- | TACACGTCAG | -54 | ---------C / TACACGTCAG |
| CACAAACAC | ACA | CACAAACAC | -ACA----- | -40 | CACAAACAC / -----ACA- |
| CAGCAGCAGCAG | CAAAGCAGCAGCA | CA--GCAGCAGCAG | CAAAGCAGCAGCA- | -9 | C--AGCAGCAGCAG / ... |
| AATTATATTTATAT | GGGGATTATATTTATA | A---ATTATATTTATAT | GGGGATTATATTTATA- | -13 | ---AATTATATTTATAT / ... |
| CACGCGAAAGGCG | GCGAATGG | CACGCGAAAGGCG | ---GCGAATGG-- | -28 | CACGCGAAAGGCG / ---GCGAATG--G |
| CCAACA | ACCAACCAC | -CCAACA-- | ACCAACCAC | -22 | -CCAAC--A / ACCAACCAC |

**Randomized validation [emp]**: `model.py` is a direct Python transcription of §3.2 to §4. It was compared with R
(`r_batch.R`) on:
- 5000 random short pairs (`gen_pairs.py`, seed 7, lengths 1 to ~45, low-complexity alphabets, homopolymers, repeats).
  **0 differences** in refseq, hapseq, or score. 2363 of the 5000 pairs had at least 2 co-optimal alignments.
- 300 realistic pairs (`gen_long.py`, 150 to 300 bp references with homopolymers and STRs; the ASV has substitutions,
  indels up to 6 bp, and end trimming). **0 differences**. 190 of the 300 pairs were ambiguous.

## 4. How alignedPattern / alignedSubject are built
- C stores only `range` (start, width) and `indel` ranges per sequence, not the strings
  **[src src/align_pairwiseAlignment.c:885-909, 951-1016]**. Leading end gaps advance the *other* sequence's
  `startRange` **[src :151-153, 168-170]**. Trailing end-gap columns are never visited by the loop
  **[src :147]**, so they fall outside the range.
- `aligned()` copies `unaligned[range]` and inserts `-` runs at the recorded interior indel positions
  **[src src/align_utils.c:74-150, esp. 116-147; R/AlignedXStringSet-class.R:96-118]**.
- `get_aligned_pattern()` then adds the end gaps back, because type "global" sets `global.pattern` and `global.subject`
  to TRUE **[src R/PairwiseAlignments-class.R:331-373]**. In order **[src R/PairwiseAlignments-class.R:290-314]**:
  1. prepend the sequence's own unaligned prefix (`1..start-1`) and append its own unaligned suffix;
  2. then prepend `start(other)-1` gaps and append `len(other)-end(other)` gaps.
  The result is `[gaps for other's leading overhang][own leading overhang][core][own trailing overhang][gaps for other's trailing overhang]`.
- **For global alignment, both strings contain the full original sequences, have equal length, and use `-` for every
  gap including end gaps. There is no trimming.** **[emp]** (all experiments above)
- Corner case **[inf]**: if a leading overhang contained both an I-run and a D-run before the first substitution column,
  this reconstruction would emit gap-gap columns, which differs from the literal path. With these scoring parameters
  that path is never optimal (see §1), so emitting the traceback columns directly, as `model.py` does, is equivalent.
  All 5300 randomized comparisons agree.
- `indels` in the script = the total count of `-` characters across both strings, including end gaps.
- Names: `alignedPattern` keeps the FASTA name, which does not affect `as.character(...)[1]` contents.

## 5. score(aln)
- `score` is an R `double` (`NEW_NUMERIC`) that receives `(double) maxScore`, computed in f32. It equals exactly the
  optimal global score. **[src src/align_pairwiseAlignment.c:812, 844, 574; R/PairwiseAlignments-class.R:375]**
  **[emp]**: `typeof(score(aln)) == "double"`, and the values are integers (e.g. -5, 1, -44).
- `write.table` prints such doubles without a decimal point (e.g. `-44`, `16`). **[inf]** (standard R formatting of
  integer-valued doubles)

## 6. Pseudocode for the Rust implementation

```rust
const O: i32 = 8; const E: i32 = 5;           // abs() of the R arguments
fn sub(a: u8, b: u8) -> i32 { if a == b { 2 } else { -1 } }  // only after validating a,b in ACGT

/// Returns (aligned_ref, aligned_hap, score). p = reference, s = ASV with 'N' removed.
fn align(p: &[u8], s: &[u8]) -> Result<(String, String, f64), Error> {
    // 0. Uppercase both inputs (Biostrings DNA codec does this). Error on any byte not in ACGT
    //    (R errors with "key %d not in lookup table"). Error if either is empty (R crashes in alignedPattern).
    let (n1, n2) = (p.len(), s.len());
    // Work on reversed sequences so the DP index i means "suffix of length i".
    let pr = |i: usize| p[n1 - i];  // char consumed when moving from cell i-1 to i (1-based i)
    let sr = |j: usize| s[n2 - j];

    // Scores: use f64 (or f32) with real -inf to mirror C exactly, or i32 with a large negative
    // sentinel (e.g. i32::MIN/4). Ties between two "-inf" values only occur at unreachable states,
    // so a sentinel is safe as long as it cannot overflow or approach finite values. f64 is simplest.
    // Two rolling columns of 3 scores (S,D,I) x (n1+1) rows; three trace arrays n1*n2 (2 bits each suffice).
    let NEG = f64::NEG_INFINITY;
    let mut prev = vec![[NEG; 3]; n1 + 1];   // [S, D, I]
    let mut curr = vec![[NEG; 3]; n1 + 1];
    // column j = 0
    curr[0] = [0.0, -(O as f64), -(O as f64)];
    for i in 1..=n1 { curr[i] = [NEG, NEG, -(O as f64) - (i as f64) * E as f64]; }
    let mut tr = vec![0u8; n1 * n2]; // packed: bits0-1 tS, bits2-3 tD, bits4-5 tI ; 0=S,1=D,2=I
    for j in 1..=n2 {
        std::mem::swap(&mut prev, &mut curr);
        curr[0] = [NEG, prev[0][1] - E as f64, NEG];
        for i in 1..=n1 {
            let v = sub(pr(i), sr(j)) as f64;
            let d = prev[i - 1];                       // diagonal (i-1, j-1)
            let (ts, sv) = if d[0] >= d[1].max(d[2]) { (0, d[0]) }
                           else if d[1] >= d[2]      { (1, d[1]) }
                           else                      { (2, d[2]) };
            let l = prev[i];                           // (i, j-1) -> D
            let (td, dv) = if l[1] > l[0].max(l[2]) - O as f64 { (1, l[1] - E as f64) }
                           else if l[0] >= l[2]               { (0, l[0] - (O + E) as f64) }
                           else                               { (2, l[2] - (O + E) as f64) };
            let u = curr[i - 1];                       // (i-1, j) -> I
            let (ti, iv) = if u[2] > u[0].max(u[1]) - O as f64 { (2, u[2] - E as f64) }
                           else if u[0] >= u[1]               { (0, u[0] - (O + E) as f64) }
                           else                               { (1, u[1] - (O + E) as f64) };
            curr[i] = [sv + v, dv, iv];
            tr[(i - 1) + n1 * (j - 1)] = ts | (td << 2) | (ti << 4);
        }
    }
    // NOTE: C computes max(...) in f32; the comparisons above are identical for integer scores.
    let f = curr[n1];
    let (mut st, score) = if f[0] >= f[1].max(f[2]) { (0, f[0]) }
                          else if f[1] >= f[2]      { (1, f[1]) }
                          else                      { (2, f[2]) };
    // Traceback: walks original strings left -> right.
    let (mut a, mut b) = (n1 as isize - 1, n2 as isize - 1);  // trace index of cell (n1, n2)
    let (mut ap, mut sp) = (String::new(), String::new());
    while a >= 0 && b >= 0 {
        let t = tr[a as usize + n1 * b as usize];
        let (pi, si) = (n1 - 1 - a as usize, n2 - 1 - b as usize);   // original positions
        match st {
            0 => { ap.push(p[pi] as char); sp.push(s[si] as char); st = t & 3;        a -= 1; b -= 1; }
            1 => { ap.push('-');           sp.push(s[si] as char); st = (t >> 2) & 3; b -= 1; }
            _ => { ap.push(p[pi] as char); sp.push('-');           st = (t >> 4) & 3; a -= 1; }
        }
    }
    // Trailing end gap: whatever remains of the side not yet exhausted (one of a, b is -1).
    let (pi, si) = ((n1 as isize - 1 - a) as usize, (n2 as isize - 1 - b) as usize);
    for k in pi..n1 { ap.push(p[k] as char); sp.push('-'); }
    for k in si..n2 { ap.push('-'); sp.push(s[k] as char); }
    Ok((ap, sp, score))
}
```
(`model.py` is the tested reference for this exact logic.)

Complexity: O(n1·n2) time. Scores need O(n1) memory (two columns). The traceback needs the full n1·n2 trace
information, which Biostrings stores as 3 byte arrays **[src src/align_pairwiseAlignment.c:722-724]**; one packed byte
per cell is sufficient. For 300×300 that is 90 KB, which is trivial. Score-only (linear memory) is not enough, because
the aligned strings are needed.

Unit-test sources: every row in the §3.5 tables, plus `experiments/pairs.txt` + `r_out.tsv` (5000 cases) and
`pairs_long.txt` + `r_long.tsv` (300 cases). The tab-separated columns are: pattern, subject, aligned pattern,
aligned subject, score.

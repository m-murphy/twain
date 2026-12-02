# cutadapt 4.4 semantics for mad4hatter `cutadapt_process.sh`

> **Historical.** twain ≥ `pass1=5` no longer emulates cutadapt or `filterAndTrim`; kept for
> reference and the mad4hatter v1.0 comparison. Current preprocessing is described in
> [`docs/design/native-demux-pass1v5.md`](../design/native-demux-pass1v5.md).

Behavioral spec for a read-for-read, base-for-base reimplementation of the three cutadapt
invocations in `/Users/mmurphy/Workspace/mad4hatter/bin/cutadapt_process.sh`.

Source: `~/data/mad4hatter_bench/ref_src/cutadapt-4.4/src/cutadapt/`. All `file:line`
citations are relative to that directory. Tags used throughout:

- **[src file:line]**: read directly from cutadapt 4.4 source.
- **[inferred]**: reasoning from the source, or behavior of dependencies (dnaio, xopen) whose
  source is not in the reference tree.
- **[script]**: from the mad4hatter shell scripts.

## 0. Invocations covered

| Pass | Inputs (input1, input2) | Adapters | Modifiers | Outputs |
|---|---|---|---|---|
| 1 dimer | R1, R2 | `-a AGATCGGAAGAGCACACGTCTGAACTCCAGTCAC` (R1), `-A AGATCGGAAGAGCGTCGTGTAGGGAAAGAGTGT` (R2) | none | `-o/-p` = dimer files, `--untrimmed-output/--untrimmed-paired-output` = `no_adapter_dimers/*_filtered_R{1,2}` |
| 2 fwd demux | filtered R1, filtered R2 | `-g file:fwd_primers.fa` (every record `^SEQ`) | `--trim-n` plus either `-q 20` or `--nextseq-trim=20` | `-o {name}_..._R1`, `-p {name}_..._R2`, untrimmed to `*_unknown_R{1,2}` |
| 3 rev trim (per amplicon) | **R2** (input1), **R1** (input2) | `-g ^REVPRIMER` (one adapter) | same as pass 2 | `-o` gets the R2 file, `-p` gets the R1 file, untrimmed to `*_unknown_R{1,2}` |

All passes use `-e 0 --no-indels --action=trim --minimum-length 100`, no `-O`, so `-O` is 3
[src cli.py:212]. All passes run in paired-end mode because `-p` is given [src cli.py:687-702].
Only pass 1 passes `--cores` [script].

Notation: `len(x)`, 0-based half-open slices `x[a:b]`. "Read" means the whole record (name,
sequence, qualities). Slicing a record slices sequence and qualities together and keeps the name
unchanged [inferred: dnaio `SequenceRecord.__getitem__`, used at e.g. modifiers.py:752, adapters.py:447].

---

## 1. Generic per-pair processing (all passes)

### 1.1 Pipeline construction (order of modifiers)

`PipelineMaker.make` builds the modifier list in this fixed order [src cli.py:813-853]:

1. `-u/-U` unconditional cutters (not used) [src cli.py:814-816]
2. `--nextseq-trim` (`NextseqQualityTrimmer`), applied to **both** reads in paired mode as `(trimmer, copy(trimmer))` [src cli.py:818-825]
3. `-q` (`QualityTrimmer`). In paired mode with `-q` given and `-Q` absent, R2 gets a copy of the R1 trimmer, so it applies to **both** reads [src cli.py:827-834, 962-981, esp. 975-978]
4. Adapter cutter: `(AdapterCutter(R1 adapters) or None, AdapterCutter(R2 adapters) or None)` [src cli.py:835-847, 1004-1016]. With `-a/-g` only, R2's slot is `None`, and `PairedEndModifierWrapper` passes R2 through unchanged [src modifiers.py:76-81].
5. `--trim-n` (`NEndTrimmer`), applied to **both** reads as `(m, copy(m))` [src cli.py:849-853, 1032-1033]

Each modifier receives the output of the previous one [src pipeline.py:419-420]. So quality
trimming runs **before** adapter search, adapter search runs on the quality-trimmed sequence, and
`--trim-n` runs **after** adapter trimming on the already-trimmed reads.

### 1.2 Filter/output steps (after all modifiers)

Steps run in order; the first step that consumes a pair ends processing for it
[src pipeline.py:421-424]:

1. **Minimum length** [src pipeline.py:122-137]. `-m 100` is expanded to `(100, 100)` in paired mode [src cli.py:902-904]. Because both predicates are set, the pair filter mode is `any` (the default, since `--pair-filter` is not given [src cli.py:871-875]) [src steps.py:135-144]. A pair is discarded if `len(R1) < 100 OR len(R2) < 100` [src predicates.py:38-39; steps.py:162-165]. No `--too-short-output` is given, so the writer is `None` and the pair is **dropped silently** [src pipeline.py:129; steps.py:185-189]. Lengths are post-modification lengths.
2. **Untrimmed routing or demultiplexing.**
   - Not demultiplexing (passes 1 and 3): a `PairedEndFilter(DiscardUntrimmed, DiscardUntrimmed, writer=untrimmed files)` [src pipeline.py:186-191, 442-452]. `DiscardUntrimmed.test` is `not info.matches` [src predicates.py:128-129]. The pair filter mode is `any`, unless `override_untrimmed_pair_filter` is set, in which case it is `both` (§1.3).
   - Demultiplexing (pass 2): `PairedDemultiplexer`, see §3.
3. **Sink** (passes 1 and 3): writes the pair to `-o/-p` [src pipeline.py:193, 454-460; steps.py:320-325].

### 1.3 Pair-filter mode for untrimmed routing

`override_untrimmed_pair_filter = True` iff paired, adapters were given for exactly one of R1/R2,
and one of `--discard-untrimmed`, `--untrimmed-output` or `--untrimmed-paired-output` is used
[src cli.py:881-890]. Then the untrimmed filter uses mode `both` [src pipeline.py:451].

- Pass 1: adapters on both reads, so the mode is **`any`**. The pair goes to the untrimmed files if R1 has no match **OR** R2 has no match [src steps.py:162-165]. The pair goes to `-o/-p` (dimer files) only if **both** reads matched.
- Pass 3: adapter on input1 only, so the mode is `both`. The pair is untrimmed iff input1 has no match AND input2 has no match. input2 never has a cutter, so its predicate is always true, and the rule is equivalent to "input1 (R2) had no match" [inferred from src steps.py:167-170 + cli.py:1015-1016].

### 1.4 Statistics used by the script

- `.read_counts.input` = number of pairs read [src pipeline.py:410-411; report.py:196].
- `.read_counts.filtered.<name>` = `step.filtered()` for every step with filter statistics, keyed by `descriptive_identifier()` [src report.py:143-148, 189]. For the untrimmed filter, the key is predicate1's identifier, `discard_untrimmed` [src steps.py:152-157; predicates.py:17-26]. Its count is the number of pairs **written to the untrimmed files** [src steps.py:185-188], not pairs thrown away.
- Invariant: `input == sum(filtered) + written` [src report.py:190-193].

---

## 2. Pass 1: dimer removal

### 2.1 Adapter objects

`-a SEQ` and `-A SEQ` with no `^`, `$` or `X` produce `BackAdapter` [src parser.py:340-342].
Parameters: `max_error_rate=0.0`, `min_overlap=min(3, len)=3`, `indels=False`,
`adapter_wildcards=False` (the sequences are pure ACGT) and `read_wildcards=False`
[src cli.py:915-921; adapters.py:571-591]. The aligner is `Aligner(seq, 0.0, flags=BACK=14,
indel_cost=100000, min_overlap=3)` [src adapters.py:595-608, 794-798, 45]. Flags: query
(read) start skippable, query end skippable, reference (adapter) end skippable, reference start
**not** skippable [src align.py:30-34; _align.pyx:205-208].

Before alignment, a k-mer prefilter runs: `if not kmer_finder.kmers_present(read): no match`
[src adapters.py:813-814]. For e=0, m=34, O=3 the search sets are: `A[:3]` in the last 3
bases, `A[:4]` in the last 4, `A[:5]` anywhere in the last m bases, and the full adapter
anywhere [src kmer_heuristic.py:87-117, 142-164; _kmer_finder.pyx:188-215]. Each of these is a
necessary condition for an exact match of the corresponding kind, so the prefilter never
rejects a read the aligner would accept [inferred]. A reimplementation can ignore it.

### 2.2 Exact 3'-adapter match rule (e=0, no indels)

Derived from `Aligner.locate` [src _align.pyx:292-568]:

- `k = int(0.0 * m) = 0`, so only cost-0 cells are acceptable [src _align.pyx:337, 492-495, 538-541].
- Indels cost 100000 > k [src adapters.py:599], so an acceptable alignment is an exact,
  gap-free match. Comparison is ASCII equality after uppercasing the read [src
  _align.pyx:316-322, 424-425; _match_tables.py:64-66]. The adapter is uppercased at
  construction [src adapters.py:571].
- Read `N` (or any non-ACGT character) never equals an adapter base, so it is a mismatch and kills the match.
- Cost-0 cell `(i, j)` ⇔ `read[j-i:j] == A[0:i]`; its origin is `j-i` and its score is `i` (+1 per match, MATCH_SCORE=1) [src _align.pyx:16, 368-372, 418-435].

```
fn match_back_adapter(read_seq, A) -> Option<cut_pos>:
    s = uppercase(read_seq); n = len(s); m = len(A)
    // (a) Full occurrence: leftmost wins (columns scanned left to right, early break
    //     on first exact full match)  [src _align.pyx:416, 475-514]
    for j in m..=n:                       // j = end position (exclusive)
        if s[j-m:j] == A: return Some(j-m)
    // (b) Otherwise, partial match at the 3' end: longest L wins
    //     [src _align.pyx:517-553; reversed(i) so largest i is taken first,
    //      later smaller i have lower score and never replace it]
    for L in (3..=min(m-1, n)).rev():     // min_overlap = 3
        if s[n-L:n] == A[0:L]: return Some(n-L)
    None
```

`--action=trim` with `RemoveAfterMatch` keeps `read[:rstart]` (= `read[:cut_pos]`), removing the
adapter and everything after it [src adapters.py:479-480, 822; modifiers.py:248-256]. A match
at position 0 yields an empty read.

Partial matches only occur where an adapter **prefix** of ≥3 bases is a read **suffix**. A
partial adapter at the read's 5' end is not possible, because the reference start is not
skippable. Internal partial matches are not possible either, because full-length is required
unless the match touches the read end [src _align.pyx:475-514 vs 517-553].

### 2.3 Pass 1 per-pair pseudocode

```
for (r1, r2) in pairs (input order):
    n_input += 1
    c1 = match_back_adapter(r1.seq, ADAPTER_R1)       // 34 nt
    c2 = match_back_adapter(r2.seq, ADAPTER_R2)       // 33 nt
    if c1: r1 = r1[:c1]
    if c2: r2 = r2[:c2]
    // no quality trimming, no trim-n in pass 1
    if len(r1) < 100 or len(r2) < 100:                // TooShort, mode any
        too_short += 1; continue                      // dropped, written nowhere
    if c1 is None or c2 is None:                      // DiscardUntrimmed, mode any
        write(no_adapter_dimers R1/R2, r1, r2)        // NOTE: possibly trimmed reads
        discard_untrimmed += 1                        // == "No Dimers"
        continue
    write(dimer R1/R2, r1, r2)                        // both reads matched
```
[src pipeline.py:122-137, 186-193, 410-424; steps.py:162-190; cli.py:871-875]

Consequences [inferred from the above]:

- **Reads in `no_adapter_dimers` may be 3'-trimmed.** If only R1 matched (for example, R1 ends in `AGA`, `AGAT`, …, or contains the full adapter), R1 is trimmed and the pair still goes to the untrimmed files because R2 did not match. The same holds with roles swapped. Pass 2 sees these trimmed reads.
- **A pair is removed from downstream if both reads have any ≥3 nt adapter-prefix suffix or a full adapter, and both trimmed reads are ≥100.** Such pairs go to the dimer files, which nothing downstream reads [script]. Random 3-mer coincidences hit both reads in about (1/64)² of pairs, plus longer partials. Read-through pairs (insert < read length) with both adapters present are also removed: they go to the dimer files if long enough, or are dropped as too short.
- "No Dimers" (`filtered.discard_untrimmed`) = exactly the number of pairs written to `no_adapter_dimers`. "Input" = all input pairs.

---

## 3. Pass 2: forward-primer demultiplexing

### 3.1 Adapter objects

`-g file:FWD.fa`: each FASTA record yields `make_adapter("^"+...)`. The record sequence
already starts with `^` [script create_primer_files.sh:78], and the file spec has no anchoring
prefix of its own [src parser.py:400-422]. The name is the first whitespace-delimited token of
the header (if the header is empty, it becomes an auto-generated number) [src parser.py:550-559;
adapters.py:568, 489-492]. `^SEQ` with type front gives `PrefixAdapter` [src
parser.py:292-296, 326-333]. The sequence is uppercased, `U` becomes `T`, `I` becomes `N` [src
adapters.py:571].

`PrefixAdapter` forces `min_overlap = len(primer)` [src adapters.py:959-961, 577]. With
`--no-indels` its aligner is `PrefixComparer` and the k-mer finder is a no-op mock
[src adapters.py:966-984]. `adapter_wildcards` is true only if the primer contains a non-ACGT
character [src adapters.py:587-589].

### 3.2 `PrefixComparer.locate` (anchored 5', no indels) [src _align.pyx:596-674]

```
fn prefix_compare(read_seq, P) -> Option<(len, score, errors)>:
    m = len(P); n = len(read_seq); L = min(m, n)
    errors = count of i in 0..L where !eq(P[i], read_seq[i])
    max_k = int(0.0 * effective_len) = 0
    if errors > 0 or L < m: None          // L < min_overlap = m  -> read shorter than primer never matches
    else: Some((m, score = m, errors = 0))
```

- `eq` with no wildcards (pure-ACGT primer): `upper(read_char) == P_char` [src _align.pyx:618-623, 653-665]. Read `N` is a mismatch.
- `eq` with a wildcard primer (contains IUPAC/N): `IUPAC[P_char] & ACGT[read_char] != 0` [src _align.pyx:655-656, 666-669; _match_tables.py:4-61]. Read A/C/G/T, upper or lower case, maps to one bit; any other read character (including `N`) maps to 0x80. Primer `N` = 0x8F, so it matches any read character, including read `N`. Primer `R`, `Y`, etc. match only their ACGT members and never match read `N`.
- No partial matches. The whole primer must match at read position 0, with 0 mismatches.
- `--action=trim`: `RemoveBeforeMatch.trimmed` gives `read[rstop:]` with `rstop = len(primer)`, so exactly the primer bases are removed [src adapters.py:446-447, 1447-1457; _align.pyx:674].

### 3.3 Choosing among many primers

`AdapterCutter` regroups adapters [src modifiers.py:129-145, 31]:

- Partition: `prefix` = PrefixAdapters acceptable for indexing (no read wildcards, no adapter wildcards, `int(len*e) ≤ 2`) [src adapters.py:1271-1294, 1440-1445]; `other` = everything else (here: primers containing any non-ACGT character) [src modifiers.py:160-170].
- If `len(prefix) > 5`, the list becomes `other + [IndexedPrefixAdapters(prefix)]`. Otherwise the original file order is kept and no index is used [src modifiers.py:133-145].
- `MultipleAdapters.match_to` loops over that list, keeping a match if `score > best.score` or (`score == best.score` and `errors < best.errors`). Ties go to the **earlier** element [src adapters.py:1197-1218].

Index behavior with e=0 [src adapters.py:1296-1340, 1357-1434]:

- Index = {primer_seq: (adapter, 0, len)}. If two primers have the **identical** sequence, the first in file order keeps the index slot (the entry is never overwritten; only a warning is logged) [src adapters.py:1319-1334].
- Lookup with several distinct primer lengths: for lengths in descending order, `affix = upper(read)[:Lp]`, then exact dict lookup. Stop once `length < best_m`. The first (longest) hit wins [src adapters.py:1375-1416]. With a single distinct length, one lookup is done [src adapters.py:1357-1373].
- An affix containing `N` is resolved via `_lookup_with_n`, which re-checks with the adapter's own `PrefixComparer`. At e=0 any `N` causes a miss at that length, and shorter lengths are still tried [src adapters.py:1418-1434].

Resulting rule at e=0 [inferred, consistent across indexed and non-indexed paths]:

```
fn best_primer(read_seq, primers_in_file_order) -> Option<primer>:
    candidates = [p for p in primers if prefix_compare(read_seq, p) is Some]
    // score == len(p) for every exact match
    winner = candidate with max len(p); ties (same length ⇒ identical sequence for pure-ACGT
             primers) -> earliest in file order
    // EXCEPTION when >5 indexable primers AND some wildcard primers exist:
    // wildcard primers are evaluated before the index, so on equal length a wildcard
    // primer beats an indexed primer regardless of file order.
```

The index does not change which adapter wins compared with exhaustive search, apart from the
wildcard-ordering exception above [inferred]. There is no k-mer heuristic for these adapters
(`MockKmerFinder`) [src adapters.py:978-984].

Index-only quirk: if the read is shorter than the longest primer length `Lmax`,
`read[:Lmax]` is the whole read. It can then hit the index entry of a primer of length
`len(read)` only if the read **equals** that primer. The reported `rstop` is `Lmax > len(read)`,
but the trimmed read is empty in both cases, so the output is identical [src
adapters.py:1389-1416, 1447-1457; inferred].

### 3.4 Pass 2 per-pair pseudocode

```
for (r1, r2) in pairs (input order):
    // step 2/3: quality trimming, both reads, 3' only
    if gtrim: r1 = r1[:nextseq_idx(r1, 20)]; r2 = r2[:nextseq_idx(r2, 20)]
    else:     (s,e) = bwa_idx(r1.qual, 0, 20); r1 = r1[s:e]; same for r2
    // step 4: primer search on R1 only, on the quality-trimmed R1
    p = best_primer(r1.seq, FWD)
    if p: r1 = r1[len(p.seq):]
    // step 5: trim-n on both reads
    r1 = trim_n(r1); r2 = trim_n(r2)
    // filters
    if len(r1) < 100 or len(r2) < 100: drop; continue   // any; before demux
    if p: write(f"{p.name}_{sample}_trimmed_R{1,2}", r1, r2)
    else: write(unknown_R1/R2, r1, r2)
```
[src cli.py:813-853; pipeline.py:167-172, 462-478; steps.py:390-403]

The demultiplexer uses only `info1.matches[-1].adapter.name` (R1) [src steps.py:394-397].
R2 is never primer-trimmed in pass 2.

Output files: one R1/R2 file pair is opened, and therefore created, for **every** adapter
name at startup, before any read is processed, even if it receives zero reads [src
cli.py:615-634, 1119-1123]. The untrimmed pair is also always opened [src cli.py:635-649].

---

## 4. Pass 3: reverse-primer trimming (per amplicon)

The `-g ^REV` command-line spec gives one `PrefixAdapter` with an auto-generated numeric name.
There is no index because only 1 adapter is given [src parser.py:423-425, 522-547;
modifiers.py:133]. Paired mode, R2 file as input1, R1 file as input2 [script].

```
for (a, b) in pairs where a = R2 record, b = R1 record (input order):
    quality-trim a and b (same function as pass 2)
    if prefix_compare(a.seq, REV): a = a[len(REV):]; matched = true
    a = trim_n(a); b = trim_n(b)
    if len(a) < 100 or len(b) < 100: drop; continue
    if !matched: write(--untrimmed-output = ".._unknown_R1", a)            // contains R2 reads!
                 write(--untrimmed-paired-output = ".._unknown_R2", b)     // contains R1 reads!
                 continue
    write(-o = final "_trimmed_R2", a); write(-p = final "_trimmed_R1", b)
```

[src cli.py:881-890; pipeline.py:442-452; steps.py:167-190]

Notes:

- R1 (input2) is quality-trimmed and N-trimmed **a second time** in pass 3, and R2 for the
  first time after its 3' quality trim in pass 2 [inferred from the pipeline order].
  Re-applying BWA/NextSeq 3' trimming to an unchanged 3' end is a no-op: the argmax argument
  gives `s'(i) = s(i) - s(stop) ≤ 0`. But `--trim-n` in pass 2 may have moved the 3' end,
  after which a second quality trim **can** remove more bases [inferred]. Implement pass 3 by
  re-running the functions, not by assuming idempotence.
- The untrimmed file names in pass 3 are swapped relative to their contents [script + src
  pipeline.py:186-191].

---

## 5. Quality and N trimming algorithms

Phred offset is 33 (`--quality-base` default) [src cli.py:254-257]. `-q 20` parses to
`(cutoff_front=0, cutoff_back=20)` [src cli.py:389-410].

### 5.1 `-q 20`: `quality_trim_index(qual, 0, 20, 33)` [src qualtrim.pyx:20-71]

```
fn bwa_idx(qual: &[u8], front: i32, back: i32, base=33) -> (start, stop):
    n = len(qual); start = 0; stop = n
    // 5' (front=0): s += 0 - q; breaks at the first q>0, so start stays 0 for valid FASTQ
    s = 0; max = 0
    for i in 0..n: s += front - (qual[i]-base); if s < 0 {break}; if s > max {max=s; start=i+1}
    s = 0; max = 0
    for i in (0..n).rev():
        s += back - (qual[i]-base)
        if s < 0: break
        if s > max: max = s; stop = i          // strict >: rightmost argmax kept
    if start >= stop: return (0, 0)            // read becomes empty
    (start, stop)
```

The result is `read[start:stop]` [src modifiers.py:747-752].

### 5.2 `--nextseq-trim=20`: `nextseq_trim_index(read, 20, 33)` [src qualtrim.pyx:74-113]

```
fn nextseq_idx(seq, qual, cutoff=20, base=33) -> stop:
    s = 0; max = 0; max_i = n
    for i in (0..n).rev():
        q = qual[i] - base
        if seq[i] == b'G': q = cutoff - 1      // uppercase 'G' only; any quality
        s += cutoff - q
        if s < 0: break
        if s > max: max = s; max_i = i
    max_i
```

The result is `read[:max_i]` [src modifiers.py:728-731]. Each G contributes +1 regardless of
its quality, so terminal poly-G runs are trimmed even at Q40. A high-quality non-G base
contributes `20 - q` (negative for q > 20). This is 3' only, and there is no `start >= stop`
special case.

### 5.3 `--trim-n` [src modifiers.py:788-804]

Removes a leading run `^N+` and a trailing run `N+$`. Matching is case-sensitive, so only
uppercase `N` is removed. Both ends are trimmed. An all-N read becomes `read[n:0]`, which is
empty. Applied after adapter trimming (§1.1).

---

## 6. Edge cases

1. **Pass 1 untrimmed outputs contain modified reads** (§2.3). [src steps.py:185-188 writes the post-modifier reads]
2. **Pass 1 pair routing is "both matched ⇒ dimer"**, not "either". [src cli.py:871-875, 881-890; steps.py:162-165]
3. **Pass 1 length filter precedes routing.** Short pairs go nowhere and are counted as `too_short`, not in "No Dimers". [src pipeline.py:122-193]
4. **Partial-match length bound for pass 1**: `3 ≤ L ≤ m-1` at the read end. `L = m` at the read end is a full match handled by rule (a). Reads shorter than 3 never match. [src _align.pyx:517-553]
5. **Leftmost full occurrence** wins over any partial 3'-end match, even when a longer partial exists (a full match triggers an early break). [src _align.pyx:502-514]
6. **N handling with e=0**: read `N` never matches a pure-ACGT adapter or primer, at any position. With IUPAC primers, primer `N` matches anything, including read `N` (§3.2). Adapters default to `adapter_wildcards=True`, but the flag is switched off for pure-ACGT sequences [src cli.py:217-219; adapters.py:587-589]. `--match-read-wildcards` is off [src cli.py:215].
7. **Lowercase**: matching is case-insensitive for reads (upper table / `.upper()` in index) [src _align.pyx:321, 658; adapters.py:1362, 1380]. Output keeps the original case because records are sliced, not rewritten (action=trim) [src modifiers.py:248-256]. NextSeq `G` and trim-n `N` checks are case-sensitive [src qualtrim.pyx:105; modifiers.py:792-793].
8. **Primer FASTA quirks**: name = first whitespace token; `U→T`, `I→N`, uppercased [src parser.py:557-558; adapters.py:571]. Duplicate names: one file is opened per list entry, and the later dict entry overwrites the earlier writer for the same path. The behavior is undefined/garbled [src cli.py:628-634; inferred]. Avoid.
9. **Read shorter than primer** never matches (pass 2/3). Such reads would also fail `-m 100`, because the primer is shorter than 100 [src _align.pyx:671; inferred].
10. **Quality trimming before primer search** only matters if it shortens R1 below primer length. Those pairs are dropped by `-m 100` anyway, so the effect is not observable [inferred].
11. **`--trim-n` after primer search**: a leading `N` in R1 prevents the primer match. The pair then goes to `unknown` (if ≥100), even though `--trim-n` later strips the N [src cli.py:835-853].
12. **Empty-read inputs to pass 3** (amplicons with 0 reads in pass 2): the files exist [src cli.py:628-634]. Pass 3 runs on them and is expected to produce empty outputs [inferred: `set -e` would otherwise abort the script].
13. **Output order** = input order within each file. With `--cores > 1` (pass 1), workers process chunks, and `OrderedChunkWriter` writes them back in chunk-index order [src runners.py:206-224, 341-364]. Content is identical to the serial run [inferred].
14. **`--compression-level=1`** only affects gzip bytes, not FASTQ content [src cli.py:169-170; files.py:64-70]. The compression thread count is `max(0, min(cores-1, 4))` [src cli.py:1226-1227].
15. **Read names** are never modified: no `--rename`, `-x`, `-y`, `--length-tag` or `--strip-suffix` [src cli.py:1027-1041, 855-868]. Header text, including the comment after the first space, is passed through as dnaio parsed it [inferred].
16. **`AMPLICONsummary` counting** (script, not cutadapt): `zgrep -c ^@` counts every line starting with `@`, including quality lines whose first character is `@` (Q31). With unbinned qualities this over-counts relative to the number of records [script cutadapt_process.sh:183; inferred]. To match the summary exactly, replicate the line-count semantics, not the record count.

---

## 7. Open questions (not resolvable from cutadapt source alone)

1. **FASTQ writer formatting** (dnaio, not in the tree): whether the `+` separator line repeats the header, and how line endings and non-standard headers are handled. Expected: bare `+` and `\n` [inferred]. Verify against a real cutadapt 4.4 output file.
2. **Paired-read name validation** (dnaio): the reader is expected to raise an error if R1/R2 IDs differ, which would abort the script [inferred]. The tolerance rules (e.g. `/1` and `/2` suffixes) are in dnaio.
3. **Empty-input behavior** in pass 3 and the exact bytes of empty gzip outputs (xopen/dnaio). Content-wise these are zero records [inferred].
4. **Header parsing** of input FASTQ (e.g. tabs vs spaces in the comment) is dnaio's responsibility.
5. **dnaio and xopen versions** actually installed in the pipeline container: the source only requires `dnaio>=0.10.0`, `xopen>=1.6.0` [src ../cutadapt.egg-info/requires.txt].
6. **Wildcard primers in the amplicon table**: whether any exist determines whether the §3.3 ordering exception can occur. Check the panel's primer table.

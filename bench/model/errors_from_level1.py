#!/usr/bin/env python3
"""Single-substitution errors around the major haplotype in pure samples, from level 1.

Usage: uv run --with duckdb errors_from_level1.py <level1 dir> <out.tsv>

Pure samples (3D7) and their densities (parasites/µL) are listed in PURE. For each sample and
locus whose major haplotype holds >= 60% of >= 1,000 read pairs (about 20% of pairs carry a read error outside the overlap), every other haplotype of the
same length that differs from the major at one position is an error. Each is classed by where
its read pairs saw the change: 'both' (inside the overlap of >= 90% of its pairs: a molecule
error), 'one' (outside the overlap of every pair: a sequencing error), else 'mixed'.

Output, one row per error: run, sample, density, locus, depth (locus pairs), major_pairs, pos,
ref, alt, pairs, kind, plus one row per sample-locus with kind = 'site' giving the number of
positions inside the major's main overlap (overlap_len) and outside it (single_len), so rates
can be normalised by opportunities.
"""
import sys
import duckdb

PURE = {  # (run, sample prefix) -> parasites/µL
    ("BOH22", "N3D7_100a"): 100, ("BOH22", "N3D7_100b"): 100,
    ("BOH22", "N3D7_1Ka"): 1000, ("BOH22", "N3D7_1Kb"): 1000,
    ("HFS22", "N3D710ka"): 10000, ("HFS22", "N3D710kb"): 10000, ("HFS22", "N3D710kc"): 10000,
    ("HFS22", "N3D7100Ka"): 100000, ("HFS22", "N3D7100Kb"): 100000, ("HFS22", "N3D7100Kc"): 100000,
}

l1, out = sys.argv[1], sys.argv[2]
con = duckdb.connect()
pat = lambda t: f"read_parquet('{l1}/pass1=*/run=*/{t}.parquet', hive_partitioning=true)"
cond = " or ".join(f"(run='{r}' and sample like '{s}\\_%' escape '\\')" for r, s in PURE)
con.execute(f"create table h as select run, sample, locus, hap, seq, pairs from {pat('haplotype')} where {cond}")
con.execute(f"create table sp as select s.* from {pat('span')} s where {cond}")
con.execute("""create table loc as
  select run, sample, locus, sum(pairs) depth, max(case when hap=0 then pairs end) major_pairs,
         max(case when hap=0 then seq end) major
  from h group by all having depth >= 1000 and major_pairs >= 0.6*depth""")
rows = con.execute("""
  select h.run, h.sample, h.locus, l.depth, l.major_pairs, l.major, h.hap, h.seq, h.pairs
  from h join loc l using (run, sample, locus)
  where h.hap > 0 and length(h.seq) = length(l.major)""").fetchall()
spans = {}
for run, sample, locus, hap, a, b, n in con.execute("select run, sample, locus, hap, ov_start, ov_end, pairs from sp").fetchall():
    spans.setdefault((run, sample, locus, hap), []).append((a, b, n))

def density(run, sample):
    return next(d for (r, s), d in PURE.items() if r == run and sample.startswith(s + "_"))

with open(out, "w") as fh:
    fh.write("run\tsample\tdensity\tlocus\tdepth\tmajor_pairs\tpos\tref\talt\tpairs\tkind\toverlap_len\tsingle_len\n")
    for run, sample, locus, depth, mp, major in con.execute("select run, sample, locus, depth, major_pairs, major from loc").fetchall():
        sp = spans.get((run, sample, locus, 0), [])
        a, b, _ = max(sp, key=lambda x: x[2]) if sp else (0, 0, 0)
        n_acgt = sum(c in "ACGT" for c in major)
        ov = b - a
        fh.write(f"{run}\t{sample}\t{density(run, sample)}\t{locus}\t{depth}\t{mp}\t\t\t\t\tsite\t{ov}\t{n_acgt - ov}\n")
    for run, sample, locus, depth, mp, major, hap, seq, n in rows:
        diff = [i for i in range(len(seq)) if seq[i] != major[i]]
        if len(diff) != 1 or seq[diff[0]] not in "ACGT" or major[diff[0]] not in "ACGT":
            continue
        p = diff[0]
        sp = spans.get((run, sample, locus, hap), [])
        tot = sum(x[2] for x in sp)
        inside = sum(x[2] for x in sp if x[0] <= p < x[1])
        kind = "both" if inside >= 0.9 * tot else ("one" if inside == 0 else "mixed")
        fh.write(f"{run}\t{sample}\t{density(run, sample)}\t{locus}\t{depth}\t{mp}\t{p}\t{major[p]}\t{seq[p]}\t{n}\t{kind}\t\t\n")

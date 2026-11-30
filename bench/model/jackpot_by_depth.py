#!/usr/bin/env python3
"""Do low-depth loci carry bigger molecule-error jackpots? (per-locus template capture)

Usage: uv run --with duckdb jackpot_by_depth.py <level1 dir> <run> [<run> ...]

For every sample-locus, the top haplotype is the parent. Children one substitution away whose
changed base is inside the overlap of >= 90% of their pairs are molecule errors. Changes seen
at >= 0.1% in >= 3 other samples of the run are hotspots and left out. Reports, by sample
density (from ENV names, else 'NA') and locus depth bin, the number of such errors per locus
at >= 1% and >= 2% of the parent, and the largest share's median.
"""
import re
import sys
from collections import defaultdict
from statistics import median

import duckdb

l1, runs = sys.argv[1], sys.argv[2:]
con = duckdb.connect()
pat = lambda t: f"read_parquet('{l1}/pass1=*/run=*/{t}.parquet', hive_partitioning=true)"
rl = ",".join(f"'{r}'" for r in runs)
con.execute(f"create table h as select run, sample, locus, hap, seq, pairs from {pat('haplotype')} where run in ({rl})")
con.execute(f"create table sp as select run, sample, locus, hap, ov_start, ov_end, pairs from {pat('span')} where run in ({rl})")
con.execute("""create table top as select run, sample, locus, seq major, pairs major_pairs,
                 (select sum(pairs) from h x where x.run=h.run and x.sample=h.sample and x.locus=h.locus) depth
               from h where hap = 0""")
rows = con.execute("""select c.run, c.sample, c.locus, c.hap, c.seq, c.pairs, t.major, t.major_pairs, t.depth
                      from h c join top t using (run, sample, locus)
                      where c.hap > 0 and length(c.seq) = length(t.major) and c.pairs >= 2""").fetchall()
spans = defaultdict(list)
for r in con.execute("select run, sample, locus, hap, ov_start, ov_end, pairs from sp").fetchall():
    spans[r[:4]].append(r[4:])
errs = []
for run, sample, locus, hap, seq, n, major, mp, depth in rows:
    d = [i for i in range(len(seq)) if seq[i] != major[i]]
    if len(d) != 1 or seq[d[0]] not in "ACGT":
        continue
    p = d[0]
    sp = spans[(run, sample, locus, hap)]
    tot = sum(x[2] for x in sp)
    if sum(x[2] for x in sp if x[0] <= p < x[1]) < 0.9 * tot:
        continue
    errs.append((run, sample, locus, p, seq[p], n / mp, depth))
seen = defaultdict(set)
for run, sample, locus, p, alt, sh, _ in errs:
    if sh >= 0.001:
        seen[(run, locus, p, alt)].add(sample)
dens = lambda s: (re.search(r"-(\d+)-parasitedensity", s) or [None, "NA"])[1]
loci = defaultdict(set)
for run, sample, locus, mp, depth in con.execute("select run, sample, locus, major_pairs, depth from top where major_pairs >= 0.5*depth").fetchall():
    b = "<300" if depth < 300 else "<1000" if depth < 1000 else "<3000" if depth < 3000 else ">=3000"
    loci[(dens(sample), b)].add((run, sample, locus))
big = defaultdict(lambda: [0, 0])
mx = defaultdict(lambda: defaultdict(float))
for run, sample, locus, p, alt, sh, depth in errs:
    if len(seen[(run, locus, p, alt)] - {sample}) >= 3:
        continue
    b = "<300" if depth < 300 else "<1000" if depth < 1000 else "<3000" if depth < 3000 else ">=3000"
    key = (dens(sample), b)
    if (run, sample, locus) not in loci[key]:
        continue
    big[key][0] += sh >= 0.01
    big[key][1] += sh >= 0.02
    mx[key][(run, sample, locus)] = max(mx[key][(run, sample, locus)], sh)
print("density depth   loci  errors>=1%/locus  >=2%/locus  median max share")
for key in sorted(loci, key=lambda k: (k[0], ["<300", "<1000", "<3000", ">=3000"].index(k[1]))):
    n = len(loci[key])
    ms = [mx[key].get(x, 0.0) for x in loci[key]]
    print(f"{key[0]:>7s} {key[1]:>6s} {n:6d}  {big[key][0] / n:16.3f}  {big[key][1] / n:10.3f}  {median(ms):.4f}")

#!/usr/bin/env python3
"""Are ENV single-SNP false alleles stable sub-clonal variants of a strain stock, or sporadic jackpots?

Usage: uv run --with duckdb stock_variants.py <label>

For each distinct false allele, the child/parent read ratio in every ENV sample where its one-SNP
parent has >= 200 pairs. A stock variant keeps a steady ratio; a jackpot is near 0 in most samples.
"""
import sys, os, csv, statistics
sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "../envmix")))
import score_envmix as E
import duckdb
from collections import defaultdict
truth, masks = E.load_truth(); strains, pcts = E.load_key()
label = sys.argv[1]
fs = []   # (run, sample, locus, asv, dens)
for run in E.RUNS:
    by = defaultdict(lambda: defaultdict(list))
    for r in csv.DictReader(open(f"{E.B}/runs/envmix/fastq/{run}/{label}/results/allele_data.txt"), delimiter="\t"):
        if r["target_name"] not in masks: continue
        o, _ = E.ops(r["pseudocigar_unmasked"]); o = E.unmasked(o, masks[r["target_name"]])
        by[r["sample_name"]][r["target_name"]].append((o, r["asv"]))
    for s, loci in by.items():
        m = E.NAME.search(s)
        if not m: continue
        mix, comp, dens = m.groups()
        if mix not in strains or comp not in pcts or len(strains[mix]) != len(pcts[comp]): continue
        mixture = dict(zip(strains[mix], pcts[comp]))
        for loc, calls in loci.items():
            bs = truth[loc]
            if not all(st in bs for st in mixture): continue
            exp = {bs[st] for st in mixture}; known = set(bs.values())
            for o, asv in calls:
                if o not in exp and o not in known and E.edit_class(o, exp) == "1 SNP":
                    fs.append((run, s, loc, asv, int(dens)))
con = duckdb.connect()
l1 = os.path.expanduser("~/data/mad4hatter_bench/level1")
con.execute(f"create table h as select run, sample, locus, seq, pairs from read_parquet('{l1}/pass1=*/run=*/haplotype.parquet', hive_partitioning=true) where run in ('ENV_MixtureCTRL','SEQ_051520_SA') and pairs >= 1")
# for each false allele: its one-SNP parent in that sample (most abundant), then the child/parent ratio in every sample with that parent >= 200 pairs
seen = {}
stable = unstable = 0
ratios_out = []
for run, s, loc, asv, dens in fs:
    if (loc, asv) in seen: continue
    seen[(loc, asv)] = True
    par = con.execute("select seq from h where run=? and sample=? and locus=? and length(seq)=? order by pairs desc", [run, s, loc, len(asv)]).fetchall()
    p = next((x[0] for x in par if x[0] != asv and sum(a != b for a, b in zip(x[0], asv)) == 1), None)
    if not p: continue
    r = con.execute("""select a.pairs, coalesce(b.pairs, 0) from h a left join h b on a.run=b.run and a.sample=b.sample and a.locus=b.locus and b.seq=?
                       where a.locus=? and a.seq=? and a.pairs >= 200""", [asv, loc, p]).fetchall()
    if len(r) < 5: continue
    rat = [c / n for n, c in r]
    med = statistics.median(rat); frac1 = sum(x >= 0.01 for x in rat) / len(rat)
    ratios_out.append((med, frac1, len(r)))
print("distinct 1-SNP false alleles with a parent in >= 5 samples:", len(ratios_out))
for lo, hi, name in [(0.01, 1, "median child/parent >= 1% (stable: stock variant?)"), (0.002, 0.01, "median 0.2-1%"), (0, 0.002, "median < 0.2% (sporadic: jackpot)")]:
    sub = [x for x in ratios_out if lo <= x[0] < hi]
    print(f"  {name}: {len(sub)}  (median fraction of parent samples where child >= 1%: {statistics.median([x[1] for x in sub]) if sub else 0:.2f})")

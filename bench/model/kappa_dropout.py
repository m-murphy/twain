#!/usr/bin/env python3
"""kappa per protocol from minor-strain dropouts (Neon's method), on level 1.

Usage: uv run --with duckdb --with numpy kappa_dropout.py

ENV two-strain mixtures at 1,000/µL: at D1 loci where the two strains differ, a locus is a
dropout when the minor strain's allele has no reads. With N genomes per locus and minor
fraction f, P(dropout) = exp(-N f) (template sampling). f is the labelled fraction; loci
whose minor allele is also absent at 10,000/µL in the paired sample are left out (not a
sampling dropout). N is fitted by maximum likelihood per mixture and pooled; kappa = N / 1000.
"""
import os
import re
import sys
from collections import defaultdict

import duckdb
import numpy as np

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "envmix"))
import score_envmix as E  # noqa: E402

L1 = os.path.expanduser("~/data/mad4hatter_bench/level1")
truth, masks = E.load_truth()
strains, pcts = E.load_key()
con = duckdb.connect()
rows = con.execute(f"""select run, sample, locus, seq, pairs from read_parquet('{L1}/pass1=2/run=*/haplotype.parquet', hive_partitioning=true)
                       where run in ('ENV_MixtureCTRL','SEQ_051520_SA') and pairs >= 2""").fetchall()
# haplotype -> truth ops is needed: map via sequences of called alleles in a DADA2-free way:
# use the allele_data of the permissive teaparty run (every candidate annotated).
cig = {}
for run in ("ENV_MixtureCTRL", "SEQ_051520_SA"):
    import csv
    with open(f"{E.B}/runs/envmix/fastq/{run}/tp-cand/results/allele_data.txt") as fh:
        for r in csv.DictReader(fh, delimiter="\t"):
            cig[(r["target_name"], r["asv"])] = r["pseudocigar_unmasked"]
present = defaultdict(lambda: defaultdict(set))  # sample -> locus -> ops present (>= 2 pairs)
for run, s, loc, seq, n in rows:
    if loc not in masks or (loc, seq) not in cig:
        continue
    o, _ = E.ops(cig[(loc, seq)])
    present[f"{run}:{s}"][loc].add(E.unmasked(o, masks[loc]))
pairs = defaultdict(dict)
for s in present:
    m = E.NAME.search(s)
    if m and m.group(1) in strains and m.group(2) in pcts and len(strains[m.group(1)]) == 2:
        pairs[(s.split(":")[0], m.group(1), m.group(2))][int(m.group(3))] = s
Ns = []
for (run, mix, comp), byd in sorted(pairs.items()):
    if 1000 not in byd or 10000 not in byd:
        continue
    st = dict(zip(strains[mix], pcts[comp]))
    minor = min(st, key=st.get)
    major = max(st, key=st.get)
    f = st[minor] / 100
    if f >= 0.5:
        continue
    k = n = 0
    for loc, bs in truth.items():
        if minor not in bs or major not in bs or bs[minor] == bs[major]:
            continue
        lo, hi = present[byd[1000]].get(loc, set()), present[byd[10000]].get(loc, set())
        if bs[major] not in lo or bs[minor] not in hi:
            continue  # locus failed at 1,000/µL, or minor absent even at 10,000/µL
        n += 1
        k += bs[minor] not in lo
    if n < 10:
        continue
    # ML for N: dropouts k of n with p = exp(-N f)
    N = -np.log(max(k, 0.5) / n) / f
    Ns.append((N, f, k, n, mix, comp))
    print(f"{run[:3]} {mix}-{comp} minor {minor} at {f:.0%}: dropouts {k}/{n} -> N = {N:.1f}")
Nv = np.array([x[0] for x in Ns])
print(f"\nmixtures: {len(Ns)}; N at 1,000/µL median {np.median(Nv):.1f} (IQR {np.percentile(Nv, 25):.1f}-{np.percentile(Nv, 75):.1f}); kappa = {np.median(Nv) / 1000:.3f}")

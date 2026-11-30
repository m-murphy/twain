#!/usr/bin/env python3
"""How well the contamination flags separate contamination from real alleles.

Usage: eval_flags.py <label>   (run from bench/; needs flags.tsv next to allele_data.txt)

For each run: calls in negative controls (and how many are flagged); in mixtures, calls that are
another strain's allele (contamination) and calls of expected minor alleles (< 50% share), each
with how many are flagged, by flag type. ENV uses QC-kept samples only.
"""
import csv
import os
import re
import sys
from collections import Counter, defaultdict

sys.path.insert(0, "envmix")
sys.path.insert(0, "isglobal")
import score_envmix as E  # noqa: E402
import score_isglobal as S  # noqa: E402

LABEL = sys.argv[1]
B = os.path.expanduser("~/data/mad4hatter_bench/runs")
RUNS = {k: v for k, v in {"ENV_MixtureCTRL": "envmix/fastq", "SEQ_051520_SA": "envmix/fastq", "HFS22": "isglobal/fastq",
        "BOH22": "isglobal/fastq", "NICD_230131_VH00728": "nicd"}.items() if os.path.exists(f"{os.path.expanduser('~/data/mad4hatter_bench/runs')}/{v}/{k}/{sys.argv[1]}")}
NEG = re.compile(r"neg|blank|water|ntc", re.I)


def tsv(p):
    with open(p) as fh:
        return list(csv.DictReader((l for l in fh if not l.startswith("#")), delimiter="\t"))


truth, masks = E.load_truth()
strains, pcts = E.load_key()
skip = dict(E.score(E.load_calls("rewrite", masks), truth, strains, pcts, None)[3])
S.LABEL = "rewrite"
base, _ = S.load()
tr = S.truths(base)
for run, ds in RUNS.items():
    d = f"{B}/{ds}/{run}/{LABEL}/results"
    flags = defaultdict(list)
    for r in tsv(f"{d}/flags.tsv"):
        flags[(r["sample"], r["locus"], r["asv"])].append(r["flag"].split("(")[0])
    tot = defaultdict(int)
    rows = tsv(f"{d}/allele_data.txt")
    for r in rows:
        tot[(r["sample_name"], r["target_name"])] += int(r["reads"])
    c = Counter()
    for r in rows:
        s, loc, asv = r["sample_name"], r["target_name"], r["asv"]
        fl = flags.get((s, loc, asv), [])
        tag = "+".join(sorted(set(fl))) or "unflagged"
        share = int(r["reads"]) / tot[(s, loc)]
        if NEG.search(s):
            c[("negative", tag)] += 1
            continue
        kind = None
        if ds.startswith("envmix"):
            m = E.NAME.search(s)
            if not m or f"{run}:{s}" in skip or loc not in masks:
                continue
            mix, comp, _ = m.groups()
            if mix not in strains or comp not in pcts or len(strains[mix]) != len(pcts[comp]):
                continue
            bs = truth[loc]
            if not all(st in bs for st in strains[mix]):
                continue
            o, _ = E.ops(r["pseudocigar_unmasked"])
            o = E.unmasked(o, masks[loc])
            exp = {bs[st] for st in strains[mix]}
            kind = "real minor" if o in exp and share < 0.5 else ("other strain" if o not in exp and o in set(bs.values()) else None)
        elif ds.startswith("isglobal"):
            p = S.parse(f"{run}:{s}")
            if not p or p[1] in (0, 100):
                continue
            t3, to = tr[run]["3D7"], tr[run].get(p[0], {})
            if loc not in t3 or loc not in to or t3[loc] == to[loc]:
                continue
            a = re.sub("N+", "N", asv)
            kind = "real minor" if a in (t3[loc], to[loc]) and share < 0.5 else None
        else:
            if "DS4-DC2" not in s or loc not in masks:
                continue
            bs = truth[loc]
            if "W2" not in bs or "D10" not in bs:
                continue
            o, _ = E.ops(r["pseudocigar_unmasked"])
            o = E.unmasked(o, masks[loc])
            kind = "real minor" if o == bs["W2"] and o != bs["D10"] else ("other strain" if o in set(bs.values()) - {bs["W2"], bs["D10"]} else None)
        if kind:
            c[(kind, tag)] += 1
    print(f"\n{run}")
    for k in ("negative", "other strain", "real minor"):
        sub = {t: n for (kk, t), n in c.items() if kk == k}
        if sub:
            n = sum(sub.values())
            print(f"  {k:13s} {n:6d} calls; " + ", ".join(f"{t} {v} ({v / n:.0%})" for t, v in sorted(sub.items(), key=lambda x: -x[1])))

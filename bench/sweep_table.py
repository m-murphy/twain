#!/usr/bin/env python3
"""Threshold sweep table: ENV recovery/false by density and ISGlobal SNP recovery/false per run,
for DADA2 baselines and teaparty variants at several -log10p thresholds. Run from bench/.
Labels are hard-coded below (tp-sw-<variant>-<threshold>; the 1e-6 points are earlier labels)."""
import sys, os, re
from statistics import median
from collections import defaultdict
sys.path.insert(0, "envmix"); sys.path.insert(0, "isglobal")
import score_envmix as E
import score_isglobal as S
import compare_settings as C
truth, masks = E.load_truth(); strains, pcts = E.load_key()
variants = {"jk": {6: "tp-abC"}, "db": {6: "tp-db-a3"}, "sr": {6: "tp-sr07"}}
for v in variants:
    for t in (4, 8, 11): variants[v][t] = f"tp-sw-{v}-{t}"
labels = ["rewrite", "pool-false-omega40"] + [l for v in variants.values() for l in v.values()]
skip = dict(E.score(E.load_calls("rewrite", masks), truth, strains, pcts, None)[3])
envd = {}
N0 = E.NAME
for l in labels:
    d = E.load_calls(l, masks)
    for dens in ("1000", "10000"):
        E.NAME = re.compile(r"((?:DS|TS|QS|7S)\d)-((?:DC|TC|QC|7C)\d+)-(" + dens + r")-parasitedensity")
        rec, dr, fr, ex, _ = E.score(d, truth, strains, pcts, skip)
        r = [rec[2][n] for n in ("2%", "5%", "10%")]
        envd[(l, dens)] = ([h / n for h, n in r], median([x[4] for x in fr if x[1] == 2]))
    E.NAME = N0
base_d, _ = S.load(); tr = S.truths(base_d); joined = S.joined_loci(base_d)
isg = {}
for l in labels:
    if l == "pool-false-omega40": continue
    S.LABEL = l
    try:
        d, cig = S.load()
    except FileNotFoundError:
        continue
    rec, drop, fa, f1, _ = C.score(d, cig, tr, joined)
    per = defaultdict(list)
    for s in d:
        p = S.parse(s)
        if not p or p[1] in (0, 100) or "k135_95" in s: continue
        run = s.split(":")[0]; t3, to = tr[run]["3D7"], tr[run][p[0]]
        per[run].append(sum(1 for t, al in d[s].items() if t in t3 and t in to for x in al if x not in (t3[t], to[t])))
    snp = [rec[f]["snp"] for f in (1, 2, 5)]
    isg[l] = ([h / n for h, n in snp], median(per["HFS22"]), median(per["BOH22"]))
print(f"{'model':8s} {'1e-x':>4s} | {'ENV 1K rec 2/5/10%':>20s} {'false':>5s} | {'ENV 10K rec 2/5/10%':>20s} {'false':>5s} | {'ISG SNP 1/2/5%':>16s} {'HFS':>4s} {'BOH':>5s}")
def row(name, t, l):
    a = envd[(l, "1000")]; b = envd[(l, "10000")]
    i = isg.get(l)
    f = lambda xs: "/".join(f"{x*100:.0f}" for x in xs)
    istr = f"{f(i[0]):>16s} {i[1]:4.0f} {i[2]:5.1f}" if i else ""
    print(f"{name:8s} {t:>4} | {f(a[0]):>20s} {a[1]:5.1f} | {f(b[0]):>20s} {b[1]:5.1f} | {istr}")
row("DADA2", "pseu", "rewrite"); row("DADA2", "pf40", "pool-false-omega40")
for v, ts in variants.items():
    for t in sorted(ts): row(v, t, ts[t])

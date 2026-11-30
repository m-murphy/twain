#!/usr/bin/env python3
"""ENV two-strain recovery (2/5/10%) and novel false alleles per mixture, split by density.

Usage: by_density.py <label> [<label> ...]   (QC exclusions decided on the first label)
"""
import sys, os, re
sys.path.insert(0, os.path.expanduser("~/Workspace/teaparty/bench/envmix"))
import score_envmix as E
from statistics import median
truth, masks = E.load_truth(); strains, pcts = E.load_key()
labels = sys.argv[1:]
data = {l: E.load_calls(l, masks) for l in labels}
# QC exclusions decided once, on the first label, over all densities
E0 = E.NAME
skip = dict(E.score(data[labels[0]], truth, strains, pcts, None)[3])
for dens in ("1000", "10000"):
    E.NAME = re.compile(r"((?:DS|TS|QS|7S)\d)-((?:DC|TC|QC|7C)\d+)-(" + dens + r")-parasitedensity")
    print(f"\n{dens}/µL, 2-strain: recovery 2% / 5% / 10%, novel false per mixture (median)")
    for l in labels:
        rec, dr, fr, ex, _ = E.score(data[l], truth, strains, pcts, skip)
        cells = []
        for name in ("2%", "5%", "10%"):
            h, n = rec[2][name]; cells.append(f"{h}/{n} ({h/n:.0%})" if n else "-")
        f = [r[4] for r in fr if r[1] == 2]
        print(f"  {l:14s} " + "  ".join(f"{c:>14s}" for c in cells) + f"   false {median(f) if f else 0:5.1f}")

#!/usr/bin/env python3
"""Measurement 3 for the caller design: is a sample's clone structure consistent across loci?

In each lab mixture, a strain's share is measured at every locus where its allele is unique
within the mixture. The strain's band is the 10th–90th percentile of those shares. For a
sample-level prior to help, true minor alleles should sit in a narrow band, and false alleles
should mostly fall outside every band.

Reports, per minor fraction: the band (median share, 10th and 90th percentile, as a ratio to
the median, over loci where the allele was called), and the share of novel false alleles (>= 0.5% of the locus) that fall inside the
minor strain's band.

Usage: clone_bands.py       (DADA2 default calls: ISGlobal and the ENV coded mixtures)
"""
import os
import sys
from collections import defaultdict
from statistics import median, quantiles

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "isglobal"))
sys.path.insert(0, os.path.join(HERE, "..", "envmix"))
import score_isglobal as S
import score_envmix as E

FLOOR = 0.005


def band(shares):
    """Band over loci where the strain's allele was called (share > 0)."""
    shares = [x for x in shares if x > 0]
    if len(shares) < 10:
        return None
    q = quantiles(shares, n=10)
    return q[0], median(shares), q[-1]


def analyse(mixtures):
    """mixtures: list of (set label, minor %, {strain: [shares]}, {strain: pct}, [false shares])."""
    rows = defaultdict(lambda: {"ratio_lo": [], "ratio_hi": [], "false": 0, "inside": 0, "n": 0})
    for setname, minor, shares, pct, false in mixtures:
        minor_strains = [s for s, p in pct.items() if p == minor]
        bands = [band(shares[s]) for s in minor_strains if band(shares[s])]
        if not bands:
            continue
        r = rows[(setname, minor)]
        r["n"] += 1
        for lo, med, hi in bands:
            if med > 0:
                r["ratio_lo"].append(lo / med)
                r["ratio_hi"].append(hi / med)
        for f in false:
            if f >= FLOOR:
                r["false"] += 1
                r["inside"] += any(lo <= f <= hi for lo, _, hi in bands)
    print(f"{'set':10s} {'minor':>6s} {'mixtures':>8s}  {'band p10/median':>15s} {'p90/median':>10s}"
          f"  {'false ≥0.5%':>11s}  {'inside minor band':>17s}")
    for (setname, minor), r in sorted(rows.items()):
        lo = median(r["ratio_lo"]) if r["ratio_lo"] else float("nan")
        hi = median(r["ratio_hi"]) if r["ratio_hi"] else float("nan")
        ins = f"{r['inside']} ({r['inside'] / r['false']:.0%})" if r["false"] else "-"
        print(f"{setname:10s} {minor:5g}% {r['n']:8d}  {lo:15.2f} {hi:10.2f}  {r['false']:11d}  {ins:>17s}")


def isglobal():
    S.LABEL = "rewrite"
    d, _ = S.load()
    truth = S.truths(d)
    out = []
    for s in sorted(d):
        p = S.parse(s)
        if not p or p[1] in (0, 100) or "k135_95" in s:
            continue
        other, a, b = p
        tr = truth[s.split(":")[0]]
        t3, to = tr["3D7"], tr[other]
        shares = {"3D7": [], other: []}
        false = []
        for loc, al in d[s].items():
            tot = sum(al.values())
            if loc in t3 and loc in to and t3[loc] != to[loc]:
                shares["3D7"].append(al.get(t3[loc], 0) / tot)
                shares[other].append(al.get(to[loc], 0) / tot)
            if loc in t3 and loc in to:
                false += [n / tot for x, n in al.items() if x not in (t3[loc], to[loc])]
        out.append((s.split(":")[0], min(a, b), shares, {"3D7": a, other: b}, false))
    return out


def envmix():
    truth, masks = E.load_truth()
    strains, pcts = E.load_key()
    d = E.load_calls("rewrite", masks)
    out = []
    for s in sorted(d):
        m = E.NAME.search(s)
        if not m:
            continue
        mix, comp, _ = m.groups()
        if mix not in strains or comp not in pcts or len(strains[mix]) != len(pcts[comp]):
            continue
        mixture = dict(zip(strains[mix], pcts[comp]))
        if E.qc(d[s], mixture, truth):
            continue
        shares = defaultdict(list)
        false = []
        for loc, by in truth.items():
            if not all(st in by for st in mixture):
                continue
            al = d[s].get(loc, {})
            tot = sum(al.values())
            if not tot:
                continue
            for st in mixture:
                if all(by[o] != by[st] for o in mixture if o != st):
                    shares[st].append(al.get(by[st], 0) / tot)
            known = set(by.values())
            false += [n / tot for x, n in al.items() if x not in known]
        k = len(mixture)
        out.append((f"ENV {k}-str", min(mixture.values()), shares, mixture, false))
    return out


if __name__ == "__main__":
    analyse(isglobal() + envmix())

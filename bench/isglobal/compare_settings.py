#!/usr/bin/env python3
"""Compare DADA2 settings on the ISGlobal lab mixtures.

Usage: compare_settings.py label [label ...]   e.g. rewrite omega40 catalog

Truth for every label comes from the default ("rewrite") run's pure samples, so all
settings are scored against the same alleles. HFS22 k135_95 (3k reads) is excluded.
"""
import re
import sys
from collections import defaultdict
from statistics import median

sys.path.insert(0, "/Users/mmurphy/data/mad4hatter_bench/isglobal")
import score_isglobal as S

FRACS = [1, 2, 5, 10, 25]


def load(label):
    S.LABEL = label
    return S.load()


def truths(d):
    samples = sorted(d)
    p3 = [s for s in samples if re.search(r":N3D7_?(100[ab]|1K[ab])_|:N3D7(100K|10k)[abc]_", s)]
    t3 = S.strain_truth(d, p3)
    td = S.strain_truth(d, [s for s in samples if ":NDd2_" in s])
    th = S.strain_truth(d, [s for s in samples if "100i" in s and "HB3" in s])
    return t3, {"Dd2": td, "HB3": th}


def score(d, cig, t3, to_all):
    rec = defaultdict(lambda: defaultdict(lambda: [0, 0]))   # frac -> kind -> [hit, n]
    false_all, false_1 = [], []
    for s in sorted(d):
        p = S.parse(s)
        if not p or p[1] in (0, 100) or "k135_95" in s:
            continue
        other, a, b = p
        to = to_all[other]
        frac = min(a, b)
        for t in t3:
            if t in to and t3[t] != to[t]:
                minor = to[t] if b <= a else t3[t]
                k = "indel" if S.kind(cig.get((t, t3[t])), cig.get((t, to[t]))) == "indel-only" else "snp"
                rec[frac][k][1] += 1
                rec[frac][k][0] += minor in d[s].get(t, {})
        nf = n1 = 0
        for t, al in d[s].items():
            if t not in t3 or t not in to:
                continue
            tot = sum(al.values())
            for x, n in al.items():
                if x not in (t3[t], to[t]):
                    nf += 1
                    n1 += n / tot >= 0.01
        false_all.append(nf)
        false_1.append(n1)
    return rec, false_all, false_1


def negatives(d, t3, to_all):
    known = defaultdict(set)
    for tr in [t3, *to_all.values()]:
        for t, x in tr.items():
            known[t].add(x)
    out = []
    for s in sorted(d):
        if "Neg" not in s:
            continue
        calls = [(t, x, n) for t, al in d[s].items() for x, n in al.items()]
        strain = sum(1 for t, x, _ in calls if x in known.get(t, ()))
        out.append((s, len(calls), strain, sum(n for *_, n in calls), max((n for *_, n in calls), default=0)))
    return out


def main(labels):
    base_d, base_cig = load("rewrite")
    t3, to_all = truths(base_d)
    res = {}
    for lab in labels:
        d, cig = load(lab)
        cig = {**base_cig, **cig}
        res[lab] = (score(d, cig, t3, to_all), negatives(d, t3, to_all))

    print("Minor-allele recovery, SNP loci (hits/total):")
    print(f"{'minor':>6s} " + " ".join(f"{lab:>16s}" for lab in labels))
    for f in FRACS + [40, 50]:
        cells = []
        for lab in labels:
            h, n = res[lab][0][0][f]["snp"]
            cells.append(f"{h}/{n} ({h / n:.0%})" if n else "-")
        print(f"{f:5d}% " + " ".join(f"{c:>16s}" for c in cells))
    print("\nMinor-allele recovery, indel-only loci, all fractions pooled:")
    for lab in labels:
        h = sum(v["indel"][0] for v in res[lab][0][0].values())
        n = sum(v["indel"][1] for v in res[lab][0][0].values())
        print(f"  {lab:16s} {h}/{n} ({h / n:.0%})")
    print("\nFalse alleles per mixture (median, max; at >=1% share median, max):")
    for lab in labels:
        fa, f1 = res[lab][0][1], res[lab][0][2]
        print(f"  {lab:16s} all {median(fa):5.1f} {max(fa):4d}   >=1%: {median(f1):5.1f} {max(f1):4d}   total {sum(fa)}")
    print("\nNegative controls (calls, of which strain alleles, reads, max reads in one call):")
    for lab in labels:
        negs = res[lab][1]
        tot = sum(x[1] for x in negs)
        strain = sum(x[2] for x in negs)
        print(f"  {lab:16s} {tot} calls in {len(negs)} negatives, {strain} are 3D7/Dd2/HB3 alleles, "
              f"max reads per call {max(x[4] for x in negs)}")
        for s, n, st, reads, mx in negs:
            if n:
                print(f"      {s:24s} {n:4d} calls ({st} strain), {reads} reads")


if __name__ == "__main__":
    main(sys.argv[1:] or ["rewrite"])

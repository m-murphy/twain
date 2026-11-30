#!/usr/bin/env python3
"""Compare DADA2 settings on the ISGlobal lab mixtures.

Usage: compare_settings.py label [label ...]   e.g. rewrite omega40 catalog

Truth for every label comes from the default ("rewrite") run's pure samples, so all
settings are scored against the same alleles. Truth is per run (score_isglobal.truths).
HFS22 k135_95 (3k reads) is excluded.

A minor allele counts as recovered only where the major allele is called too; loci where
the major allele is missing are counted separately as dropouts. Loci whose read pairs don't
overlap (Ns-joined ASVs) are reported as their own kind, not as SNP or indel loci; their strain
alleles come from each label's own pure samples, since the joined form depends on the caller.
"""
import os
import re
import sys
from collections import defaultdict
from statistics import median

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import score_isglobal as S

FRACS = [1, 2, 5, 10, 25]


def load(label):
    S.LABEL = label
    return S.load()


def score(d, cig, truth, joined):
    rec = defaultdict(lambda: defaultdict(lambda: [0, 0]))   # frac -> kind -> [hit, n]
    dropout = defaultdict(int)                                # frac -> loci with major missing
    false_all, false_1 = [], []
    kinds = defaultdict(int)                                  # edit class -> false alleles
    for s in sorted(d):
        p = S.parse(s)
        if not p or p[1] in (0, 100) or "k135_95" in s:
            continue
        other, a, b = p
        tr = truth[s.split(":")[0]]
        t3, to = tr["3D7"], tr[other]
        frac = min(a, b)
        for t in t3:
            if t in to and t3[t] != to[t]:
                minor, major = (to[t], t3[t]) if b <= a else (t3[t], to[t])
                al = d[s].get(t, {})
                if major not in al:
                    dropout[frac] += 1
                    continue
                if t in joined:
                    k = "joined"
                else:
                    k = "indel" if S.kind(cig.get((t, t3[t])), cig.get((t, to[t]))) == "indel-only" else "snp"
                rec[frac][k][1] += 1
                rec[frac][k][0] += minor in al
        nf = n1 = 0
        for t, al in d[s].items():
            if t not in t3 or t not in to:
                continue
            tot = sum(al.values())
            for x, n in al.items():
                if x not in (t3[t], to[t]):
                    nf += 1
                    n1 += n / tot >= 0.01
                    kinds[edit_class(cig.get((t, x)), [cig.get((t, t3[t])), cig.get((t, to[t]))])] += 1
        false_all.append(nf)
        false_1.append(n1)
    return rec, dropout, false_all, false_1, kinds


def edit_class(cigar, expected):
    """False allele -> how it differs from the closest expected allele: '1 SNP', '1 indel', '2+ edits'."""
    ops = lambda c: {(int(m[0]), m[1]) for m in re.findall(r"(\d+)([ACGTN]|[ID]=?[ACGTN]*)", c or "") }
    if cigar is None or any(e is None for e in expected):
        return "unknown"
    diff = min((ops(cigar) ^ ops(e) for e in expected), key=len)
    if len(diff) > 2 or len({p for p, _ in diff}) > 1:
        return "2+ edits"
    return "1 indel" if any(k[0] in "ID" for _, k in diff) else "1 SNP"


def negatives(d, truth):
    out = []
    for s in sorted(d):
        if "Neg" not in s:
            continue
        known = defaultdict(set)
        for tr in truth[s.split(":")[0]].values():
            for t, x in tr.items():
                known[t].add(x)
        calls = [(t, x, n) for t, al in d[s].items() for x, n in al.items()]
        strain = sum(1 for t, x, _ in calls if x in known.get(t, ()))
        out.append((s, len(calls), strain, sum(n for *_, n in calls), max((n for *_, n in calls), default=0)))
    return out


def main(labels):
    base_d, base_cig = load("rewrite")
    truth = S.truths(base_d)
    joined = S.joined_loci(base_d)
    res = {}
    for lab in labels:
        d, cig = load(lab)
        cig = {**base_cig, **cig}
        # At Ns-joined loci the allele's form depends on the caller (teaparty joins fixed
        # 100-base segments), so take those loci's strain alleles from this label's own pure
        # samples; everywhere else the shared truth applies.
        own = S.truths(d)
        tr = {run: {st: {**t, **{l: a for l, a in own.get(run, {}).get(st, {}).items() if "N" in a}}
                    for st, t in strains_t.items()} for run, strains_t in truth.items()}
        jl = joined | S.joined_loci(d)
        res[lab] = (score(d, cig, tr, jl), negatives(d, tr))

    print("Minor-allele recovery, SNP loci where the major allele is called (hits/total):")
    print(f"{'minor':>6s} " + " ".join(f"{lab:>16s}" for lab in labels))
    for f in FRACS + [40, 50]:
        cells = []
        for lab in labels:
            h, n = res[lab][0][0][f]["snp"]
            cells.append(f"{h}/{n} ({h / n:.0%})" if n else "-")
        print(f"{f:5d}% " + " ".join(f"{c:>16s}" for c in cells))
    for k in ("indel", "joined"):
        print(f"\nMinor-allele recovery, {k} loci, all fractions pooled:")
        for lab in labels:
            h = sum(v[k][0] for v in res[lab][0][0].values())
            n = sum(v[k][1] for v in res[lab][0][0].values())
            print(f"  {lab:16s} {h}/{n} ({h / n:.0%})" if n else f"  {lab:16s} -")
    print("\nInformative loci with the major allele missing (dropouts), by minor fraction:")
    for lab in labels:
        dr = res[lab][0][1]
        print(f"  {lab:16s} " + "  ".join(f"{f}%: {dr[f]}" for f in FRACS + [40, 50]))
    print("\nFalse alleles per mixture (median, max; at >=1% share median, max):")
    for lab in labels:
        fa, f1 = res[lab][0][2], res[lab][0][3]
        print(f"  {lab:16s} all {median(fa):5.1f} {max(fa):4d}   >=1%: {median(f1):5.1f} {max(f1):4d}   total {sum(fa)}")
    print("\nFalse alleles by how they differ from the closest expected allele (all mixtures):")
    for lab in labels:
        kinds = res[lab][0][4]
        print(f"  {lab:16s} " + "  ".join(f"{c}: {kinds[c]}" for c in ("1 SNP", "1 indel", "2+ edits", "unknown")))
    print("\nNegative controls (calls, of which strain alleles, reads, max reads in one call):")
    for lab in labels:
        negs = res[lab][1]
        tot = sum(x[1] for x in negs)
        strain = sum(x[2] for x in negs)
        print(f"  {lab:16s} {tot} calls in {len(negs)} negatives, {strain} are 3D7/Dd2/HB3 alleles, "
              f"max reads per call {max((x[4] for x in negs), default=0)}")
        for s, n, st, reads, mx in negs:
            if n:
                print(f"      {s:24s} {n:4d} calls ({st} strain), {reads} reads")


if __name__ == "__main__":
    main(sys.argv[1:] or ["rewrite"])

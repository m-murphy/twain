#!/usr/bin/env python3
"""Trace each missed minor-clone allele in the shared default runs to the step that lost it.

Usage: diag_misses.py [pair ...]   (default: every pair with diagnostics in diag/)

Inputs come from run_diag.sh. Each clone's own forward/reverse/merged sequence at a locus is its
top cluster when the pure sample is denoised alone. A locus is used when both pure samples have
one allele there and the alleles differ. For each mixture x locus where the minor allele is not
in allele_data.txt, the first step that fails is reported:

  F denoising   minor's forward sequence differs from major's and is not a forward cluster
  R denoising   same for reverse
  merge         both called, but no accepted (forward, reverse) pairing between them
  chimera       merged sequence flagged as a bimera
  after dada    in dada2.clusters.txt input but not in allele_data.txt (m4h annotate)
"""
import csv
import glob
import os
import re
import sys
from collections import Counter, defaultdict

D = "/Users/mmurphy/data/mad4hatter_bench/pairs"
O = f"{D}/diag"
csv.field_size_limit(1 << 30)
name_re = re.compile(r"MIX-\w+-f([0-9.]+)-d(\d+)-rep\d+$")
STAGES = ["F denoising", "R denoising", "F and R denoising", "merge", "chimera", "after dada"]


def rows(path):
    with open(path) as fh:
        yield from csv.DictReader(fh, delimiter="\t")


def split_input(name):
    """'<target>_<sample>_trimmed' -> (target, sample). Samples start with 'MIX-' or 'Zanz_'."""
    m = re.match(r"(.+?)_((?:MIX-|Zanz_).+)$", name.removesuffix("_trimmed"))
    return m.group(1), m.group(2)


def clusters(prefix):
    """(sample, target, dir) -> {sequence: cluster index}"""
    out = defaultdict(dict)
    for r in rows(f"{prefix}_denoised.tsv"):
        t, s = split_input(r["input"])
        out[(s, t, r["dir"])][r["sequence"]] = int(r["cluster"])
    return out


def pure_clone(sample):
    """target -> (F, R, merged dada sequence, allele_data asv) for single-allele loci."""
    p = f"{O}/pure-{sample}"
    cl = defaultdict(dict)
    for r in rows(f"{p}_denoised.tsv"):
        t, _ = split_input(r["input"])
        cl[(t, r["dir"])][r["sequence"]] = int(r["abundance"])
    run = f"{O}/runs/pure-{sample}"
    merged, asv = defaultdict(list), defaultdict(list)
    for r in rows(f"{run}/dada2.clusters.txt"):
        merged[r["locus"]].append(r["asv"])
    for r in rows(f"{run}/allele_data.txt"):
        if r["target_name"].startswith("Pf3D7"):
            asv[r["target_name"]].append(r["asv"])
    out = {}
    for t, a in asv.items():
        if len(a) != 1 or len(merged[t]) != 1 or not cl[(t, "F")] or not cl[(t, "R")]:
            continue
        top = lambda d: max(d, key=d.get)
        out[t] = (top(cl[(t, "F")]), top(cl[(t, "R")]), merged[t][0], a[0])
    return out


def analyse(pair, major, minor):
    A, Bc = pure_clone(major), pure_clone(minor)
    loci = [t for t in set(A) & set(Bc) if A[t][3] != Bc[t][3]]
    prefix = f"{O}/{pair}-shared"
    run = f"{O}/runs/{pair}-shared"
    cl = clusters(prefix)
    accepted = defaultdict(set)  # (sample, target) -> {(f, r)}
    for r in rows(f"{prefix}_merge.tsv"):
        if r["accept"] == "TRUE":
            t, s = split_input(r["input"])
            accepted[(s, t)].add((int(r["forward"]), int(r["reverse"])))
    bimera = {r["sequence"] for r in rows(f"{prefix}_bimera.tsv") if r["bimera"] == "TRUE"}
    in_dada = defaultdict(set)
    for r in rows(f"{run}/dada2.clusters.txt"):
        in_dada[(r["sampleID"], r["locus"])].add(r["asv"])
    called = defaultdict(set)
    for r in rows(f"{run}/allele_data.txt"):
        called[(r["sample_name"], r["target_name"])].add(r["asv"])
    samples = sorted({s for (s, _, _) in cl})

    result = []  # (frac, depth, target, stage or "hit", f_differs, r_differs)
    for s in samples:
        frac, depth = name_re.search(s).groups()
        for t in loci:
            if (s, t, "F") not in cl and (s, t, "R") not in cl:
                continue  # locus absent from this mixture entirely
            fa, ra, _, _ = A[t]
            fb, rb, mb, asvb = Bc[t]
            fdiff, rdiff = fa != fb, ra != rb
            if asvb in called[(s, t)]:
                stage = "hit"
            else:
                f_ok = fb in cl[(s, t, "F")]
                r_ok = rb in cl[(s, t, "R")]
                if fdiff and not f_ok and rdiff and not r_ok:
                    stage = "F and R denoising"
                elif fdiff and not f_ok:
                    stage = "F denoising"
                elif rdiff and not r_ok:
                    stage = "R denoising"
                elif not (f_ok and r_ok) or (cl[(s, t, "F")][fb], cl[(s, t, "R")][rb]) not in accepted[(s, t)]:
                    stage = "merge"
                elif mb in bimera:
                    stage = "chimera"
                elif mb in in_dada[(s, t)]:
                    stage = "after dada"
                else:
                    stage = "merge"  # merged sequence differs from the pure sample's
            result.append((float(frac), int(depth), t, stage, fdiff, rdiff))
    return loci, result


def main(pairs):
    spec = {l.split("\t")[0]: l.split("\t")[1:3] for l in open(f"{D}/pairs.tsv").read().splitlines() if l.strip()}
    pairs = pairs or [p for p in spec if os.path.exists(f"{O}/{p}-shared_merge.tsv")]
    total = Counter()
    by_frac = defaultdict(Counter)
    by_diff = defaultdict(Counter)
    for pair in pairs:
        loci, res = analyse(pair, *spec[pair])
        c = Counter(r[3] for r in res)
        total.update(c)
        for frac, _, _, stage, fd, rd in res:
            by_frac[frac][stage] += 1
            by_diff["F only" if fd and not rd else "R only" if rd and not fd else "both"][stage] += 1
        miss = sum(v for k, v in c.items() if k != "hit")
        print(f"{pair:6} loci {len(loci):3}  mixture-loci {len(res):5}  missed {miss:4} " +
              "  ".join(f"{k}: {c[k]}" for k in STAGES if c[k]))
    miss = sum(v for k, v in total.items() if k != "hit")
    print(f"\nAll pairs: {miss} misses of {sum(total.values())} mixture-loci")
    for k in STAGES:
        print(f"  {k:18} {total[k]:5}  ({100 * total[k] / max(miss, 1):.0f}% of misses)")
    print("\nBy minor fraction (misses by stage):")
    print("  frac   " + "".join(f"{k[:10]:>12}" for k in STAGES) + "       hit")
    for f in sorted(by_frac):
        print(f"  {f:<6} " + "".join(f"{by_frac[f][k]:12}" for k in STAGES) + f"{by_frac[f]['hit']:10}")
    print("\nBy where the alleles differ:")
    for k, c in sorted(by_diff.items()):
        print(f"  {k:7} " + "  ".join(f"{s}: {c[s]}" for s in ["hit"] + STAGES if c[s]))


if __name__ == "__main__":
    main(sys.argv[1:])

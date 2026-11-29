#!/usr/bin/env python3
"""Compare two dada2.clusters.txt files (baseline vs candidate).

Keys calls on (sampleID, locus, asv) and reports how far the candidate departs
from the baseline: identical calls, gained/lost ASVs, and read-count drift.

Usage: compare_clusters.py baseline/dada2.clusters.txt candidate/dada2.clusters.txt
"""
import csv
import sys
from collections import defaultdict


def load(path):
    calls = {}
    with open(path, newline="") as fh:
        for row in csv.DictReader(fh, delimiter="\t"):
            calls[(row["sampleID"], row["locus"], row["asv"])] = int(row["reads"])
    return calls


def main(base_path, cand_path):
    base, cand = load(base_path), load(cand_path)
    shared = base.keys() & cand.keys()
    lost = base.keys() - cand.keys()
    gained = cand.keys() - base.keys()

    same_reads = sum(base[k] == cand[k] for k in shared)
    base_reads = sum(base.values())
    cand_reads = sum(cand.values())

    print(f"baseline calls      {len(base):>10}   reads {base_reads:>12}")
    print(f"candidate calls     {len(cand):>10}   reads {cand_reads:>12}")
    print(f"shared calls        {len(shared):>10}   identical read counts {same_reads}")
    print(f"lost (base only)    {len(lost):>10}   reads {sum(base[k] for k in lost):>12}")
    print(f"gained (cand only)  {len(gained):>10}   reads {sum(cand[k] for k in gained):>12}")

    # Per sample x locus: does the set of called ASVs agree?
    def allele_sets(calls):
        sets = defaultdict(set)
        for s, l, a in calls:
            sets[(s, l)].add(a)
        return sets

    bs, cs = allele_sets(base), allele_sets(cand)
    loci = bs.keys() | cs.keys()
    agree = sum(bs.get(k, set()) == cs.get(k, set()) for k in loci)
    print(f"sample-loci with identical ASV sets  {agree}/{len(loci)}")

    worst = sorted(lost | gained, key=lambda k: -(base.get(k, 0) + cand.get(k, 0)))[:10]
    if worst:
        print("\nlargest differing calls (sample, locus, reads base -> cand):")
        for k in worst:
            print(f"  {k[0]}  {k[1]}  {base.get(k, 0)} -> {cand.get(k, 0)}")

    return 0 if not lost and not gained and same_reads == len(shared) else 1


if __name__ == "__main__":
    sys.exit(main(*sys.argv[1:3]))

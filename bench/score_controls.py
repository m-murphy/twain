#!/usr/bin/env python3
"""False positives in control samples under different configs.

Usage: score_controls.py <config_dir>...   (each with an allele_data.txt)

Negative controls (names containing "egative"/"eagtive"): every called allele is false.
Reports alleles, loci and allele reads, summed over the negative controls, plus the share of
calls supported by at most 2 reads.
Positive control (names containing "1Kpos"; a single strain): at each P. falciparum locus, every
allele beyond the most abundant is counted as an extra (likely false) minority allele.
"""
import csv
import sys
from collections import defaultdict


def main(*configs):
    print(f"{'config':40} | {'neg: alleles':>12} {'loci':>5} {'reads':>6} {'<=2 reads':>9} | {'pos: loci':>9} {'extra alleles':>13} {'max extra frac':>14}")
    for cfg in configs:
        neg_alleles = neg_reads = neg_small = 0
        neg_loci = set()
        pos = defaultdict(lambda: defaultdict(int))
        with open(f"{cfg}/allele_data.txt") as fh:
            for r in csv.DictReader(fh, delimiter="\t"):
                s, t, reads = r["sample_name"], r["target_name"], int(r["reads"])
                if "egative" in s or "eagtive" in s:
                    neg_alleles += 1
                    neg_reads += reads
                    neg_small += reads <= 2
                    neg_loci.add((s, t))
                elif "1Kpos" in s and t.startswith("Pf3D7"):
                    pos[(s, t)][r["asv"]] += reads
        extra = 0
        max_frac = 0.0
        for alleles in pos.values():
            total = sum(alleles.values())
            minor = sorted(alleles.values())[:-1]
            extra += len(minor)
            if minor:
                max_frac = max(max_frac, max(minor) / total)
        name = cfg.rstrip("/").split("/")[-1]
        small = f"{neg_small / neg_alleles:.0%}" if neg_alleles else "-"
        print(f"{name:40} | {neg_alleles:>12} {len(neg_loci):>5} {neg_reads:>6} {small:>9} | {len(pos):>9} {extra:>13} {max_frac:>14.3f}")


if __name__ == "__main__":
    main(*sys.argv[1:])

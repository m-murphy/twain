#!/usr/bin/env python3
"""Hold-out scoring on NICD 230131_VH00728 (never used for tuning; evaluation.md rule 1).

Usage: score_nicd.py <label> [<label> ...]
Reads ~/data/mad4hatter_bench/runs/nicd/NICD_230131_VH00728/<label>/results/allele_data.txt.

- 3D7 dilution series (3D7control-<density>, 0.05 to 10,000 parasites/µL, several preps): novel
  alleles per sample at D1 truth loci (any call that isn't the 3D7 allele), and loci where the
  3D7 allele is missing.
- DS4-DC2 series (W2 2% in D10 98%, 10 to 10,000/µL): W2 minor recovery at loci where W2 and D10
  differ and the D10 allele is called, and novel alleles per sample.
- Water negatives: calls.
Alleles are compared as unmasked pseudo-CIGARs with the paper's masks removed (as score_envmix).
"""
import csv
import os
import re
import sys
from collections import defaultdict
from statistics import median

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "envmix"))
import score_envmix as E  # noqa: E402

B = os.path.expanduser("~/data/mad4hatter_bench/runs/nicd/NICD_230131_VH00728")
DENS = {"0p05": 0.05, "0p1": 0.1, "1": 1, "10": 10, "100": 100, "1K": 1000, "10K": 10000}


def load(label, masks):
    d = defaultdict(lambda: defaultdict(lambda: defaultdict(int)))
    with open(f"{B}/{label}/results/allele_data.txt") as fh:
        for r in csv.DictReader(fh, delimiter="\t"):
            loc = r["target_name"]
            if loc not in masks:
                continue
            o, _ = E.ops(r["pseudocigar_unmasked"])
            d[r["sample_name"]][loc][E.unmasked(o, masks[loc])] += int(r["reads"])
    return d


def main(labels):
    truth, masks = E.load_truth()
    for lab in labels:
        d = load(lab, masks)
        pure = defaultdict(list)
        mix_rec = defaultdict(lambda: [0, 0])
        mix_false = defaultdict(list)
        negs = []
        for s, loci in d.items():
            m = re.search(r"3D7control-([0-9pK]+)_", s)
            mm = re.search(r"DS4-DC2-([0-9K]+)_", s)
            if m:
                dens = DENS[m.group(1)]
                novel = sum(1 for loc, al in loci.items() if "3D7" in truth[loc] for a in al if a != truth[loc]["3D7"])
                pure[dens].append(novel)
            elif mm:
                dens = DENS[mm.group(1)]
                nf = 0
                for loc, by in truth.items():
                    if "W2" not in by or "D10" not in by:
                        continue
                    al = loci.get(loc, {})
                    known = set(by.values())
                    nf += sum(1 for a in al if a not in known)
                    if by["W2"] != by["D10"] and by["D10"] in al:
                        mix_rec[dens][1] += 1
                        mix_rec[dens][0] += by["W2"] in al
                mix_false[dens].append(nf)
            elif "negative" in s.lower():
                negs.append(sum(len(al) for al in loci.values()))
        print(f"\n== {lab}")
        print("  3D7 dilution series, novel alleles per sample (median, max):",
              "  ".join(f"{k:g}/µL n={len(v)}: {median(v):g} ({max(v)})" for k, v in sorted(pure.items())))
        print("  DS4-DC2 (W2 2%): recovery / novel per sample:",
              "  ".join(f"{k:g}/µL: {h}/{n} ({h / n:.0%}) / {median(mix_false[k]):g}" for k, (h, n) in sorted(mix_rec.items()) if n))
        print("  water negatives, calls:", negs)


if __name__ == "__main__":
    main(sys.argv[1:])

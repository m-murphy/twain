#!/usr/bin/env python3
"""Score in-silico mixtures: minority-clone recovery and false alleles.

Usage: score_mix.py <truth_allele_data.txt> <sample_A> <sample_B> <config_dir>...

Ground truth comes from the pure samples' calls in <truth_allele_data.txt>. Only P. falciparum
targets where each pure sample has exactly one allele are used:
  informative: A and B differ (a mixture should contain both)
  shared:      A and B agree (any other allele there is false)
Mixture sample names must look like MIX-<pair>-f<fraction>-d<depth>-rep<n>.
Prints one table per config: rows = fraction, columns per depth:
  sens  = share of informative loci where B's exact ASV is called (mean over replicates)
  est   = median estimated B fraction at those loci (B reads / all reads at the locus)
  fp    = false alleles per sample (neither A's nor B's ASV), informative + shared loci
"""
import csv
import re
import statistics
import sys
from collections import defaultdict


def load(path):
    calls = defaultdict(lambda: defaultdict(dict))  # sample -> locus -> asv -> reads
    with open(path) as fh:
        for r in csv.DictReader(fh, delimiter="\t"):
            if r["target_name"].startswith("Pf3D7"):
                calls[r["sample_name"]][r["target_name"]][r["asv"]] = int(r["reads"])
    return calls


def main(truth_path, a, b, *configs):
    truth = load(truth_path)
    single = lambda s: {t: next(iter(v)) for t, v in truth[s].items() if len(v) == 1}
    ta, tb = single(a), single(b)
    loci = set(ta) & set(tb)
    informative = sorted(t for t in loci if ta[t] != tb[t])
    shared = sorted(t for t in loci if ta[t] == tb[t])
    print(f"truth: {len(informative)} informative loci, {len(shared)} shared loci\n")
    name_re = re.compile(r"MIX-.*-f([0-9.]+)-d(\d+)-rep(\d+)$")

    for cfg in configs:
        calls = load(f"{cfg}/allele_data.txt")
        cells = defaultdict(lambda: {"sens": [], "est": [], "fp": []})
        for s, by_locus in calls.items():
            m = name_re.search(s)
            if not m:
                continue
            f, d = float(m.group(1)), int(m.group(2))
            hits, ests, fp = 0, [], 0
            for t in informative:
                alleles = by_locus.get(t, {})
                total = sum(alleles.values())
                if tb[t] in alleles:
                    hits += 1
                    ests.append(alleles[tb[t]] / total)
                fp += sum(1 for x in alleles if x not in (ta[t], tb[t]))
            for t in shared:
                fp += sum(1 for x in by_locus.get(t, {}) if x != ta[t])
            c = cells[(f, d)]
            c["sens"].append(hits / len(informative))
            c["est"].extend(ests)
            c["fp"].append(fp)
        depths = sorted({d for _, d in cells})
        print(f"== {cfg.rstrip('/').split('/')[-1]}")
        print(f"{'B frac':>7} | " + " | ".join(f"{'d=' + str(d):^24}" for d in depths))
        print(f"{'':>7} | " + " | ".join(f"{'sens':>6} {'est':>7} {'fp/smp':>7}" for _ in depths))
        for f in sorted({f for f, _ in cells}):
            row = []
            for d in depths:
                c = cells.get((f, d))
                if not c:
                    row.append(f"{'-':>24}")
                    continue
                est = statistics.median(c["est"]) if c["est"] else float("nan")
                row.append(f"{statistics.mean(c['sens']):>6.2f} {est:>7.3f} {statistics.mean(c['fp']):>7.1f}")
            print(f"{f:>7} | " + " | ".join(row))
        print()


if __name__ == "__main__":
    main(*sys.argv[1:])

#!/usr/bin/env python3
"""Score mixture experiments over several strain pairs.

Usage: score_pairs.py [floor ...]   (default floors: 0 0.0025 0.005)

Ground truth: each pure sample's single allele per P. falciparum locus in the AE_RND3 run.
Informative loci (the two clones differ) are split by whether the minor clone's allele is in the
catalog (called at that locus in any catalog sample) or private to the minor clone.
Depths are grouped as "low" (50k pairs) and "high" (150k or 250k).
"""
import csv
import re
import sys
from collections import defaultdict

B = "/Users/mmurphy/data/mad4hatter_bench"
D = f"{B}/pairs"
SETTINGS = ["shared-pseudo-1e-120", "shared-pseudo-1e-40", "isolated-nopriors", "isolated-nopriors-1e-40", "isolated-catalog"]
FRACS = [0.005, 0.01, 0.02, 0.05, 0.1, 0.2]
name_re = re.compile(r"MIX-(\w+)-f([0-9.]+)-d(\d+)-rep(\d+)$")


def load(path):
    d = defaultdict(lambda: defaultdict(dict))
    with open(path) as fh:
        for r in csv.DictReader(fh, delimiter="\t"):
            if r["target_name"].startswith("Pf3D7"):
                d[r["sample_name"]][r["target_name"]][r["asv"]] = int(r["reads"])
    return d


def floored(alleles, floor):
    total = sum(alleles.values())
    return {a: n for a, n in alleles.items() if n / total >= floor}


def main(floors):
    truth = load(f"{B}/runs/AE_RND3/rewrite/results/allele_data.txt")
    catalog = load(f"{D}/catalog/run/allele_data.txt")
    in_catalog = {(t, a) for loci in catalog.values() for t, v in loci.items() for a in v}
    pairs = [l.split("\t")[:3] for l in open(f"{D}/pairs.tsv").read().splitlines() if l.strip()]

    # per pair: informative loci and their catalog coverage
    info = {}
    for pair, major, minor in pairs:
        ta = {t: next(iter(v)) for t, v in truth[major].items() if len(v) == 1}
        tb = {t: next(iter(v)) for t, v in truth[minor].items() if len(v) == 1}
        use = set(ta) & set(tb)
        inf = [t for t in use if ta[t] != tb[t]]
        covered = {t for t in inf if (t, tb[t]) in in_catalog}
        info[pair] = (ta, tb, use, inf, covered)
        print(f"{pair:6} informative {len(inf):3}, minor allele in catalog: {len(covered):3}, private: {len(inf) - len(covered):2}")
    print()

    for floor in floors:
        print(f"######## floor {floor:.2%}")
        for setting in SETTINGS:
            # (frac, depth_group, coverage) -> list of per-mixture sensitivities
            sens = defaultdict(list)
            per_pair = defaultdict(list)
            fp = defaultdict(list)
            for pair in info:
                path = f"{D}/{pair}/runs/{setting}/allele_data.txt"
                try:
                    mix = load(path)
                except FileNotFoundError:
                    continue
                ta, tb, use, inf, covered = info[pair]
                for s, loci in mix.items():
                    m = name_re.search(s)
                    if not m:
                        continue
                    f, d = float(m.group(2)), int(m.group(3))
                    grp = "low" if d <= 50000 else "high"
                    kept = {t: floored(v, floor) for t, v in loci.items()}
                    hit = {t: tb[t] in kept.get(t, {}) for t in inf}
                    for cov, loci_set in (("cov", covered), ("priv", set(inf) - covered)):
                        if loci_set:
                            sens[(f, grp, cov)].append(sum(hit[t] for t in loci_set) / len(loci_set))
                    sens[(f, grp, "all")].append(sum(hit.values()) / len(inf))
                    per_pair[(pair, f, grp)].append(sum(hit.values()) / len(inf))
                    fp[grp].append(sum(1 for t in use for a in kept.get(t, {}) if a not in (ta[t], tb[t])))
            mean = lambda xs: sum(xs) / len(xs) if xs else float("nan")
            print(f"== {setting}   false alleles/mixture: low {mean(fp['low']):.1f}, high {mean(fp['high']):.1f}")
            print(f"   {'minor':>6} | {'low: all':>9} {'cov':>5} {'priv':>5} | {'high: all':>9} {'cov':>5} {'priv':>5}")
            for f in FRACS:
                cells = [mean(sens[(f, g, c)]) for g in ("low", "high") for c in ("all", "cov", "priv")]
                print(f"   {f:>6.1%} | {cells[0]:>9.2f} {cells[1]:>5.2f} {cells[2]:>5.2f} | {cells[3]:>9.2f} {cells[4]:>5.2f} {cells[5]:>5.2f}")
            spread = "  ".join(f"{p}:{mean(per_pair[(p, 0.02, 'low')]):.2f}" for p in info if per_pair[(p, 0.02, 'low')])
            print(f"   per pair, 2% minor at 50k: {spread}")
        print()


if __name__ == "__main__":
    main([float(x) for x in sys.argv[1:]] or [0, 0.0025, 0.005])

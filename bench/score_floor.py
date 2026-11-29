#!/usr/bin/env python3
"""Post-hoc minimum within-locus fraction: sensitivity vs false alleles.

For each setting and floor, alleles below <floor> of their sample-locus reads are dropped, then:
  sens@f   minor-clone sensitivity on the mixtures (informative loci), per minor fraction and depth
  fp/mix   false alleles per mixture (neither clone's allele), 250k-pair mixtures
  pos      extra alleles in the clonal positive control (both batches, P. falciparum loci)
"""
import csv
import re
from collections import defaultdict

B = "/Users/mmurphy/data/mad4hatter_bench"
P = f"{B}/mixtures/pc-1130/runs"
C = f"{B}/catalog/AE_RND3-excl/runs2"
A_NAME = "Zanz_MH_09_AE_2024-08-19_8068183650_1Kpos"
B_NAME = "Zanz_MH_09_AE_2024-08-19_1130854350_1A"
SETTINGS = {  # name: (mixture run, positive-control run)
    "default (shared, pseudo)": (f"{P}/shared-pseudo-1e-120", f"{B}/runs/AE_RND3/rewrite/results"),
    "isolated, no priors": (f"{P}/isolated-pseudo-1e-120", f"{C}/controls-false-1e-120"),
    "isolated + catalog, 1e-120": (f"{P}/isolated-false-1e-120-catalog", f"{C}/controls-false-1e-120-catalog"),
    "isolated + catalog, 1e-40": (f"{P}/isolated-false-1e-40-catalog", f"{C}/controls-false-1e-40-catalog"),
}
FLOORS = [0, 0.0025, 0.005, 0.01, 0.02]
FRACS = [0.01, 0.02, 0.05]
DEPTHS = [50000, 250000]


def load(path):
    d = defaultdict(lambda: defaultdict(dict))
    with open(f"{path}/allele_data.txt") as fh:
        for r in csv.DictReader(fh, delimiter="\t"):
            if r["target_name"].startswith("Pf3D7"):
                d[r["sample_name"]][r["target_name"]][r["asv"]] = int(r["reads"])
    return d


def floored(alleles, floor):
    total = sum(alleles.values())
    return {a: n for a, n in alleles.items() if n / total >= floor}


truth = load(f"{B}/runs/AE_RND3/rewrite/results")
ta = {t: next(iter(v)) for t, v in truth[A_NAME].items() if len(v) == 1}
tb = {t: next(iter(v)) for t, v in truth[B_NAME].items() if len(v) == 1}
use = set(ta) & set(tb)
informative = [t for t in use if ta[t] != tb[t]]
name_re = re.compile(r"MIX-.*-f([0-9.]+)-d(\d+)-rep(\d+)$")

cols = [f"{f:.0%}@{d // 1000}k" for f in FRACS for d in DEPTHS]
print(f"{'setting':28} {'floor':>6} | " + " ".join(f"{c:>8}" for c in cols) + f" | {'fp/mix':>6} {'pos':>4}")
for name, (mix_dir, pos_dir) in SETTINGS.items():
    mix, pos = load(mix_dir), load(pos_dir)
    for floor in FLOORS:
        sens = defaultdict(list)
        fp_250 = []
        for s, loci in mix.items():
            m = name_re.search(s)
            if not m:
                continue
            f, d = float(m.group(1)), int(m.group(2))
            kept = {t: floored(v, floor) for t, v in loci.items()}
            sens[(f, d)].append(sum(tb[t] in kept.get(t, {}) for t in informative) / len(informative))
            if d == 250000:
                fp_250.append(sum(1 for t in use for a in kept.get(t, {}) if a not in (ta[t], tb[t])))
        extra = sum(len(floored(v, floor)) - 1 for s, loci in pos.items() if "1Kpos" in s for v in loci.values())
        cells = [sum(sens[(f, d)]) / len(sens[(f, d)]) for f in FRACS for d in DEPTHS]
        print(f"{name:28} {floor:>6.2%} | " + " ".join(f"{c:>8.2f}" for c in cells)
              + f" | {sum(fp_250) / len(fp_250):>6.1f} {extra:>4}")
    print()

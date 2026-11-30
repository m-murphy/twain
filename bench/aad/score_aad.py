#!/usr/bin/env python3
"""Hold-out scoring on AAD1017ZANZ (a field plate with coded lab mixtures; never used for tuning).

Usage: score_aad.py <label> [<label> ...]
Reads ~/data/mad4hatter_bench/runs/aad/AAD1017ZANZ/<label>/results/allele_data.txt, and
flags.tsv when present.

- Coded mixtures (PARAV3_*_<DS|TS|QS|7S>n-<DC|TC|QC|7C>m_<density>_*, ambiguous "_or_" names left
  out): recovery of expected alleles by expected fraction and density, at D1 truth loci where the
  most abundant expected allele is called; novel and other-strain alleles per mixture.
- Field samples (ZANZ22_*, SOUTHAFRICA22_*): calls per sample and how many are flagged.
- Negative controls: calls, and how many are flagged.
"""
import csv
import os
import re
import sys
from collections import Counter, defaultdict
from statistics import median

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "envmix"))
import score_envmix as E  # noqa: E402

B = os.path.expanduser("~/data/mad4hatter_bench/runs/aad/AAD1017ZANZ")
NAME = re.compile(r"((?:DS|TS|QS|7S)\d)-((?:DC|TC|QC|7C)\d+)_(\d+K?)_")
NEG = re.compile(r"neg|blank|water|ntc", re.I)


def tsv(p):
    with open(p) as fh:
        return list(csv.DictReader((l for l in fh if not l.startswith("#")), delimiter="\t"))


def main(labels):
    truth, masks = E.load_truth()
    strains, pcts = E.load_key()
    for lab in labels:
        d = f"{B}/{lab}/results"
        rows = tsv(f"{d}/allele_data.txt")
        flagged = set()
        if os.path.exists(f"{d}/flags.tsv"):
            flagged = {(r["sample"], r["locus"], r["asv"]) for r in tsv(f"{d}/flags.tsv")}
        calls = defaultdict(lambda: defaultdict(lambda: defaultdict(int)))
        field, neg = Counter(), Counter()
        for r in rows:
            s, loc = r["sample_name"], r["target_name"]
            f = (s, loc, r["asv"]) in flagged
            if s.startswith(("ZANZ22", "SOUTHAFRICA22")) and not NEG.search(s):
                field[("calls", s)] += 1
                field[("flagged", s)] += f
            elif NEG.search(s):
                neg["calls"] += 1
                neg["flagged"] += f
            if loc in masks and "_or_" not in s and NAME.search(s):
                o, _ = E.ops(r["pseudocigar_unmasked"])
                calls[s][loc][E.unmasked(o, masks[loc])] += int(r["reads"])
        rec = defaultdict(lambda: defaultdict(lambda: [0, 0]))
        false = defaultdict(list)
        for s, loci in calls.items():
            mix, comp, dens = NAME.search(s).groups()
            if mix not in strains or comp not in pcts or len(strains[mix]) != len(pcts[comp]):
                continue
            mixture = dict(zip(strains[mix], pcts[comp]))
            n_other = n_novel = 0
            for loc, bs in truth.items():
                if not all(st in bs for st in mixture):
                    continue
                exp = defaultdict(float)
                for st, pc in mixture.items():
                    exp[bs[st]] += pc
                called = loci.get(loc, {})
                if max(exp, key=exp.get) in called:
                    for a, fr in exp.items():
                        if fr < 100:
                            b = rec[dens][E.bucket(fr)]
                            b[1] += 1
                            b[0] += a in called
                known = set(bs.values())
                for a in called:
                    if a not in exp:
                        n_other += a in known
                        n_novel += a not in known
            false[dens].append((n_novel, n_other))
        print(f"\n== {lab}")
        for dens in sorted(rec, key=lambda x: float(x.rstrip("K")) * (1000 if x.endswith("K") else 1)):
            cells = "  ".join(f"{name} {h}/{n} ({h / n:.0%})" for _, _, name in E.BUCKETS for h, n in [rec[dens][name]] if n)
            fv = false[dens]
            print(f"  mixtures {dens:>3s}/µL n={len(fv):2d}: {cells} | novel {median(x[0] for x in fv):g} other-strain {median(x[1] for x in fv):g} per mixture")
        fs = [field[("calls", s)] for k, s in field if k == "calls"]
        ff = sum(field[("flagged", s)] for k, s in field if k == "calls")
        print(f"  field samples: {len(fs)}, median {median(fs) if fs else 0:g} calls per sample, {ff} of {sum(fs)} calls flagged")
        print(f"  negatives: {neg['calls']} calls, {neg['flagged']} flagged")


if __name__ == "__main__":
    main(sys.argv[1:])

#!/usr/bin/env python3
"""Evaluate M2 artifact flags (calls.tsv) and detectability (samples.tsv) on training runs.

Usage: eval_m2.py <label> [allele_label]
  Reads calls.tsv and samples.tsv from <label>/results/, and allele_data.txt from
  <allele_label>/results/ (defaults to <label>).
"""
import csv
import math
import os
import re
import sys
from collections import Counter, defaultdict

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "envmix"))
sys.path.insert(0, os.path.join(HERE, "isglobal"))
import score_envmix as E  # noqa: E402
import score_isglobal as S  # noqa: E402

B = os.path.expanduser("~/data/mad4hatter_bench/runs")
NEG = re.compile(r"neg|blank|water|ntc", re.I)
FLAG_ORDER = ["chimera", "stutter", "damage", "single_read_site", "low_confidence", "cross_talk", "matches_plate_sample"]


def tsv(p):
    with open(p) as fh:
        return list(csv.DictReader((l for l in fh if not l.startswith("#")), delimiter="\t"))


def base_flag(f):
    return f.split("(")[0].strip()


def main():
    label = sys.argv[1]
    al_label = sys.argv[2] if len(sys.argv) > 2 else label
    runs = [
        ("ENV_MixtureCTRL", "envmix/fastq"),
        ("SEQ_051520_SA", "envmix/fastq"),
        ("HFS22", "isglobal/fastq"),
        ("BOH22", "isglobal/fastq"),
    ]
    truth, masks = E.load_truth()
    strains, pcts = E.load_key()
    skip = dict(E.score(E.load_calls("rewrite", masks), truth, strains, pcts, None)[3])
    S.LABEL = al_label
    base, _ = S.load()
    tr = S.truths(base)

    for run, ds in runs:
        d = f"{B}/{ds}/{run}/{label}/results"
        ad = f"{B}/{ds}/{run}/{al_label}/results"
        if not os.path.exists(f"{d}/calls.tsv"):
            continue
        call_flags = {}
        for r in tsv(f"{d}/calls.tsv"):
            fl = [base_flag(x) for x in r["flags"].split(";") if x.strip()] if r["flags"] else []
            call_flags[(r["sample"], r["locus"], r["asv"])] = (r["log10_tail"] == "major", fl)

        rows = tsv(f"{ad}/allele_data.txt")
        by_sl = defaultdict(list)
        for r in rows:
            by_sl[(r["sample_name"], r["target_name"])].append((int(r["reads"]), r["asv"], r["pseudocigar_unmasked"]))

        counts = defaultdict(Counter)
        for (s, loc), items in by_sl.items():
            items.sort(reverse=True)
            if NEG.search(s):
                for reads, asv, _ in items:
                    _, fl = call_flags.get((s, loc, asv), (False, []))
                    counts["negative"]["total"] += 1
                    if fl:
                        counts["negative"]["ANY"] += 1
                    for f in set(fl):
                        counts["negative"][f] += 1
                continue
            if ds.startswith("envmix"):
                m = E.NAME.search(s)
                if not m or f"{run}:{s}" in skip or loc not in masks:
                    continue
                mix, comp, _ = m.groups()
                if mix not in strains or comp not in pcts or len(strains[mix]) != len(pcts[comp]):
                    continue
                bs = truth[loc]
                if not all(st in bs for st in strains[mix]):
                    continue
                exp = {bs[st] for st in strains[mix]}
                all_st = set(bs.values())
            else:
                p = S.parse(f"{run}:{s}")
                if not p or p[1] in (0, 100) or "k135_95" in s:
                    continue
                t3, to = tr[run]["3D7"], tr[run].get(p[0], {})
                if loc not in t3 or loc not in to:
                    continue
                exp = {t3[loc], to[loc]}
                all_st = exp
            for idx, (reads, asv, cig) in enumerate(items):
                is_maj, fl = call_flags.get((s, loc, asv), (idx == 0, []))
                if is_maj:
                    continue
                if ds.startswith("envmix"):
                    o, _ = E.ops(cig)
                    o = E.unmasked(o, masks[loc])
                    cat = "real_minor" if o in exp else ("other_strain" if o in all_st else "novel_false")
                else:
                    a = re.sub("N+", "N", asv)
                    cat = "real_minor" if a in exp else "novel_false"
                counts[cat]["total"] += 1
                if fl:
                    counts[cat]["ANY"] += 1
                if any(f != "cross_talk" for f in fl):
                    counts[cat]["ANY_M2"] += 1
                for f in set(fl):
                    counts[cat][f] += 1

        print(f"\n=== {run} ({label}) ===")
        for cat in ("novel_false", "real_minor", "other_strain", "negative"):
            c = counts[cat]
            n = c["total"]
            if not n:
                continue
            parts = [f"ANY={c['ANY']}({c['ANY']/n:.0%})"]
            for f in FLAG_ORDER:
                if c[f]:
                    parts.append(f"{f}={c[f]}({c[f]/n:.0%})")
            print(f"  {cat:12s} ({n:4d}): " + ", ".join(parts))


if __name__ == "__main__":
    main()

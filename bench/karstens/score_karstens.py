#!/usr/bin/env python3
"""Score DADA2 (pool=FALSE, pool=pseudo), VSEARCH UNOISE, and twain on Karstens et al. (2019)
SRP155048 ZymoBIOMICS 8-strain (9-ASV) 16S V4 serial dilution series (D0..D8 + Blank).

Reports per dilution tier:
  - Expected Zymo ASV recovery (out of 9 expected ASVs; exact or substring match to trimmed Zymo V4)
  - Non-Zymo (contaminant/spurious) ASV count & read fraction
  - twain fitted N (genomes) across the 3-fold serial dilution D0 -> D8
  - twain --contamination / mechanism flags on non-Zymo vs Zymo calls
"""
import csv
import os
import sys
from collections import defaultdict


DILUTION_ORDER = ["D0", "D1", "D2", "D3", "D4", "D5", "D6", "D7", "D8", "Blank"]


def load_fasta(path):
    seqs = {}
    name = None
    buf = []
    with open(path) as fh:
        for line in fh:
            line = line.strip()
            if line.startswith(">"):
                if name:
                    seqs[name] = "".join(buf).upper()
                name = line[1:].split()[0]
                buf = []
            elif line:
                buf.append(line)
    if name:
        seqs[name] = "".join(buf).upper()
    return seqs


def match_zymo(asv, zymo_seqs):
    """Return matching Zymo ASV name if exact or exact substring match (handles slight trim differences)."""
    a = asv.upper()
    for name, ref in zymo_seqs.items():
        if a == ref or ref in a or a in ref:
            return name
    return None


def load_dada_table(path):
    # columns: sample, asv, reads
    by_s = defaultdict(list)
    with open(path) as fh:
        for r in csv.DictReader(fh, delimiter="\t"):
            by_s[r["sample"]].append((r["asv"], int(r["reads"]), []))
    return by_s


def load_twain_calls(path, drop_flags=()):
    by_s = defaultdict(list)
    drop_set = set(drop_flags)
    with open(path) as fh:
        for r in csv.DictReader(fh, delimiter="\t"):
            raw_flags = r.get("flags", "").strip()
            flags = [f for f in raw_flags.split(";") if f and f != "-" and f != "none"]
            if drop_set and any(f.split("(")[0] in drop_set for f in flags):
                continue
            by_s[r["sample"]].append((r["asv"], int(r["reads"]), flags))
    return by_s


def load_vsearch_clusters(path):
    by_s = defaultdict(list)
    with open(path) as fh:
        for r in csv.DictReader(fh, delimiter="\t"):
            by_s[r["sampleID"]].append((r["asv"], int(r["reads"]), []))
    return by_s


def score_method(label, by_s, zymo_seqs):
    rows = []
    for s in DILUTION_ORDER:
        calls = by_s.get(s, [])
        tot_reads = sum(n for _, n, _ in calls)
        matched_names = set()
        zymo_reads = 0
        non_zymo_asvs = 0
        non_zymo_reads = 0
        non_zymo_flagged = 0
        zymo_flagged = 0
        for asv, n, flags in calls:
            m = match_zymo(asv, zymo_seqs)
            if m:
                matched_names.add(m)
                zymo_reads += n
                if flags:
                    zymo_flagged += 1
            else:
                non_zymo_asvs += 1
                non_zymo_reads += n
                if flags:
                    non_zymo_flagged += 1
        rows.append({
            "method": label,
            "sample": s,
            "zymo_asvs": len(matched_names),
            "non_zymo_asvs": non_zymo_asvs,
            "non_zymo_flagged": non_zymo_flagged,
            "zymo_flagged": zymo_flagged,
            "tot_reads": tot_reads,
            "zymo_pct": 100.0 * zymo_reads / tot_reads if tot_reads else 0.0,
            "non_zymo_pct": 100.0 * non_zymo_reads / tot_reads if tot_reads else 0.0,
        })
    return rows


def main():
    work = os.path.expanduser(sys.argv[1])
    zymo_fa = os.path.expanduser(sys.argv[2])
    zymo_seqs = load_fasta(zymo_fa)
    print(f"Loaded {len(zymo_seqs)} Zymo V4 reference ASVs from {zymo_fa}")

    methods = []
    for name, fn in [
        ("DADA2 pool=false", "dada2_pool_false.tsv"),
        ("DADA2 pool=pseudo", "dada2_pool_pseudo.tsv"),
    ]:
        p = os.path.join(work, fn)
        if os.path.exists(p):
            methods.append((name, load_dada_table(p)))

    vp = os.path.join(work, "vsearch_unoise/dada2.clusters.txt")
    if os.path.exists(vp):
        methods.append(("VSEARCH UNOISE", load_vsearch_clusters(vp)))

    for sub, label in [
        ("twain_default", "twain (all)"),
        ("twain_mr3", "twain mr3 (all)"),
    ]:
        cp = os.path.join(work, sub, "calls.tsv")
        if os.path.exists(cp):
            methods.append((label, load_twain_calls(cp)))
            methods.append((label.replace("(all)", "(!chim)"), load_twain_calls(cp, drop_flags=("chimera",))))
            methods.append((label.replace("(all)", "(unflagged)"), load_twain_calls(cp, drop_flags=("chimera", "stutter", "damage", "single_read_site", "low_confidence", "cross_talk"))))

    all_rows = []
    for label, by_s in methods:
        rows = score_method(label, by_s, zymo_seqs)
        all_rows.extend(rows)
        print(f"\n=== {label} ===")
        print(f"{'Sample':7s} {'Zymo/9':>6s} {'NonZymo':>8s} {'NZ_Flag':>8s} {'Reads':>8s} {'Zymo%':>7s} {'NZ%':>7s}")
        for r in rows:
            print(f"{r['sample']:7s} {r['zymo_asvs']:4d}/9 {r['non_zymo_asvs']:8d} {r['non_zymo_flagged']:8d} {r['tot_reads']:8d} {r['zymo_pct']:6.2f}% {r['non_zymo_pct']:6.2f}%")

    # Print twain fitted N across dilutions
    sp = os.path.join(work, "twain_default/samples.tsv")
    if os.path.exists(sp):
        print("\n=== twain fitted N across 3-fold serial dilution ===")
        by_s = {}
        with open(sp) as fh:
            for r in csv.DictReader(fh, delimiter="\t"):
                by_s[r["sample"]] = r
        print(f"{'Sample':7s} {'Pairs':>8s} {'Prior_N':>9s} {'Fitted_N':>9s} {'Damage':>9s} {'DetShare':>9s}")
        for s in DILUTION_ORDER:
            r = by_s.get(s)
            if r:
                print(f"{s:7s} {r['pairs']:>8s} {r['prior_genomes']:>9s} {r['genomes']:>9s} {r['damage']:>9s} {r['detection_share']:>9s}")

    out_tsv = os.path.join(work, "karstens_summary.tsv")
    with open(out_tsv, "w", newline="") as fh:
        w = csv.DictWriter(fh, fieldnames=list(all_rows[0].keys()), delimiter="\t")
        w.writeheader()
        w.writerows(all_rows)
    print(f"\nWrote {out_tsv}")


if __name__ == "__main__":
    main()

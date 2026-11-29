#!/usr/bin/env python3
"""Score coded lab-control mixtures (DS/TS/QS/7S × DC/TC/QC/7C) at D1 against the paper truth.

Usage: score_envmix.py <label> [<label> ...]    e.g. rewrite pool-false omega40 catalog

Reads runs/envmix/fastq/<run>/<label>/results/allele_data.txt for every run in RUNS.

Truth: bench/truth/paper_truth_D1.csv (9 strains, 166 D1 loci, masked pseudo-CIGARs). A call's
allele is its unmasked pseudo-CIGAR with variants inside the paper's masked regions removed, so
calls that differ only in masked repeats count as one allele (their reads are summed).

Masks are 1-based [start, end) ranges; at each locus the union of every strain's masks is
applied to truth and calls alike.

Per mixture, each strain allele's expected fraction is the sum of the percentages of the strains
carrying it. Recovery counts a locus only when its most abundant expected allele is called
(otherwise it is a dropout). False alleles are counted at every locus, dropouts included, and are
split into "other strain" (an allele of one of the 9 strains not in this mixture: contamination)
and "novel". Novel alleles are also split by how they differ from the closest expected allele.

QC: a mixture is excluded (and listed) if it has < MIN_READS D1 reads, or if any strain's
observed share (median over loci where its allele is private in the mixture and >= 20 reads
are called) is more than MAX_DEV percentage points off its label: a failed or mislabelled sample.
"""
import csv
import os
import re
import sys
from collections import defaultdict
from statistics import median

B = "/Users/mmurphy/data/mad4hatter_bench"
HERE = os.path.dirname(os.path.abspath(__file__))
TRUTH = os.path.join(HERE, "..", "truth")
PANEL = os.path.join(HERE, "..", "..", "panel")
RUNS = ["ENV_MixtureCTRL", "SEQ_051520_SA"]
csv.field_size_limit(1 << 30)
NAME = re.compile(r"((?:DS|TS|QS|7S)\d)-((?:DC|TC|QC|7C)\d+)-(\d+)-parasitedensity")
MIN_READS = 10_000
MAX_DEV = 25
BUCKETS = [(0, 1.5, "≤1%"), (1.5, 3, "2%"), (3, 7.5, "5%"), (7.5, 12.5, "10%"),
           (12.5, 35, "15–30%"), (35, 101, "≥40%")]


def ops(cigar):
    """-> (set of variants, list of masked [start, end) ranges)."""
    out, masks = set(), []
    for m in re.finditer(r"(\d+)\+(\d+)N|(\d+)([ID])=([ACGTN]+)|(\d+)([ACGTN])", cigar or ""):
        if m.group(1):
            a = int(m.group(1))
            masks.append((a, a + int(m.group(2))))
        elif m.group(3):
            out.add((int(m.group(3)), m.group(4), m.group(5)))
        else:
            out.add((int(m.group(6)), "S", m.group(7)))
    return out, masks


def load_truth():
    conv = {}
    with open(os.path.join(PANEL, "D1.1", "target_id_conversion_table.tsv")) as fh:
        for r in csv.DictReader(fh, delimiter="\t"):
            conv[r["old_name"]] = r["new_name"]
    truth = defaultdict(dict)   # locus -> strain -> frozenset(ops)
    masks = {}                  # locus -> masked ranges (same for every strain)
    with open(os.path.join(TRUTH, "paper_truth_D1.csv")) as fh:
        for r in csv.DictReader(fh):
            old = r["locus"].rsplit("-", 1)[0]
            if old not in conv:
                continue
            o, mk = ops(r["pseudo_cigar"])
            loc = conv[old]
            truth[loc][r["Strain"].replace("DD2", "Dd2")] = o
            masks.setdefault(loc, set()).update(mk)
    # One locus (Pf3D7_07_v3-1028330) has strain-specific masks. Use the union of every
    # strain's masks at a locus, for truth and calls alike.
    for loc, by_strain in truth.items():
        for st, o in by_strain.items():
            by_strain[st] = unmasked(o, masks[loc])
    return truth, masks


def unmasked(o, mk):
    """Drop variants inside masked [start, end) ranges (1-based, as in the pseudo-CIGAR)."""
    return frozenset(x for x in o if not any(a <= x[0] < b for a, b in mk))


def edit_class(a, expected):
    """Novel allele -> how it differs from the closest expected allele: '1 indel', '1 SNP', '2+ edits'."""
    diff = min((a ^ e for e in expected), key=len)
    if len(diff) > 2 or (len(diff) == 2 and {x[0] for x in diff} != {next(iter(diff))[0]}):
        return "2+ edits"
    # One edit shows as 1 op (added/removed) or 2 ops at one position (base changed).
    return "1 indel" if any(x[1] in "ID" for x in diff) else "1 SNP"


def load_key():
    strains, pcts = {}, {}
    with open(os.path.join(TRUTH, "mixture_strains.csv")) as fh:
        for r in csv.DictReader(fh):
            strains[r["Mixture"]] = [r[f"S{i}"] for i in range(1, 8) if r[f"S{i}"]]
    with open(os.path.join(TRUTH, "mixture_percentages.csv")) as fh:
        for r in csv.DictReader(fh):
            pcts[r["Mixture"]] = [float(r[f"S{i}"]) for i in range(1, 8) if r[f"S{i}"]]
    return strains, pcts


def load_calls(label, masks):
    """-> {sample: {locus: {allele ops: reads}}} at D1 truth loci."""
    d = defaultdict(lambda: defaultdict(lambda: defaultdict(int)))
    for run in RUNS:
        path = f"{B}/runs/envmix/fastq/{run}/{label}/results/allele_data.txt"
        with open(path) as fh:
            for r in csv.DictReader(fh, delimiter="\t"):
                loc = r["target_name"]
                if loc not in masks:
                    continue
                o, _ = ops(r["pseudocigar_unmasked"])
                o = unmasked(o, masks[loc])
                d[f"{run}:{r['sample_name']}"][loc][o] += int(r["reads"])
    return d


def bucket(f):
    return next(name for lo, hi, name in BUCKETS if lo <= f < hi)


def qc(calls, mixture, truth):
    """-> None if the sample passes, else the reason."""
    reads = sum(sum(al.values()) for al in calls.values())
    if reads < MIN_READS:
        return f"{reads} D1 reads"
    for st, p in mixture.items():
        shares = []
        for loc, by_strain in truth.items():
            if not all(x in by_strain for x in mixture):
                continue
            mine = by_strain[st]
            if any(by_strain[o] == mine for o in mixture if o != st):
                continue
            al = calls.get(loc, {})
            tot = sum(n for a, n in al.items() if a in {by_strain[o] for o in mixture})
            if tot >= 20:
                shares.append(100 * al.get(mine, 0) / tot)
        if len(shares) >= 5 and abs(median(shares) - p) > MAX_DEV:
            return f"{st} labelled {p:g}%, observed {median(shares):.0f}%"
    return None


def score(d, truth, strains, pcts, skip=None):
    rec = defaultdict(lambda: defaultdict(lambda: [0, 0]))   # mixture size -> bucket -> [hit, n]
    dropouts = defaultdict(int)
    false_rows = []   # (sample, n_strains, density, other-strain, novel, novel >= 1%)
    false_kinds = defaultdict(lambda: defaultdict(int))   # n_strains -> edit class -> novel alleles
    excluded = []
    for s in sorted(d):
        m = NAME.search(s)
        if not m:
            continue
        mix, comp, dens = m.groups()
        if mix not in strains or comp not in pcts or len(strains[mix]) != len(pcts[comp]):
            continue
        k = len(strains[mix])
        mixture = dict(zip(strains[mix], pcts[comp]))
        why = qc(d[s], mixture, truth) if skip is None else skip.get(s)
        if why:
            excluded.append((s, why))
            continue
        n_other = n_novel = n_novel1 = 0
        for loc, by_strain in truth.items():
            if not all(st in by_strain for st in mixture):
                continue
            exp = defaultdict(float)
            for st, p in mixture.items():
                exp[by_strain[st]] += p
            called = d[s].get(loc, {})
            major = max(exp, key=exp.get)
            dropped = major not in called
            dropouts[k] += dropped
            for a, f in exp.items():
                if f < 100 and not dropped:
                    b = rec[k][bucket(f)]
                    b[1] += 1
                    b[0] += a in called
            known = set(by_strain.values())
            tot = sum(called.values())
            for a, n in called.items():
                if a in exp:
                    continue
                if a in known:
                    n_other += 1
                else:
                    n_novel += 1
                    n_novel1 += n / tot >= 0.01
                    false_kinds[k][edit_class(a, exp)] += 1
        false_rows.append((s, k, int(dens), n_other, n_novel, n_novel1))
    return rec, dropouts, false_rows, excluded, false_kinds


def negatives(d, truth):
    out = []
    for s in sorted(d):
        if "Negative" not in s and "blank" not in s.lower():
            continue
        calls = [(loc, a, n) for loc, al in d[s].items() for a, n in al.items()]
        strain = sum(1 for loc, a, _ in calls if a in set(truth.get(loc, {}).values()))
        out.append((s, len(calls), strain, sum(n for *_, n in calls), max((n for *_, n in calls), default=0)))
    return out


def main(labels):
    truth, masks = load_truth()
    strains, pcts = load_key()
    res = {lab: None for lab in labels}
    skip = None   # QC is decided on the first label's calls and applied to every label
    for lab in labels:
        d = load_calls(lab, masks)
        res[lab] = (score(d, truth, strains, pcts, skip), negatives(d, truth))
        if skip is None:
            skip = dict(res[lab][0][3])
    print(f"Excluded by QC (decided on {labels[0]} calls, applied to every setting):")
    for s, why in res[labels[0]][0][3]:
        print(f"  {s:80s} {why}")
    sizes = sorted({k for lab in labels for k in res[lab][0][0]})
    for k in sizes:
        print(f"\nExpected-allele recovery, {k}-strain mixtures (loci where the major allele is called):")
        print(f"{'fraction':>9s} " + " ".join(f"{lab:>16s}" for lab in labels))
        for _, _, name in BUCKETS:
            cells = []
            for lab in labels:
                h, n = res[lab][0][0][k][name]
                cells.append(f"{h}/{n} ({h / n:.0%})" if n else "-")
            print(f"{name:>9s} " + " ".join(f"{c:>16s}" for c in cells))
        print(f"{'dropouts':>9s} " + " ".join(f"{res[lab][0][1][k]:>16d}" for lab in labels))
    print("\nFalse alleles per mixture, median (max): other-strain alleles | novel | novel >= 1% share")
    for lab in labels:
        rows = res[lab][0][2]
        for k in sizes:
            for dens in sorted({r[2] for r in rows if r[1] == k}):
                sub = [r for r in rows if r[1] == k and r[2] == dens]
                f = lambda i: f"{median(r[i] for r in sub):5.1f} ({max(r[i] for r in sub):3d})"
                print(f"  {lab:12s} {k}-strain {dens:>6d}/µL n={len(sub):3d}   {f(3)} | {f(4)} | {f(5)}")
    print("\nNovel false alleles by how they differ from the closest expected allele (all mixtures):")
    for lab in labels:
        fk = res[lab][0][4]
        for k in sizes:
            print(f"  {lab:12s} {k}-strain  " + "  ".join(f"{c}: {fk[k][c]}" for c in ("1 SNP", "1 indel", "2+ edits")))
    print("\nNegative controls (calls, of which strain alleles, reads, max reads in one call):")
    for lab in labels:
        for s, n, st, reads, mx in res[lab][1]:
            print(f"  {lab:12s} {s:70s} {n:4d} calls ({st} strain), {reads} reads, max {mx}")


if __name__ == "__main__":
    main(sys.argv[1:] or ["rewrite"])

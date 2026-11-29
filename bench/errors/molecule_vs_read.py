#!/usr/bin/env python3
"""Measurements 1 and 2 for the caller design: where errors arise and how they spread.

On pure-strain samples, every read that differs from the strain's allele is an error. In the
part of the amplicon both reads of a pair cover, each difference is classified by read pair:

- molecule: forward and reverse reads show the same alternative base. The change is in the
  DNA molecule (PCR error, damage, or something present before PCR).
- read: only one of the two reads differs. A sequencing error.

For each sample: error rates per covered base by class, the substitution spectrum, and how
many error events reach a given share of the reads at their position. Across the pure samples
of one run: the dispersion index of each error event's count (1 under Poisson).

Usage: molecule_vs_read.py
"""
import glob
import os
import sys
from collections import Counter, defaultdict
from statistics import median

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import store

B = os.path.expanduser("~/data/mad4hatter_bench")
PURE = {
    "BOH22": ["N3D7_100a_S56", "N3D7_100b_S72", "N3D7_1Ka_S7", "N3D7_1Kb_S120"],
    "HFS22": ["N3D710ka_S56", "N3D710kb_S152", "N3D710kc_S248",
              "N3D7100Ka_S7", "N3D7100Kb_S103", "N3D7100Kc_S199"],
}
DENSITY = {"100": "100/µL", "1K": "1,000/µL", "10k": "10,000/µL", "100K": "100,000/µL"}
COMP = bytes.maketrans(b"ACGTN", b"TGCAN")
MIN_OVERLAP = 20
MIN_COV = 500          # read pairs at a position before its error share is counted


def density(sample):
    for k in ("100K", "10k", "1K", "100"):
        if k in sample:
            return DENSITY[k]


def rc(s):
    return s.translate(COMP)[::-1]


def derep_dir(run):
    work = f"{B}/runs/isglobal/fastq/{run}/rewrite/work"
    for cmd in glob.glob(f"{work}/*/*/.command.sh"):
        if "dada_overlaps" in open(cmd).read():
            return os.path.join(os.path.dirname(cmd), "derep")
    raise SystemExit(f"no DADA2 task under {work}")


def overlap_offset(fm, rcm):
    """Offset o with fm[o:] == rcm[:len(fm) - o] (longest overlap first), or None."""
    for o in range(0, len(fm) - MIN_OVERLAP + 1):
        if fm[o:] == rcm[:len(fm) - o]:
            return o
    return None


def mismatches(a, b):
    return sum(x != y for x, y in zip(a, b))


def scan_sample(ddir, sample):
    cov = Counter()                      # (amp, pos) -> read pairs covering it in the overlap
    ev = Counter()                       # (amp, pos, ref, alt, kind) -> read pairs
    skipped = 0
    for amp, a in store.amplicons(ddir, sample):
        if not amp.startswith("Pf3D7") or not a.pairs:
            continue
        fm = a.f_seqs[max(range(len(a.f_counts)), key=a.f_counts.__getitem__)]
        rcm = rc(a.r_seqs[max(range(len(a.r_counts)), key=a.r_counts.__getitem__)])
        o = overlap_offset(fm, rcm)
        if o is None:
            skipped += 1
            continue
        ref = fm + rcm[len(fm) - o:]
        for fi, ri, c in a.pairs:
            f, r = a.f_seqs[fi], rc(a.r_seqs[ri])
            s_r = o + len(rcm) - len(r)              # where the reverse read starts in ref
            if s_r < 0 or len(f) > len(ref):
                continue
            # read pairs with an indel or another allele: skip
            if mismatches(f, ref) > 3 or mismatches(r, ref[s_r:]) > 3:
                continue
            for j in range(max(s_r, 0), min(len(f), s_r + len(r))):
                fb, rb, m = f[j], r[j - s_r], ref[j]
                cov[(amp, j)] += c
                if fb == m and rb == m:
                    continue
                if fb == rb:
                    kind, alt = "molecule", fb
                elif rb == m:
                    kind, alt = "read", fb
                elif fb == m:
                    kind, alt = "read", rb
                else:
                    kind, alt = "conflict", fb
                ev[(amp, j, chr(m), chr(alt), kind)] += c
    return cov, ev, skipped


def main():
    per = {}
    for run, samples in PURE.items():
        ddir = derep_dir(run)
        for s in samples:
            per[(run, s)] = scan_sample(ddir, s)

    print("Error rates in the read-pair overlap, per covered base (pure 3D7):")
    print(f"{'run':6s} {'sample':16s} {'density':>12s} {'bases':>11s} {'molecule':>10s} {'read':>10s}"
          f"  {'molecule C>T/G>A':>17s}  events ≥0.5% / ≥1% / ≥2% (molecule | read)")
    for (run, s), (cov, ev, skipped) in per.items():
        bases = sum(cov.values())
        tot = Counter()
        spec = Counter()
        share = defaultdict(list)
        for (amp, j, m, alt, kind), n in ev.items():
            tot[kind] += n
            if kind == "molecule":
                spec[f"{m}>{alt}"] += n
            if cov[(amp, j)] >= MIN_COV:
                share[kind].append(n / cov[(amp, j)])
        damage = (spec["C>T"] + spec["G>A"]) / max(1, sum(spec.values()))
        cnt = lambda k, t: sum(x >= t for x in share[k])
        print(f"{run:6s} {s:16s} {density(s):>12s} {bases:11d} {tot['molecule'] / bases:10.2e} "
              f"{tot['read'] / bases:10.2e}  {damage:17.0%}  "
              f"{cnt('molecule', .005):4d} / {cnt('molecule', .01):3d} / {cnt('molecule', .02):3d} | "
              f"{cnt('read', .005):4d} / {cnt('read', .01):3d} / {cnt('read', .02):3d}")

    print("\nDispersion of error counts across a run's pure samples (index = 1 under Poisson):")
    print("events with at least 10 expected reads in total; median and share with index > 5")
    for run, samples in PURE.items():
        for kind in ("molecule", "read"):
            keys = set()
            for s in samples:
                keys |= {(a, j, m, alt) for (a, j, m, alt, k) in per[(run, s)][1] if k == kind}
            idx = []
            for key in keys:
                amp, j = key[0], key[1]
                c = [per[(run, s)][1].get((*key, kind), 0) for s in samples]
                n = [per[(run, s)][0].get((amp, j), 0) for s in samples]
                if min(n) == 0:
                    continue
                rate = sum(c) / sum(n)
                if rate * sum(n) < 10:
                    continue
                exp = [ni * rate for ni in n]
                idx.append(sum((ci - ei) ** 2 / ei for ci, ei in zip(c, exp)) / (len(samples) - 1))
            if idx:
                print(f"  {run} {kind:9s} events {len(idx):6d}  median {median(idx):8.1f}  "
                      f"> 5: {sum(x > 5 for x in idx) / len(idx):5.0%}  > 50: {sum(x > 50 for x in idx) / len(idx):5.0%}")

    print("\nMolecule errors at >= 0.5% share (positions with >= 500 pairs): do they recur?")
    print("recurrent = the same change at >= 0.1% in at least half of the other pure samples (both runs)")
    allsamples = [(r, s) for r, ss in PURE.items() for s in ss]
    def sh(rs, key):
        cov, ev, _ = per[rs]
        n = cov.get(key[:2], 0)
        return ev.get((*key, "molecule"), 0) / n if n >= MIN_COV else None
    tot_rec = tot = 0
    rec_spec, solo_spec = Counter(), Counter()
    for rs in allsamples:
        cov, ev, _ = per[rs]
        hits = [k[:4] for k, n in ev.items() if k[4] == "molecule" and cov[k[:2]] >= MIN_COV and n / cov[k[:2]] >= .005]
        rec = 0
        for key in hits:
            others = [sh(o, key) for o in allsamples if o != rs]
            others = [x for x in others if x is not None]
            r = len(others) > 0 and sum(x >= .001 for x in others) >= len(others) / 2
            rec += r
            (rec_spec if r else solo_spec)[f"{key[2]}>{key[3]}"] += 1
        tot_rec += rec; tot += len(hits)
        print(f"  {rs[0]} {rs[1]:16s} {density(rs[1]):>12s}  {len(hits):4d} events, recurrent {rec:4d} ({rec / max(1, len(hits)):.0%})")
    print(f"  all: {tot} events, {tot_rec / max(1, tot):.0%} recurrent")
    top = lambda c: ", ".join(f"{k} {v}" for k, v in c.most_common(6))
    print(f"  spectrum, recurrent:       {top(rec_spec)}")
    print(f"  spectrum, sample-specific: {top(solo_spec)}")

    print("\nLoci skipped (no exact forward/reverse overlap between the major reads):",
          {s: v[2] for (_, s), v in per.items()})


if __name__ == "__main__":
    main()

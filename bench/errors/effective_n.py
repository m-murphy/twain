#!/usr/bin/env python3
"""Does the effective number of input genomes (N) track parasite density?

Two estimates, on samples whose density is known from their names:

A. Pure 3D7 (ISGlobal, 100 to 100,000 parasites/µL). A sample-specific molecule error that
   arose on one template in the first PCR cycle, or as damage on one strand, reaches about
   1/(2N) of the reads. So the largest sample-specific error shares give N ≈ 1 / (2 × share).
   Reported: the 90th percentile and maximum share, and N from each.

B. ENV two-strain mixtures, sequenced at 1,000 and 10,000 parasites/µL with the same
   composition. A minor strain's share at a locus varies by sampling (binomial, f(1-f)/N) and
   by amplification bias at that locus. Taking the difference between the two densities at
   each locus cancels the bias, leaving var(diff) ≈ f(1-f) (1/N_1000 + 1/N_10000). If N
   scales with density, N_1000 ≈ 1.1 f(1-f) / var(diff). Also reported: f(1-f)/var(share)
   at each density alone, which includes bias, so it is a lower bound on N.

Usage: effective_n.py
"""
import os
import sys
from collections import defaultdict
from statistics import mean, median, pvariance, quantiles

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
sys.path.insert(0, os.path.join(HERE, "..", "envmix"))
import molecule_vs_read as M
import score_envmix as E

MIN_LOCUS_READS = 500


def pure():
    per = {}
    for run, samples in M.PURE.items():
        ddir = M.derep_dir(run)
        for s in samples:
            per[(run, s)] = M.scan_sample(ddir, s)
    allsamples = list(per)

    def share(rs, key):
        cov, ev, _ = per[rs]
        n = cov.get(key[:2], 0)
        return ev.get((*key, "molecule"), 0) / n if n >= M.MIN_COV else None

    print("A. Pure 3D7: largest sample-specific molecule-error shares (positions with >= 500 pairs)")
    print(f"{'sample':16s} {'density':>12s} {'errors':>7s} {'p90 share':>10s} {'max share':>10s}"
          f" {'N from p90':>11s} {'N from max':>11s}")
    for rs in allsamples:
        cov, ev, _ = per[rs]
        solo = []
        for k, n in ev.items():
            if k[4] != "molecule" or cov[k[:2]] < M.MIN_COV:
                continue
            x = n / cov[k[:2]]
            if x < 0.002:
                continue
            others = [share(o, k[:4]) for o in allsamples if o != rs]
            others = [v for v in others if v is not None]
            if others and sum(v >= .001 for v in others) >= len(others) / 2:
                continue        # recurrent hotspot, not a one-template event
            solo.append(x)
        if len(solo) < 10:
            print(f"{rs[1]:16s} {M.density(rs[1]):>12s} {len(solo):7d}   (too few)")
            continue
        p90, mx = quantiles(solo, n=10)[-1], max(solo)
        print(f"{rs[1]:16s} {M.density(rs[1]):>12s} {len(solo):7d} {p90:10.4f} {mx:10.4f}"
              f" {1 / (2 * p90):11.0f} {1 / (2 * mx):11.0f}")


def envmix():
    truth, masks = E.load_truth()
    strains, pcts = E.load_key()
    d = E.load_calls("rewrite", masks)
    groups = defaultdict(dict)     # (mix, comp) -> density -> {locus: (minor share)}, f label
    for s in sorted(d):
        m = E.NAME.search(s)
        if not m:
            continue
        mix, comp, dens = m.groups()
        if mix not in strains or comp not in pcts or len(strains[mix]) != 2:
            continue
        mixture = dict(zip(strains[mix], pcts[comp]))
        if E.qc(d[s], mixture, truth):
            continue
        minor = min(mixture, key=mixture.get)
        if mixture[minor] == 50:
            continue
        other = max(mixture, key=mixture.get)
        shares = {}
        for loc, by in truth.items():
            if minor not in by or other not in by or by[minor] == by[other]:
                continue
            al = d[s].get(loc, {})
            tot = al.get(by[minor], 0) + al.get(by[other], 0)
            if tot >= MIN_LOCUS_READS:
                shares[loc] = al.get(by[minor], 0) / tot
        groups[(mix, comp)][int(dens)] = (shares, mixture[minor])

    print("\nB. ENV two-strain mixtures: minor-strain share across loci")
    print(f"{'mixture':12s} {'minor':>6s} {'f obs 1K':>9s} {'f obs 10K':>9s} {'loci':>5s}"
          f" {'N≥ (1K alone)':>13s} {'N≥ (10K alone)':>14s} {'N_1000 (diff)':>13s}")
    est = []
    for (mix, comp), by_d in sorted(groups.items()):
        if 1000 not in by_d or 10000 not in by_d:
            continue
        (s1, f), (s10, _) = by_d[1000], by_d[10000]
        loci = sorted(set(s1) & set(s10))
        if len(loci) < 20:
            continue
        a, b = [s1[l] for l in loci], [s10[l] for l in loci]
        fo = (mean(a) + mean(b)) / 2
        lb = lambda x: mean(x) * (1 - mean(x)) / pvariance(x) if pvariance(x) else float("inf")
        vd = pvariance([x - y for x, y in zip(a, b)])
        n1 = 1.1 * fo * (1 - fo) / vd if vd else float("inf")
        est.append((f, n1))
        print(f"{mix + '-' + comp:12s} {f:5g}% {mean(a):9.3f} {mean(b):9.3f} {len(loci):5d}"
              f" {lb(a):13.0f} {lb(b):14.0f} {n1:13.0f}")
    if est:
        print(f"  median N_1000 from the differences: {median(n for _, n in est):.0f}")


if __name__ == "__main__":
    pure()
    envmix()

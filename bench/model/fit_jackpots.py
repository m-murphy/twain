#!/usr/bin/env python3
"""Fit the template/PCR-jackpot model (caller.md, stages 1-2) to molecule-error tails in pure samples.

Usage: uv run --with numpy --with scipy fit_jackpots.py model_errors_pure.tsv [--eta 0.9] [--cmax 12]

Data: errors seen by both reads (kind = both) from errors_from_level1.py. For each sample and
class (A>G/T>C, C>T/G>A, other), the number of errors whose share of the major is in each bin
of BINS. Below 1% the share is dominated by each site's steady background (hotspots), which this
fit does not model, so only shares >= 1% are used.

Model, per site and alternative base, for a sample with N input genomes:
  - polymerase errors at PCR cycle c (1..cmax): Poisson(2N (1+eta)^(c-1) mu_class) mutant strands,
    each reaching share A / (2N (1+eta)^c), A ~ Gamma(alpha, 1/alpha);
  - damage (C>T/G>A only), before PCR: Poisson(2N delta_s) damaged strands, share A / (2N).
For shares well above the background, mutants rarely stack, so the expected number of errors
with share in [lo, hi) is linear in the rates:
  sites x sum_c 2N (1+eta)^(c-1) mu P(lo <= A/(2N(1+eta)^c) < hi)   (+ the damage term)
Counts are Poisson. Fitted: N per sample (log scale), mu per class, delta per sample, alpha.
"""
import argparse
import csv
from collections import defaultdict

import numpy as np
from scipy import optimize, stats

BINS = [0.01, 0.02, 0.05, 1.01]
CLASSES = ["A>G/T>C", "C>T/G>A", "other"]


def cls(ref, alt):
    m = ref + ">" + alt
    return 0 if m in ("A>G", "T>C") else 1 if m in ("C>T", "G>A") else 2


def load(path, recurrent=0):
    rows = list(csv.DictReader(open(path), delimiter="\t"))
    # Recurrent sites: the same change at >= 0.1% in >= `recurrent` other samples. Their share is a
    # steady per-site background (hotspot), not a jackpot, so they are left out when asked.
    seen = defaultdict(set)
    for r in rows:
        if r["kind"] == "both" and int(r["pairs"]) / int(r["major_pairs"]) >= 0.001:
            seen[(r["locus"], r["pos"], r["alt"])].add(r["sample"])
    samples = sorted({r["sample"] for r in rows}, key=lambda s: (int(next(r["density"] for r in rows if r["sample"] == s)), s))
    dens = {r["sample"]: int(r["density"]) for r in rows}
    idx = {s: i for i, s in enumerate(samples)}
    counts = np.zeros((len(samples), 3, len(BINS) - 1))
    # opportunities: overlap positions x alt bases of the class. Approximated from base composition
    # of P. falciparum amplicons (~75% A/T): A>G/T>C 1 alt at A/T; C>T/G>A 1 alt at C/G; other: the
    # remaining 2 alts at A/T and 2 at C/G.
    opp = np.zeros((len(samples), 3))
    for r in rows:
        i = idx[r["sample"]]
        if r["kind"] == "site":
            n = int(r["overlap_len"])
            opp[i] += [0.75 * n, 0.25 * n, 2 * n]
        elif r["kind"] == "both":
            if recurrent and len(seen[(r["locus"], r["pos"], r["alt"])] - {r["sample"]}) >= recurrent:
                continue
            sh = int(r["pairs"]) / int(r["major_pairs"])
            b = np.searchsorted(BINS, sh, side="right") - 1
            if 0 <= b < len(BINS) - 1:
                counts[i, cls(r["ref"], r["alt"]), b] += 1
    return samples, dens, counts, opp


def expected(logN, mu, delta, alpha, eta, cmax, opp):
    """-> (samples, classes, bins) expected counts."""
    S = len(logN)
    out = np.zeros((S, 3, len(BINS) - 1))
    lo, hi = np.array(BINS[:-1]), np.array(BINS[1:])
    gam = stats.gamma(alpha, scale=1 / alpha)
    for i in range(S):
        N = np.exp(logN[i])
        for c in range(1, cmax + 1):
            u = 2 * N * (1 + eta) ** c
            lam = 2 * N * (1 + eta) ** (c - 1)
            p = gam.cdf(hi * u) - gam.cdf(lo * u)
            for k in range(3):
                out[i, k] += opp[i, k] * lam * mu[k] * p
        u = 2 * N
        p = gam.cdf(hi * u) - gam.cdf(lo * u)
        out[i, 1] += opp[i, 1] * 2 * N * delta[i] * p
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("errors")
    ap.add_argument("--eta", type=float, default=0.9)
    ap.add_argument("--cmax", type=int, default=12)
    ap.add_argument("--exclude-recurrent", type=int, default=0, metavar="K",
                    help="drop changes seen at >= 0.1%% in >= K other samples (hotspots)")
    a = ap.parse_args()
    samples, dens, counts, opp = load(a.errors, a.exclude_recurrent)
    S = len(samples)

    def unpack(x):
        return x[:S], np.exp(x[S:S + 3]), np.exp(x[S + 3:2 * S + 3]), np.exp(x[2 * S + 3])

    def nll(x):
        logN, mu, delta, alpha = unpack(x)
        e = expected(logN, mu, delta, alpha, a.eta, a.cmax, opp) + 1e-12
        # weak priors keep unidentified parameters (N at high density, delta with no damage) finite
        pen = 0.5 * np.sum(((np.log(delta) - np.log(1e-6)) / 3) ** 2) + 0.5 * np.sum(((logN - np.log(dens_arr)) / 4) ** 2)
        return float(np.sum(e - counts * np.log(e))) + pen

    dens_arr = np.array([dens[s] for s in samples], float)
    x0 = np.concatenate([np.log(dens_arr / 10), np.log([3e-5, 1e-5, 3e-6]), np.log(np.full(S, 1e-6)), [np.log(8.0)]])
    best = None
    for start in range(4):
        x = x0 + (np.random.default_rng(start).normal(0, 0.5, x0.size) if start else 0)
        r = optimize.minimize(nll, x, method="L-BFGS-B", options={"maxiter": 5000})
        if best is None or r.fun < best.fun:
            best = r
    logN, mu, delta, alpha = unpack(best.x)
    e = expected(logN, mu, delta, alpha, a.eta, a.cmax, opp)
    print(f"eta {a.eta} (fixed), cycles modelled 1..{a.cmax}; alpha {alpha:.2f}; -logL {best.fun:.1f}")
    print("mu per site per cycle: " + ", ".join(f"{c} {m:.2e}" for c, m in zip(CLASSES, mu)))
    print(f"\n{'sample':16s} {'dens':>7s} {'N':>9s} {'N/dens':>8s} {'damage':>9s}   observed / expected per bin {BINS[:-1]} (classes {', '.join(CLASSES)})")
    for i, s in enumerate(samples):
        cells = "  ".join("/".join(f"{int(counts[i, k, b])}:{e[i, k, b]:.1f}" for b in range(len(BINS) - 1)) for k in range(3))
        N = np.exp(logN[i])
        print(f"{s:16s} {dens[s]:7d} {N:9.1f} {N / dens[s]:8.4f} {delta[i]:9.2e}   {cells}")
    # profile: how well each sample's N is pinned (likelihood drop of 2 units)
    print("\nN interval per sample (where -logL rises by 2, others fixed):")
    for i, s in enumerate(samples):
        base = best.fun
        grid = np.linspace(best.x[i] - 6, best.x[i] + 6, 241)
        ok = []
        for g in grid:
            x = best.x.copy()
            x[i] = g
            if nll(x) - base <= 2:
                ok.append(g)
        print(f"  {s:16s} {np.exp(min(ok)):9.1f} - {np.exp(max(ok)):9.1f}{'  (upper end open)' if max(ok) >= grid[-1] - 1e-9 else ''}")


if __name__ == "__main__":
    main()

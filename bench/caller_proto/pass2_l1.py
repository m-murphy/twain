#!/usr/bin/env python3
"""Pass-2 prototype v2, on level 1: rates split by whether one read or both saw each base.

Usage: uv run --with duckdb pass2_l1.py <level1 dir> <run> <out dada2.clusters.txt>
           [--log10p 6] [--min-share 0.005] [--min-reads 3] [--min-parent 50] [--pseudo 2000]

Changes from pass2.py (the v1 prototype), each aimed at a measured failure:

- Region. Every edit is classed by where it sits in its parent: inside the read overlap of most
  of the parent's pairs ('both': only molecule errors survive pass 1) or outside it ('one':
  molecule plus sequencing errors). Class rates and opportunities are per region. v1 pooled
  them, so single-read positions got the much lower molecule-error floor; 75% of ENV's
  single-SNP false alleles are at single-read bases.
- Rates are empirical-Bayes means: (error pairs over samples + pseudo x class rate) /
  (parent pairs over samples + pseudo). Parents need only `min_parent` pairs (v1: 500, which
  left low-depth loci unfitted; most ENV false alleles are at loci under 1,000 pairs).
- Leave-one-out: when a sample is called, its own counts are removed from the rates, so a real
  minor never sets its own error rate.

Alleles (never errors) and calling are as in pass2.py: greedy by abundance, negative-binomial
tail against errors from every more abundant haplotype. The jackpot model (caller.md, stage 2)
is not in this version.
"""
import argparse
import math
import os
import sys
from collections import defaultdict

import duckdb

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from pass2 import COMPLEX_RATE_PER_BASE, DEFAULT_RATE, edits, homopolymer_len, nb_log10_tail, write  # noqa: E402


def load(l1, run):
    """-> {sample: {locus: [(seq, pairs, (ov_start, ov_end)), ...] by pairs desc}}."""
    pat = lambda t: f"read_parquet('{l1}/pass1=*/run={run}/{t}.parquet')"
    con = duckdb.connect()
    rows = con.execute(f"""
      with sp as (select sample, locus, hap, ov_start, ov_end,
                         row_number() over (partition by sample, locus, hap order by pairs desc, ov_start) r
                  from {pat('span')})
      select h.sample, h.locus, h.seq, h.pairs, sp.ov_start, sp.ov_end
      from {pat('haplotype')} h join sp using (sample, locus, hap)
      where sp.r = 1 order by h.sample, h.locus, h.hap""").fetchall()
    out = defaultdict(lambda: defaultdict(list))
    for s, l, seq, n, a, b in rows:
        out[s][l].append((seq, n, (a, b)))
    return out


def region(span, pos):
    a, b = span
    return "both" if a <= pos < b else "one"


def edit_class(parent, span, e):
    reg = region(span, e[1])
    if e[0] == "S":
        return (reg, "S", e[2] + ">" + e[3])
    seq = e[2]
    if len(set(seq)) == 1:
        return (reg, e[0], "hp", min(homopolymer_len(parent, e[1], seq[0]) + (1 if e[0] == "I" else 0), 12))
    return (reg, e[0], "len", len(seq))


def opportunities(parent, span):
    out = defaultdict(int)
    for i, b in enumerate(parent):
        if b not in "ACGT":
            continue
        reg = region(span, i)
        for alt in "ACGT":
            if alt != b:
                out[(reg, "S", f"{b}>{alt}")] += 1
    i = 0
    while i < len(parent):
        j = i
        while j < len(parent) and parent[j] == parent[i]:
            j += 1
        if parent[i] in "ACGT":
            reg = region(span, i)
            run = min(j - i, 12)
            out[(reg, "D", "hp", run)] += 1
            out[(reg, "I", "hp", min(run + 1, 12))] += 1
        i = j
    for i in range(len(parent) + 1):
        nb = {parent[i - 1] if i > 0 else "", parent[i] if i < len(parent) else ""}
        if "N" not in nb:
            out[(region(span, min(i, len(parent) - 1)), "I", "hp", 1)] += sum(1 for b in "ACGT" if b not in nb)
    for i, b in enumerate(parent):
        if b in "ACGT":
            reg = region(span, i)
            for k in range(2, 9):
                out[(reg, "D", "len", k)] += 1
                out[(reg, "I", "len", k)] += 1
    return out


class Model:
    """Per-edit error counts by sample, for leave-one-out empirical-Bayes rates."""

    def __init__(self, pseudo):
        self.pseudo = pseudo
        self.y = defaultdict(lambda: defaultdict(int))       # (locus, parent, edit) -> sample -> error pairs
        self.n = defaultdict(lambda: defaultdict(int))       # (locus, parent) -> sample -> parent pairs
        self.cls_y = defaultdict(float)
        self.cls_opp = defaultdict(float)
        self.cls = {}
        self.edit_cls = {}

    def rate(self, locus, parent, span, e, sample):
        key = (locus, parent, e)
        c = self.edit_cls.get(key) or edit_class(parent, span, e)
        floor = self.cls.get(c, DEFAULT_RATE)
        ys = self.y.get(key)
        ns = self.n.get((locus, parent))
        if not ns:
            return floor
        Y = sum(ys.values()) - ys.get(sample, 0) if ys else 0
        Nn = sum(ns.values()) - ns.get(sample, 0)
        return max((Y + self.pseudo * floor) / (Nn + self.pseudo), 0.0)


def fit(data, min_parent, pseudo):
    real = defaultdict(set)
    for loci in data.values():
        for locus, haps in loci.items():
            if haps and haps[0][1] >= min_parent:
                real[locus].add(haps[0][0])
    m = Model(pseudo)
    for sample, loci in data.items():
        for locus, haps in loci.items():
            parents = [(s, n, sp) for s, n, sp in haps if n >= min_parent and s in real[locus]]
            for p, n_p, sp in parents:
                m.n[(locus, p)][sample] += n_p
                for c, v in opportunities(p, sp).items():
                    m.cls_opp[c] += v * n_p
            if not parents:
                continue
            for s, n, _ in haps:
                if s in real[locus]:
                    continue
                for p, n_p, sp in parents:
                    if abs(len(p) - len(s)) > 8:
                        continue
                    e = edits(p, s)
                    if e is not None and len(e) == 1:
                        key = (locus, p, e[0])
                        m.y[key][sample] += n
                        c = edit_class(p, sp, e[0])
                        m.edit_cls[key] = c
                        m.cls_y[c] += n
                        break
    m.cls = {c: m.cls_y[c] / m.cls_opp[c] for c in m.cls_y if m.cls_opp.get(c)}
    return m, real


def call(data, m, log10p, min_share, min_reads, phi):
    out = []
    for sample, loci in sorted(data.items()):
        for locus, haps in sorted(loci.items()):
            tot = sum(n for _, n, _ in haps)
            if not haps or haps[0][1] < min_reads:
                continue
            called = [(haps[0][0], haps[0][1])]
            for s, n, _ in haps[1:]:
                if n < min_reads or n < min_share * tot:
                    break
                lam = 0.0
                for p, n_p, sp in haps:
                    if n_p < n or p == s:
                        continue
                    if abs(len(p) - len(s)) > 8:
                        d = sum(a != b for a, b in zip(p, s)) + abs(len(p) - len(s))
                        lam += n_p * COMPLEX_RATE_PER_BASE ** max(d, 1)
                        continue
                    e = edits(p, s)
                    if e is None:
                        d = sum(a != b for a, b in zip(p, s)) + abs(len(p) - len(s))
                        lam += n_p * COMPLEX_RATE_PER_BASE ** max(d, 1)
                        continue
                    r = 1.0
                    for x in e:
                        r *= m.rate(locus, p, sp, x, sample)
                    lam += n_p * r
                if nb_log10_tail(n, lam, phi) < -log10p:
                    called.append((s, n))
            out.append((sample, locus, called))
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("level1")
    ap.add_argument("run")
    ap.add_argument("out")
    ap.add_argument("--log10p", type=float, default=6)
    ap.add_argument("--min-share", type=float, default=0.005)
    ap.add_argument("--min-reads", type=int, default=3)
    ap.add_argument("--min-parent", type=int, default=50)
    ap.add_argument("--pseudo", type=float, default=2000)
    ap.add_argument("--phi", type=float, default=0.25)
    a = ap.parse_args()
    data = load(a.level1, a.run)
    m, _ = fit(data, a.min_parent, a.pseudo)
    calls = call(data, m, a.log10p, a.min_share, a.min_reads, a.phi)
    write(calls, a.out)
    one = {c: r for c, r in m.cls.items() if c[0] == "one" and c[1] == "S"}
    both = {c: r for c, r in m.cls.items() if c[0] == "both" and c[1] == "S"}
    print(f"{len(data)} samples, {len(m.y)} fitted edits, {sum(len(c) for *_, c in calls)} calls")
    print("substitution class rates, one read vs both:",
          f"median one {sorted(one.values())[len(one) // 2]:.2e}, median both {sorted(both.values())[len(both) // 2]:.2e}")


if __name__ == "__main__":
    main()

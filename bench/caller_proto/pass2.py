#!/usr/bin/env python3
"""Prototype of pass 2 (docs/design/caller.md), on pass-1 evidence tables. To be ported to Rust.

Usage: pass2.py <evidence dir> <out dada2.clusters.txt> [--log10p 6] [--min-share 0.005] [--min-reads 3]

Version 1: per-run, per-locus error model plus a greedy Poisson test; no N, no clone prior,
no database.

Error model. A locus's alleles are the haplotypes that are the most abundant at that locus in
some sample with >= 500 reads. In every sample, each allele present with >= 500 reads is a
parent; every other haplotype one edit from a parent contributes its share of that parent
(the most abundant such parent) at (locus, parent, edit). The rate of an edit is the 0.75
quantile of its share over the samples where its parent is a parent, zeros included. Rates
are floored at the run-wide rate of the edit's class (substitution type, or indel by
homopolymer length), computed over every place the class can occur in the parents.

Calling. Haplotypes in order of reads. The first is called. A later one is called when its
reads are improbable as errors from all called haplotypes combined: Poisson upper tail with
mean sum_p reads_p x rate(p -> s), below 10^-log10p, and its share is >= min_share.
"""
import argparse
import glob
import math
import os
from collections import defaultdict

DEFAULT_RATE = 1e-7          # an edit class never seen
COMPLEX_RATE_PER_BASE = 1e-6  # differences that aren't substitutions or one indel


def lcp(a, b):
    n = min(len(a), len(b))
    i = 0
    while i < n and a[i] == b[i]:
        i += 1
    return i


def edits(parent, s):
    """-> list of edits turning parent into s, or None if too complex.
    Edit: ("S", pos, ref, alt) | ("D", pos, seq) | ("I", pos, seq), positions in parent."""
    if len(parent) == len(s):
        diff = [(i, parent[i], s[i]) for i in range(len(s)) if parent[i] != s[i]]
        if len(diff) <= 2:
            return [("S", i, a, b) for i, a, b in diff]
        # A deletion and an insertion of the same length look like a run of substitutions.
        p = diff[0][0]
        q = len(s) - 1 - diff[-1][0]
        al = align_edits(parent, s, p, parent[p:len(parent) - q], s[p:len(s) - q])
        subs = None if len(diff) > 6 else [("S", i, a, b) for i, a, b in diff]
        cands = [x for x in (al, subs) if x is not None]
        return min(cands, key=len) if cands else None
    p = lcp(parent, s)
    q = lcp(parent[::-1], s[::-1])
    q = min(q, len(parent) - p, len(s) - p)
    mid_p, mid_s = parent[p:len(parent) - q], s[p:len(s) - q]
    if mid_p and mid_s:
        return align_edits(parent, s, p, mid_p, mid_s)
    if mid_p:   # deletion of mid_p at p; left-normalize
        k = len(mid_p)
        while p > 0 and parent[p - 1] == parent[p - 1 + k]:
            p -= 1
        return [("D", p, parent[p:p + k])] if k <= 8 else None
    k = len(mid_s)
    x = mid_s
    while p > 0 and parent[p - 1] == x[-1]:
        x = x[-1] + x[:-1]
        p -= 1
    return [("I", p, x)] if k <= 8 else None


def align_edits(parent, s, offset, a, b, max_edits=6):
    """Global alignment (unit costs) of the differing middles a (parent) and b; -> edits or None."""
    if abs(len(a) - len(b)) > 8 or len(a) * len(b) > 90000:
        return None
    n, m = len(a), len(b)
    INF = 10 ** 9
    d = [[INF] * (m + 1) for _ in range(n + 1)]
    for i in range(n + 1):
        d[i][0] = i
    for j in range(m + 1):
        d[0][j] = j
    for i in range(1, n + 1):
        ai, row, prev = a[i - 1], d[i], d[i - 1]
        for j in range(1, m + 1):
            row[j] = min(prev[j - 1] + (ai != b[j - 1]), prev[j] + 1, row[j - 1] + 1)
    if d[n][m] > max_edits * 2:
        return None
    out, i, j = [], n, m
    while i > 0 or j > 0:
        if i > 0 and j > 0 and d[i][j] == d[i - 1][j - 1] + (a[i - 1] != b[j - 1]):
            if a[i - 1] != b[j - 1]:
                out.append(("S", offset + i - 1, a[i - 1], b[j - 1]))
            i, j = i - 1, j - 1
        elif i > 0 and d[i][j] == d[i - 1][j] + 1:
            k = i
            while i > 0 and d[i][j] == d[i - 1][j] + 1 and (i == k or True):
                i -= 1
                if not (i > 0 and d[i][j] == d[i - 1][j] + 1):
                    break
            out.append(normalize_del(parent, offset + i, k - i))
        else:
            k = j
            while j > 0 and d[i][j] == d[i][j - 1] + 1:
                j -= 1
                if not (j > 0 and d[i][j] == d[i][j - 1] + 1):
                    break
            out.append(normalize_ins(parent, offset + i, b[j:k]))
    return out[::-1] if len(out) <= max_edits else None


def normalize_del(parent, p, k):
    while p > 0 and parent[p - 1] == parent[p - 1 + k]:
        p -= 1
    return ("D", p, parent[p:p + k])


def normalize_ins(parent, p, x):
    while p > 0 and parent[p - 1] == x[-1]:
        x = x[-1] + x[:-1]
        p -= 1
    return ("I", p, x)


def homopolymer_len(seq, pos, base):
    """Length of the run of `base` in seq starting at pos (after left-normalization)."""
    n = 0
    while pos + n < len(seq) and seq[pos + n] == base:
        n += 1
    return n


def edit_class(parent, e):
    if e[0] == "S":
        return ("S", e[2] + ">" + e[3])
    seq = e[2]
    if len(set(seq)) == 1:
        return (e[0], "hp", min(homopolymer_len(parent, e[1], seq[0]) + (1 if e[0] == "I" else 0), 12))
    return (e[0], "len", len(seq))


def load(evdir):
    """-> {sample: {locus: [(seq, reads), ...] sorted by reads}}."""
    out = {}
    for path in sorted(glob.glob(os.path.join(evdir, "*.evidence.tsv"))):
        sample = os.path.basename(path)[: -len(".evidence.tsv")]
        loci = defaultdict(list)
        with open(path) as fh:
            next(fh)
            for line in fh:
                f = line.rstrip("\n").split("\t")
                loci[f[0]].append((f[4], int(f[5])))
        for v in loci.values():
            v.sort(key=lambda x: (-x[1], x[0]))
        out[sample] = loci
    return out


def opportunities(major):
    """-> {class: number of places in the major where an edit of that class can occur}.
    The N spacer of joined reads is not sequence: no edits are counted in or next to it."""
    out = defaultdict(int)
    for b in major:
        for alt in "ACGT":
            if alt != b and b in "ACGT":
                out[("S", f"{b}>{alt}")] += 1
    i = 0
    while i < len(major):
        j = i
        while j < len(major) and major[j] == major[i]:
            j += 1
        if major[i] in "ACGT":
            run = min(j - i, 12)
            out[("D", "hp", run)] += 1
            out[("I", "hp", min(run + 1, 12))] += 1
        i = j
    # Inserting a base equal to neither neighbour makes a new run of one.
    for i in range(len(major) + 1):
        nb = {major[i - 1] if i > 0 else "", major[i] if i < len(major) else ""}
        if "N" not in nb:
            out[("I", "hp", 1)] += sum(1 for b in "ACGT" if b not in nb)
    n = sum(1 for b in major if b in "ACGT")
    for k in range(2, 9):
        out[("D", "len", k)] += n
        out[("I", "len", k)] += n
    return out


def alleles(data, min_major):
    """-> {locus: haplotypes that are the most abundant at the locus in some sample with
    >= min_major reads}. In a mixture run each strain is the major somewhere; in field runs
    real minors that never lead stay out, and the rate quantile keeps them from mattering."""
    out = defaultdict(set)
    for loci in data.values():
        for locus, haps in loci.items():
            if haps and haps[0][1] >= min_major:
                out[locus].add(haps[0][0])
    return out


def fit(data, min_major=500, quantile=0.75):
    """-> (rate per (locus, parent, edit), rate per class).

    Fits against every allele present in a sample with >= min_major reads, so mixtures whose
    major is below 50% count, and so does each strain of a mixture. Haplotypes that are alleles
    themselves are never errors. An error haplotype is charged to its most abundant one-edit
    parent. A rate is the edit's share of its parent at the given quantile over the samples
    where that parent is a parent; a class's rate is the sum of its rates over its
    opportunities in those parents."""
    real = alleles(data, min_major)
    shares = defaultdict(lambda: defaultdict(float))   # (locus, parent, edit) -> sample -> share
    eligible = defaultdict(set)                         # (locus, parent) -> samples
    for sample, loci in data.items():
        for locus, haps in loci.items():
            parents = [(s, n) for s, n in haps if n >= min_major and s in real[locus]]
            for p, _ in parents:
                eligible[(locus, p)].add(sample)
            if not parents:
                continue
            for s, n in haps:
                if s in real[locus]:
                    continue
                for p, n_p in parents:
                    e = edits(p, s)
                    if e is not None and len(e) == 1:
                        shares[(locus, p, e[0])][sample] += n / n_p
                        break
    rates = {}
    cls_sum = defaultdict(float)
    for (locus, p, e), by_sample in shares.items():
        xs = sorted(by_sample.get(x, 0.0) for x in eligible[(locus, p)])
        r = xs[min(len(xs) - 1, int(quantile * len(xs)))]
        rates[(locus, p, e)] = r
        cls_sum[edit_class(p, e)] += r
    opp = defaultdict(int)
    for locus, p in eligible:
        for k, v in opportunities(p).items():
            opp[k] += v
    cls = {k: cls_sum[k] / opp[k] for k in cls_sum if opp.get(k)}
    return rates, cls


def rate(locus, parent, s, rates, cls):
    e = edits(parent, s)
    if e is None:
        d = sum(a != b for a, b in zip(parent, s)) + abs(len(parent) - len(s))
        return COMPLEX_RATE_PER_BASE ** max(d, 1)
    r = 1.0
    for x in e:
        floor = cls.get(edit_class(parent, x), DEFAULT_RATE)
        r *= max(rates.get((locus, parent, x), 0.0), floor)
    return r


def log10_tail(n, lam):
    """log10 P(X >= n), X ~ Poisson(lam), for n > lam (bound tight enough here)."""
    if lam <= 0:
        return -math.inf
    if n <= lam:
        return 0.0
    logp = n * math.log(lam) - lam - math.lgamma(n + 1) - math.log(1 - lam / (n + 1))
    return min(0.0, logp / math.log(10))


def nb_log10_tail(n, mean, phi):
    """log10 P(X >= n) for a negative binomial with this mean and variance mean + phi*mean^2."""
    if mean <= 0:
        return -math.inf
    if n <= mean:
        return 0.0
    if phi <= 0 or mean * phi < 1e-6:     # negative binomial is Poisson here
        return log10_tail(n, mean)
    r = 1.0 / phi
    p = r / (r + mean)
    logpmf = math.lgamma(n + r) - math.lgamma(r) - math.lgamma(n + 1) + r * math.log(p) + n * math.log1p(-p)
    total, term, k = 1.0, 1.0, n          # sum of pmf(k)/pmf(n) for k >= n
    while True:
        term *= (k + r) / (k + 1) * (1 - p)
        total += term
        k += 1
        if term < 1e-12 * total or k - n > 100000:
            break
    return min(0.0, (logpmf + math.log(total)) / math.log(10))


DEPTH_BINS = [0, 300, 1000, 5000, 10 ** 12]


def depth_bin(tot):
    return next(i for i in range(len(DEPTH_BINS) - 1) if DEPTH_BINS[i] <= tot < DEPTH_BINS[i + 1])


def sample_null(loci, quantile, min_reads):
    """Per depth bin, the given quantile of the shares of haplotypes one or two edits from the
    locus major (below 20% of the locus). Nearly all are errors, so this is the sample's own
    noise floor, which rises as input genomes fall."""
    by_bin = defaultdict(list)
    for locus, haps in loci.items():
        tot = sum(n for _, n in haps)
        if not haps:
            continue
        major = haps[0][0]
        for s, n in haps[1:]:
            if n < min_reads:
                break
            if n >= 0.2 * tot:
                continue
            e = edits(major, s)
            if e is not None and 1 <= len(e) <= 2:
                by_bin[depth_bin(tot)].append(n / tot)
    out = {}
    for b, xs in by_bin.items():
        xs.sort()
        out[b] = xs[min(len(xs) - 1, int(quantile * len(xs)))] if len(xs) >= 20 else 0.0
    return out


def call(data, rates, cls, log10p, min_share, min_reads, phi=0.25, null_q=None):
    out = []
    for sample, loci in data.items():
        floor = sample_null(loci, null_q, min_reads) if null_q else {}
        for locus, haps in sorted(loci.items()):
            tot = sum(n for _, n in haps)
            if not haps or haps[0][1] < min_reads:
                continue
            called = [haps[0]]
            share_floor = max(min_share, floor.get(depth_bin(tot), 0.0))
            for s, n in haps[1:]:
                if n < min_reads or n < share_floor * tot:
                    break
                # errors from every more abundant haplotype, called or not (errors of errors)
                lam = sum(np * rate(locus, p, s, rates, cls) for p, np in haps if np >= n and p != s)
                if nb_log10_tail(n, lam, phi) < -log10p:
                    called.append((s, n))
            out.append((sample, locus, called))
    return out


def write(calls, path):
    ids, nxt = {}, defaultdict(int)
    with open(path, "w") as fh:
        fh.write("sampleID\tlocus\tasv\treads\tallele\tnorm.reads.locus\tn.alleles\n")
        for sample, locus, called in calls:
            tot = sum(n for _, n in called)
            for s, n in called:
                if (locus, s) not in ids:
                    nxt[locus] += 1
                    ids[(locus, s)] = f"{locus}.{nxt[locus]}"
                fh.write(f"{sample}\t{locus}\t{s}\t{n}\t{ids[(locus, s)]}\t{n / tot}\t{len(called)}\n")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("evidence_dir")
    ap.add_argument("out")
    ap.add_argument("--log10p", type=float, default=6)
    ap.add_argument("--min-share", type=float, default=0.005)
    ap.add_argument("--min-reads", type=int, default=3)
    ap.add_argument("--phi", type=float, default=0.25)
    ap.add_argument("--null-quantile", type=float, default=None,
                    help="per-sample share floor: this quantile of 1-2 edit variant shares, by depth")
    a = ap.parse_args()
    data = load(a.evidence_dir)
    rates, cls = fit(data)
    calls = call(data, rates, cls, a.log10p, a.min_share, a.min_reads, a.phi, a.null_quantile)
    write(calls, a.out)
    n = sum(len(c) for *_, c in calls)
    print(f"{len(data)} samples, {len(rates)} fitted edits, {len(cls)} classes, {n} calls")


if __name__ == "__main__":
    main()

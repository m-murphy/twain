#!/usr/bin/env python3
"""Indel errors and stutter in pure-strain samples (the gap in molecule_vs_read.py).

Each read of a pair is compared with the strain allele, the forward read from the left and the
reverse read from the right. A read is "exact" (substitutions aside, it must match exactly), has
one indel and otherwise matches, or is skipped. Indels are left-normalized, so the two reads of a
pair describe the same event the same way. Inside the overlap, an indel in both reads is in the
molecule; in one read only, it is a sequencing error.

Each indel's context is its minimal repeat unit and copy number in the reference: homopolymer
(unit 1, >= 3 copies), short tandem repeat (unit 2-6, >= 2 copies) or none. A molecule indel of
one unit in a repeat is stutter.

Usage: indels.py
"""
import os
import sys
from collections import Counter, defaultdict
from statistics import median

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import molecule_vs_read as M
import store

MAX_K = 8        # longest indel considered
TAIL = 10        # bases that must match after the indel to accept it
MARGIN = 10      # a read covers a position only this far from its truncated end


def single_indel(read, ref):
    """-> ("exact",) | ("del", i, k) | ("ins", i, seq) | None, comparing from the left."""
    n = min(len(read), len(ref))
    i = next((j for j in range(n) if read[j] != ref[j]), None)
    if i is None:
        return ("exact",)
    for k in range(1, MAX_K + 1):
        rest = len(read) - i
        if rest >= TAIL and ref[i + k:i + k + rest] == read[i:] and i + k + rest <= len(ref):
            return ("del", i, k)
        if rest - k >= TAIL and read[i + k:] == ref[i:i + rest - k]:
            return ("ins", i, read[i:i + k])
    return None


def normalize(ev, ref):
    """Left-normalize; -> (kind, position, sequence)."""
    if ev[0] == "del":
        _, i, k = ev
        while i > 0 and ref[i - 1] == ref[i - 1 + k]:
            i -= 1
        return ("del", i, ref[i:i + k])
    _, i, x = ev
    while i > 0 and ref[i - 1] == x[-1]:
        x = x[-1:] + x[:-1]
        i -= 1
    return ("ins", i, x)


def from_right(read, ref):
    """single_indel on the reversed sequences, mapped back to ref coordinates."""
    ev = single_indel(read[::-1], ref[::-1])
    if ev is None or ev[0] == "exact":
        return ev
    if ev[0] == "del":
        _, i, k = ev
        return ("del", len(ref) - i - k, k)
    _, i, x = ev
    return ("ins", len(ref) - i, x[::-1])


def context(kind, i, seq, ref):
    """-> (class, unit, copies) of the minimal repeat unit at position i."""
    k = len(seq)
    unit = next(seq[:p] for p in range(1, k + 1) if k % p == 0 and seq[:p] * (k // p) == seq)
    copies, j = 0, i
    while ref[j:j + len(unit)] == unit:
        copies += 1
        j += len(unit)
    if len(unit) == 1 and copies >= 3:
        return "homopolymer", unit, copies
    if 2 <= len(unit) <= 6 and copies >= 2:
        return "tandem repeat", unit, copies
    return "none", unit, copies


def scan_sample(ddir, sample):
    cov = Counter()          # (amp, pos) -> read pairs with both reads usable and covering pos
    ev = Counter()           # (amp, kind, pos, seq, class) -> read pairs
    refs = {}
    for amp, a in store.amplicons(ddir, sample):
        if not amp.startswith("Pf3D7") or not a.pairs:
            continue
        fm = a.f_seqs[max(range(len(a.f_counts)), key=a.f_counts.__getitem__)]
        rcm = M.rc(a.r_seqs[max(range(len(a.r_counts)), key=a.r_counts.__getitem__)])
        o = M.overlap_offset(fm, rcm)
        if o is None:
            continue
        ref = fm + rcm[len(fm) - o:]
        refs[amp] = ref
        fcache, rcache = {}, {}
        for fi, ri, c in a.pairs:
            if fi not in fcache:
                e = single_indel(a.f_seqs[fi], ref)
                fcache[fi] = e if e is None or e[0] == "exact" else normalize(e, ref)
            if ri not in rcache:
                e = from_right(M.rc(a.r_seqs[ri]), ref)
                rcache[ri] = e if e is None or e[0] == "exact" else normalize(e, ref)
            fe, re_ = fcache[fi], rcache[ri]
            if fe is None or re_ is None:
                continue
            f_end = len(a.f_seqs[fi]) - MARGIN
            r_start = len(ref) - len(a.r_seqs[ri]) + MARGIN
            lo, hi = max(r_start, 0), min(f_end, len(ref))
            if lo >= hi:
                continue
            for j in range(lo, hi):
                cov[(amp, j)] += c
            events = {e for e in (fe, re_) if e[0] != "exact" and lo <= e[1] < hi}
            for e in events:
                cls = "molecule" if fe == re_ else ("read" if "exact" in (fe[0], re_[0]) else "conflict")
                ev[(amp, e[0], e[1], e[2], cls)] += c
    return cov, ev, refs


def main():
    per, refs = {}, {}
    for run, samples in M.PURE.items():
        ddir = M.derep_dir(run)
        for s in samples:
            cov, ev, r = scan_sample(ddir, s)
            per[(run, s)] = (cov, ev)
            refs.update({(run, k): v for k, v in r.items()})

    print("Indel errors in the read-pair overlap, per covered base (pure 3D7):")
    print(f"{'sample':16s} {'density':>12s} {'molecule':>9s} {'read':>9s}   molecule by context"
          f" (homopolymer / tandem repeat / none)   molecule events ≥0.5% / ≥1% / ≥2%")
    for (run, s), (cov, ev) in per.items():
        bases = sum(cov.values())
        tot, ctx = Counter(), Counter()
        shares = []
        for (amp, kind, i, seq, cls), n in ev.items():
            tot[cls] += n
            if cls == "molecule":
                ctx[context(kind, i, seq, refs[(run, amp)])[0]] += n
                if cov[(amp, i)] >= M.MIN_COV:
                    shares.append(n / cov[(amp, i)])
        if not bases:
            continue
        c = lambda t: sum(x >= t for x in shares)
        print(f"{s:16s} {M.density(s):>12s} {tot['molecule'] / bases:9.1e} {tot['read'] / bases:9.1e}"
              f"   {ctx['homopolymer'] / bases:9.1e} / {ctx['tandem repeat'] / bases:9.1e} / {ctx['none'] / bases:9.1e}"
              f"   {c(.005):4d} / {c(.01):3d} / {c(.02):3d}")

    # Stutter: molecule indels of one repeat unit, share per sample at each repeat.
    print("\nStutter (molecule indel of one repeat unit), share of reads at the repeat:")
    rows = defaultdict(dict)     # (run, amp, kind, pos, unit, copies) -> sample -> share
    for (run, s), (cov, ev) in per.items():
        for (amp, kind, i, seq, cls), n in ev.items():
            if cls != "molecule" or cov[(amp, i)] < M.MIN_COV:
                continue
            cl, unit, copies = context(kind, i, seq, refs[(run, amp)])
            if cl == "none" or seq != unit:
                continue
            rows[(run, amp, kind, i, unit, copies)][s] = n / cov[(amp, i)]
    by_len = defaultdict(list)
    for key, d in rows.items():
        run, amp, kind, i, unit, copies = key
        samples = M.PURE[run]
        med = median([d.get(s, 0.0) for s in samples])
        by_len[(len(unit), kind, min(copies, 12))].append(med)
    print(f"{'unit':>4s} {'type':>4s} {'copies':>6s} {'repeats':>8s} {'median share':>13s} {'max':>8s}")
    for (u, kind, copies), meds in sorted(by_len.items()):
        if len(meds) >= 2:
            print(f"{u:4d} {kind:>4s} {copies:6d} {len(meds):8d} {median(meds):13.4f} {max(meds):8.4f}")
    top = sorted(rows.items(), key=lambda kv: -median(kv[1].get(s, 0.0) for s in M.PURE[kv[0][0]]))[:15]
    print("\nHighest-share stutter (median across the run's pure samples):")
    for (run, amp, kind, i, unit, copies), d in top:
        med = median(d.get(s, 0.0) for s in M.PURE[run])
        print(f"  {run} {amp:30s} {kind} {unit.decode()}×{copies:<3d} at {i:3d}  median {med:.4f}  max {max(d.values()):.4f}")


if __name__ == "__main__":
    main()

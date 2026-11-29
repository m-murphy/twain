#!/usr/bin/env python3
"""Score the ISGlobal lab mixtures (3D7 + Dd2, 3D7 + HB3 at known ratios).

Usage: score_isglobal.py [label]   (default label: rewrite)

Reads runs/isglobal/fastq/{BOH22,HFS22}/<label>/results/allele_data.txt.

Truth for each strain comes from its pure samples, pooled over both runs: at each
P. falciparum locus, the allele holding >= 90% of the pure samples' reads (>= 50 reads).
  3D7: N3D7_100a/b, N3D7_1Ka/b (BOH22); N3D7100Ka/b/c, N3D710ka/b/c (HFS22)
  Dd2: NDd2_100, NDd2_100d, NDd2_1Kd (BOH22)
  HB3: none sequenced pure; the "100i" mixture samples are checked below and used only if
       they look like the pure second strain.
Mixture names give "<3D7 %>_<other %>", e.g. N3D7_PLUS_HB3_99_1, N3D7plusHB3_k1399_1.
"""
import csv
import re
import sys
from collections import defaultdict
from statistics import median

B = "/Users/mmurphy/data/mad4hatter_bench"
LABEL = sys.argv[1] if len(sys.argv) > 1 else "rewrite"
RUNS = ["BOH22", "HFS22"]
csv.field_size_limit(1 << 30)


def load():
    d = defaultdict(lambda: defaultdict(dict))   # sample -> locus -> asv -> reads
    cig = {}                                     # (locus, asv) -> pseudocigar_unmasked
    for run in RUNS:
        with open(f"{B}/runs/isglobal/fastq/{run}/{LABEL}/results/allele_data.txt") as fh:
            for r in csv.DictReader(fh, delimiter="\t"):
                if not r["target_name"].startswith("Pf3D7"):
                    continue
                # Joined (non-overlapping) ASVs: DADA2 joins the reads with one N, teaparty
                # with ten. Score them as the same allele.
                asv = re.sub("N+", "N", r["asv"])
                al = d[f"{run}:{r['sample_name']}"][r["target_name"]]
                al[asv] = al.get(asv, 0) + int(r["reads"])
                cig[(r["target_name"], asv)] = r["pseudocigar_unmasked"]
    return d, cig


def parse(sample):
    """-> (other strain, 3D7 percent, other percent) or None."""
    name = sample.split(":", 1)[1]
    m = re.match(r"N3D7?_?(?:PLUS|plus)_?(HB3|Dd2)_?(?:k13_?)?(\d+)(i?)(?:_(\d+))?(?:_Lowdil.*)?(?:_S\d+)?$", name)
    if not m:
        return None
    other, a, inv, b = m.groups()
    if b is None:                      # "100" or "100i"
        return (other, 0, 100) if inv else (other, 100, 0)
    return other, int(a), int(b)


def strain_truth(d, samples, min_reads=50, purity=0.9):
    pooled = defaultdict(lambda: defaultdict(int))
    for s in samples:
        for t, al in d[s].items():
            for a, n in al.items():
                pooled[t][a] += n
    truth = {}
    for t, al in pooled.items():
        tot = sum(al.values())
        a, n = max(al.items(), key=lambda x: x[1])
        if tot >= min_reads and n / tot >= purity:
            truth[t] = a
    return truth


PURE = {
    "3D7": r":N3D7_?(100[ab]|1K[ab])_|:N3D7(100K|10k)[abc]_",
    "Dd2": r":NDd2_",
    "HB3": r"HB3_?(k13)?100i_",
}
DD2_K13 = "BOH22:N3D7_PLUS_Dd2_k13_100i_Lowdil1_10_S118"


def truths(d):
    """-> {run: {strain: {locus: allele}}}, one truth per run.

    Per run, because the alleles at Ns-joined loci depend on the run's read length and
    trimming, and both 3D7 and HB3 change between BOH22 and HFS22 at those loci.
    Dd2 (BOH22 only) is the k13-edited line: the pure Dd2 alleles, replaced by S118's
    (the pure Dd2_k13 sample) wherever S118 has a different pure allele (the kelch13 locus).
    """
    out = {}
    for run in RUNS:
        samples = [s for s in d if s.startswith(run + ":")]
        out[run] = {}
        for strain, pat in PURE.items():
            pure = [s for s in samples if re.search(pat, s)]
            if pure:
                out[run][strain] = strain_truth(d, pure)
        if DD2_K13 in d and "Dd2" in out[run]:
            out[run]["Dd2"].update(strain_truth(d, [DD2_K13]))
    return out


def joined_loci(d):
    """Loci whose read pairs don't overlap: their ASVs are the two reads joined with Ns."""
    return {t for al in d.values() for t, asvs in al.items() for a in asvs if "N" in a}


def kind(cigar_a, cigar_b):
    """Variant kind separating two alleles, from their pseudocigars vs the reference."""
    ops = lambda c: set(re.findall(r"\d+[ACGTN]|\d+[ID]=?[ACGTN]*", c or ""))
    diff = ops(cigar_a) ^ ops(cigar_b)
    has_sub = any(re.fullmatch(r"\d+[ACGTN]", o) for o in diff)
    has_indel = any(re.search(r"[ID]", o) for o in diff)
    return "indel-only" if has_indel and not has_sub else ("snp" if has_sub and not has_indel else "both")


def main():
    d, cig = load()
    samples = sorted(d)
    pure3d7 = [s for s in samples if re.search(r":N3D7_?(100[ab]|1K[ab])_|:N3D7(100K|10k)[abc]_", s)]
    puredd2 = [s for s in samples if re.search(r":NDd2_", s)]
    t3d7 = strain_truth(d, pure3d7)
    tdd2 = strain_truth(d, puredd2)
    ref_like = sum(1 for t, a in t3d7.items() if cig.get((t, a), "") in ("", "."))
    print(f"3D7 truth: {len(t3d7)} loci from {len(pure3d7)} samples; matches reference at {ref_like}")
    print(f"Dd2 truth: {len(tdd2)} loci from {len(puredd2)} samples")

    mixes = [(s, parse(s)) for s in samples]
    mixes = [(s, p) for s, p in mixes if p]
    # Check the "100" / "100i" samples against the 3D7 truth.
    print("\n'100' and '100i' samples, share of loci whose top allele is the 3D7 allele:")
    hb3_pure = []
    for s, (other, a, b) in mixes:
        if a in (0, 100):
            top = {t: max(al.items(), key=lambda x: x[1])[0] for t, al in d[s].items()}
            shared = [t for t in top if t in t3d7]
            same = sum(top[t] == t3d7[t] for t in shared)
            print(f"  {s:55s} 3D7%={a:3d}  {same}/{len(shared)}")
            if other == "HB3" and a == 0:
                hb3_pure.append(s)
    thb3 = strain_truth(d, hb3_pure)
    print(f"HB3 truth: {len(thb3)} loci from {hb3_pure}")
    truth_other = {"Dd2": tdd2, "HB3": thb3}

    print("\nPer mixture (informative loci = 3D7 and other strain have different single alleles):")
    hdr = f"{'sample':55s} {'3D7':>3s}/{'oth':<3s} {'inf':>4s} {'min rec':>7s} {'snp':>5s} {'indel':>5s} {'minor share med':>15s} {'false':>5s} {'false>=1%':>9s}"
    print(hdr)
    rows = []
    for s, (other, a, b) in sorted(mixes, key=lambda x: (x[1][0], x[0].split(":")[0], -x[1][1])):
        if a in (0, 100):
            continue
        to = truth_other[other]
        inf = [t for t in t3d7 if t in to and t3d7[t] != to[t]]
        minor_is_other = b <= a
        rec = defaultdict(lambda: [0, 0])
        shares = []
        for t in inf:
            al = d[s].get(t, {})
            minor = to[t] if minor_is_other else t3d7[t]
            k = kind(cig.get((t, t3d7[t])), cig.get((t, to[t])))
            k = "indel" if k == "indel-only" else "snp"
            rec[k][1] += 1
            if minor in al:
                rec[k][0] += 1
            tot = sum(al.values())
            if tot and minor in al:
                shares.append(al[minor] / tot)
        known = defaultdict(set)
        for t in t3d7:
            known[t].add(t3d7[t])
        for t in to:
            known[t].add(to[t])
        false = [(t, a_, n / sum(al.values())) for t, al in d[s].items() if t in known for a_, n in al.items() if a_ not in known[t]]
        n_inf = sum(v[1] for v in rec.values())
        n_rec = sum(v[0] for v in rec.values())
        f = lambda k: f"{rec[k][0]}/{rec[k][1]}" if rec[k][1] else "-"
        exp = min(a, b) / 100
        print(f"{s:55s} {a:3d}/{b:<3d} {n_inf:4d} {n_rec / n_inf if n_inf else 0:7.2f} {f('snp'):>5s} {f('indel'):>5s} "
              f"{(median(shares) if shares else 0):8.3f} (exp {exp:.2f}) {len(false):5d} {sum(x[2] >= 0.01 for x in false):9d}")
        rows.append((other, s.split(':')[0], min(a, b), n_rec, n_inf, rec))

    print("\nSummary by minor fraction (both runs and both strains pooled):")
    agg = defaultdict(lambda: defaultdict(lambda: [0, 0]))
    for other, run, frac, n_rec, n_inf, rec in rows:
        for k, (r, n) in rec.items():
            agg[frac][k][0] += r
            agg[frac][k][1] += n
    for frac in sorted(agg):
        parts = "  ".join(f"{k}: {r}/{n} ({r / n:.0%})" for k, (r, n) in sorted(agg[frac].items()))
        print(f"  minor {frac:2d}%  {parts}")


if __name__ == "__main__":
    main()

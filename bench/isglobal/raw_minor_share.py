#!/usr/bin/env python3
"""For low-fraction mixtures, measure the minor strain's share in the raw reads at each
informative SNP locus (25-mers spanning the first differing base, both strands), and whether
DADA2 called the minor allele there. Separates 'not in the reads' from 'lost in calling'.

Usage: raw_minor_share.py sample_key ...   (e.g. BOH22:N3D7_PLUS_HB3_99_1_S90)
"""
import gzip, re, sys
from collections import defaultdict
from statistics import median
sys.path.insert(0, __import__("os").path.dirname(__import__("os").path.abspath(__file__)))
import score_isglobal as S
K = 25
FQ = "/Users/mmurphy/data/mad4hatter_bench/isglobal/fastq"
rc = lambda s: s[::-1].translate(str.maketrans("ACGT", "TGCA"))

S.LABEL = "rewrite"
d, cig = S.load()
samples = sorted(d)
t3 = S.strain_truth(d, [s for s in samples if re.search(r":N3D7_?(100[ab]|1K[ab])_|:N3D7(100K|10k)[abc]_", s)])
to_all = {"Dd2": S.strain_truth(d, [s for s in samples if ":NDd2_" in s]),
          "HB3": S.strain_truth(d, [s for s in samples if "100i" in s and "HB3" in s])}
for key in sys.argv[1:]:
    other, a, b = S.parse(key)
    to = to_all[other]
    probes = {}   # kmer -> (locus, which)
    for t in t3:
        x, y = t3[t], to.get(t)
        if not y or x == y or len(x) != len(y):
            continue
        i = next(j for j in range(len(x)) if x[j] != y[j])
        lo = max(0, min(i - K // 2, len(x) - K))
        kx, ky = x[lo:lo + K], y[lo:lo + K]
        for k, w in ((kx, "3D7"), (ky, other)):
            probes[k] = (t, w); probes[rc(k)] = (t, w)
    cnt = defaultdict(lambda: defaultdict(int))
    run, name = key.split(":")
    for r in ("R1", "R2"):
        with gzip.open(f"{FQ}/{run}/{name}_{r}_001.fastq.gz", "rt") as fh:
            for i, line in enumerate(fh):
                if i % 4 != 1:
                    continue
                seen = set()
                for j in range(len(line) - K):
                    p = probes.get(line[j:j + K])
                    if p and p not in seen:
                        seen.add(p); cnt[p[0]][p[1]] += 1
    minor = other if b <= a else "3D7"
    called, missed = [], []
    for t in cnt:
        tot = cnt[t]["3D7"] + cnt[t][other]
        if tot < 50:
            continue
        share = cnt[t][minor] / tot
        m_allele = to[t] if minor == other else t3[t]
        (called if m_allele in d[key].get(t, {}) else missed).append((share, cnt[t][minor]))
    f = lambda v: f"n={len(v):3d} raw share med {median(x[0] for x in v):.4f} reads med {median(x[1] for x in v):5.0f}" if v else "n=0"
    print(f"{key:48s} nominal {min(a, b)}%")
    print(f"   called: {f(called)}")
    print(f"   missed: {f(missed)}   missed with 0 raw reads: {sum(1 for x in missed if x[1] == 0)}")

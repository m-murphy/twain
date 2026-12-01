#!/usr/bin/env python3
"""Viral amplicon benchmark on Di Giallonardo et al. (2014) HIV-1 5-virus-mix (SRR961514).

Extracts 31 non-overlapping 170-230 bp paired-end amplicon windows across the HIV-1 genome
anchored by conserved unique 15-mers shared by all 5 reference strains (89.6, HXB2, JR-CSF,
NL4-3, YU-2) where all 5 strains have distinct ground-truth haplotypes (155 expected haplotypes).

Also creates 5 replicate 2,000-pair subsamples (plus the full-depth sample) to test both
single-sample and multi-sample calling across DADA2 1.28, VSEARCH UNOISE3, and twain.
"""
import csv
import gzip
import os
import random
import struct
import subprocess
import sys
import zlib
from collections import Counter, defaultdict, OrderedDict
from statistics import mean, median

RC = str.maketrans("ACGTNacgtn", "TGCANtgcan")


def rc(s: str) -> str:
    return s.translate(RC)[::-1]


def load_5vm(fa_path: str):
    seqs = {}
    name = None
    buf = []
    with open(fa_path) as fh:
        for l in fh:
            l = l.strip()
            if l.startswith(">"):
                if name:
                    seqs[name] = "".join(buf).upper()
                name = l[1:].split()[0]
                buf = []
            elif l:
                buf.append(l)
    if name:
        seqs[name] = "".join(buf).upper()
    return seqs


def find_windows(seqs, k=15):
    names = sorted(seqs)
    ref = seqs["HXB2"]
    common = set(ref[i : i + k] for i in range(len(ref) - k + 1))
    for nm in names:
        s = seqs[nm]
        c = Counter(s[i : i + k] for i in range(len(s) - k + 1))
        common &= {km for km, n in c.items() if n == 1}
    pos_list = sorted((ref.index(km), km) for km in common)
    windows = []
    last_end = -1
    for i, (p1, k1) in enumerate(pos_list):
        if p1 < last_end:
            continue
        for j in range(i + 1, len(pos_list)):
            p2, k2 = pos_list[j]
            span = p2 + k - p1
            if span < 170:
                continue
            if span > 230:
                break
            amps = {}
            ok = True
            for nm in names:
                s = seqs[nm]
                a, b = s.index(k1), s.index(k2)
                if b <= a or (b + k - a) > 250 or (b + k - a) < 150:
                    ok = False
                    break
                # Strip the 15-bp conserved flanking anchors (just like primer trimming!)
                amps[nm] = s[a + k : b]
            if ok and len(set(amps.values())) == 5:
                windows.append({
                    "locus": f"HIV_{p1}_{p2+k}",
                    "k1": k1,
                    "k2": k2,
                    "rk2": rc(k2),
                    "amps": amps,
                    "ref": amps["HXB2"],
                })
                last_end = p2 + k + 50
                break
    return windows


def extract_pairs(r1_gz, r2_gz, windows):
    """Extract trimmed paired reads (s1_trim, q1_trim, s2_trim, q2_trim) per locus."""
    # Index by k1 -> list of windows for fast scan
    by_loc = defaultdict(list)
    k = len(windows[0]["k1"])
    n_tot = 0
    with gzip.open(r1_gz, "rt") as f1, gzip.open(r2_gz, "rt") as f2:
        while True:
            h1 = f1.readline()
            if not h1:
                break
            s1 = f1.readline().strip()
            f1.readline()
            q1 = f1.readline().strip()
            f2.readline()
            s2 = f2.readline().strip()
            f2.readline()
            q2 = f2.readline().strip()
            n_tot += 1
            for w in windows:
                k1, rk2 = w["k1"], w["rk2"]
                p1 = s1.find(k1)
                if p1 != -1:
                    p2 = s2.find(rk2)
                    if p2 != -1:
                        ts1 = s1[p1 + k :]
                        tq1 = q1[p1 + k :]
                        ts2 = s2[p2 + k :]
                        tq2 = q2[p2 + k :]
                        if len(ts1) >= 80 and len(ts2) >= 80 and "N" not in ts1 and "N" not in ts2:
                            by_loc[w["locus"]].append((ts1, tq1, ts2, tq2))
                        continue
                p1b = s2.find(k1)
                if p1b != -1:
                    p2b = s1.find(rk2)
                    if p2b != -1:
                        ts1 = s2[p1b + k :]
                        tq1 = q2[p1b + k :]
                        ts2 = s1[p2b + k :]
                        tq2 = q1[p2b + k :]
                        if len(ts1) >= 80 and len(ts2) >= 80 and "N" not in ts1 and "N" not in ts2:
                            by_loc[w["locus"]].append((ts1, tq1, ts2, tq2))
    print(f"Extracted trimmed N-free pairs from {n_tot} raw pairs across {len(by_loc)} loci")
    return by_loc


def write_derep_sample(sample_name, locus_pairs, out_dir, windows):
    """Write <sample_name>.derep.tsv and <sample_name>.derep.bin matching src/store.rs."""
    tsv_path = os.path.join(out_dir, f"{sample_name}.derep.tsv")
    bin_path = os.path.join(out_dir, f"{sample_name}.derep.bin")
    offset = 0
    with open(tsv_path, "w", newline="") as tfh, open(bin_path, "wb") as bfh:
        tfh.write("sample_name\treads_in\treads_out\toffset\tsize\tn_f\tn_r\tn_pairs\tlen_f\tlen_r\tbases_f\tbases_r\n")
        for w in windows:
            loc = w["locus"]
            pairs = locus_pairs.get(loc, [])
            sn = f"{loc}_{sample_name}_trimmed"
            if not pairs:
                tfh.write(f"{sn}\t0\t0\t0\t0\t0\t0\t0\t0\t0\t0\t0\n")
                continue

            f_idx, f_seqs, f_cnt, f_qsums = {}, [], [], []
            r_idx, r_seqs, r_cnt, r_qsums = {}, [], [], []
            pair_counts = OrderedDict()

            for s1, q1, s2, q2 in pairs:
                # Truncate reads to <= insert length + 10 or keep exact? Keep exact (trimmed to max insert)
                # Wait: Nextera reads can read past the opposite anchor into flanking HIV genome!
                # Trim R1 if k2 appears in it, and R2 if rc(k1) appears in it!
                k2 = w["k2"]
                rk1 = rc(w["k1"])
                e1 = s1.find(k2)
                if e1 != -1:
                    s1, q1 = s1[:e1], q1[:e1]
                e2 = s2.find(rk1)
                if e2 != -1:
                    s2, q2 = s2[:e2], q2[:e2]
                if len(s1) < 50 or len(s2) < 50:
                    continue

                fi = f_idx.get(s1)
                if fi is None:
                    fi = len(f_seqs)
                    f_idx[s1] = fi
                    f_seqs.append(s1)
                    f_cnt.append(1)
                    f_qsums.append([ord(c) - 33 for c in q1])
                else:
                    f_cnt[fi] += 1
                    qs = f_qsums[fi]
                    for j, c in enumerate(q1):
                        qs[j] += ord(c) - 33

                ri = r_idx.get(s2)
                if ri is None:
                    ri = len(r_seqs)
                    r_idx[s2] = ri
                    r_seqs.append(s2)
                    r_cnt.append(1)
                    r_qsums.append([ord(c) - 33 for c in q2])
                else:
                    r_cnt[ri] += 1
                    qs = r_qsums[ri]
                    for j, c in enumerate(q2):
                        qs[j] += ord(c) - 33

                pair_counts[(fi, ri)] = pair_counts.get((fi, ri), 0) + 1

            n_out = sum(pair_counts.values())
            if n_out == 0:
                tfh.write(f"{sn}\t0\t0\t0\t0\t0\t0\t0\t0\t0\t0\t0\n")
                continue

            ord_f = sorted(range(len(f_seqs)), key=lambda i: (-f_cnt[i], i))
            ord_r = sorted(range(len(r_seqs)), key=lambda i: (-r_cnt[i], i))
            rank_f = {orig: rank + 1 for rank, orig in enumerate(ord_f)}
            rank_r = {orig: rank + 1 for rank, orig in enumerate(ord_r)}

            len_f = sum(len(f_seqs[i]) for i in ord_f)
            len_r = sum(len(r_seqs[i]) for i in ord_r)
            bases_f = sum(f_cnt[i] * len(f_seqs[i]) for i in ord_f)
            bases_r = sum(r_cnt[i] * len(r_seqs[i]) for i in ord_r)
            n_f, n_r, n_p = len(ord_f), len(ord_r), len(pair_counts)

            buf = bytearray()
            buf.extend(struct.pack("<5I", n_f, n_r, n_p, len_f, len_r))
            for i in ord_f: buf.extend(struct.pack("<I", f_cnt[i]))
            for i in ord_f: buf.extend(struct.pack("<I", len(f_seqs[i])))
            for i in ord_r: buf.extend(struct.pack("<I", r_cnt[i]))
            for i in ord_r: buf.extend(struct.pack("<I", len(r_seqs[i])))
            for i in ord_f: buf.extend(struct.pack(f"<{len(f_qsums[i])}I", *f_qsums[i]))
            for i in ord_r: buf.extend(struct.pack(f"<{len(r_qsums[i])}I", *r_qsums[i]))
            for fi, _ in pair_counts: buf.extend(struct.pack("<I", rank_f[fi]))
            for _, ri in pair_counts: buf.extend(struct.pack("<I", rank_r[ri]))
            for pc in pair_counts.values(): buf.extend(struct.pack("<I", pc))
            for i in ord_f: buf.extend(f_seqs[i].encode("ascii"))
            for i in ord_r: buf.extend(r_seqs[i].encode("ascii"))

            comp = zlib.compress(bytes(buf), level=6)
            bfh.write(comp)
            tfh.write(f"{sn}\t{len(pairs)}\t{n_out}\t{offset}\t{len(comp)}\t{n_f}\t{n_r}\t{n_p}\t{len_f}\t{len_r}\t{bases_f}\t{bases_r}\n")
            offset += len(comp)


def score_clusters(label, path, windows, flag_filter=None, calls_tsv=None):
    """Score cluster file (or calls.tsv) against the 5 known HIV strain haplotypes per locus."""
    truth_by_loc = {w["locus"]: w["amps"] for w in windows}
    flagged = set()
    if flag_filter and calls_tsv and os.path.exists(calls_tsv):
        with open(calls_tsv) as fh:
            for r in csv.DictReader(fh, delimiter="\t"):
                fs = {f.split("(")[0] for f in r.get("flags", "").split(";") if f and f != "-" and f != "none"}
                if fs & flag_filter:
                    flagged.add((r["sample"], r["locus"], r["asv"].upper()))

    calls = defaultdict(lambda: defaultdict(dict))
    with open(path) as fh:
        for r in csv.DictReader(fh, delimiter="\t"):
            s = r.get("sampleID") or r.get("sample")
            loc = r["locus"]
            asv = r["asv"].upper()
            n = int(r["reads"])
            if (s, loc, asv) in flagged:
                continue
            calls[s][loc][asv] = calls[s][loc].get(asv, 0) + n

    print(f"\n=== {label} ===")
    for s in sorted(calls):
        tp = fp = fn = 0
        fp_ge1 = 0
        fp_reads = 0
        tot_reads = 0
        loci_eval = 0
        for loc, amps in truth_by_loc.items():
            al = calls[s].get(loc, {})
            if not al:
                continue
            loci_eval += 1
            tot = sum(al.values())
            tot_reads += tot
            expected = set(amps.values())
            for e in expected:
                if e in al:
                    tp += 1
                else:
                    fn += 1
            for a, n in al.items():
                if a not in expected:
                    fp += 1
                    fp_reads += n
                    if n / tot >= 0.01:
                        fp_ge1 += 1
        rec = tp / max(1, tp + fn)
        prec = tp / max(1, tp + fp)
        print(f"  {s:14s}: loci={loci_eval:2d} | TP={tp:3d}/{tp+fn:3d} ({rec:5.1%}) | FP={fp:3d} (FP>=1%={fp_ge1:3d}) | prec={prec:5.1%} | FP_reads={100*fp_reads/max(1,tot_reads):.2f}%")


def main():
    work = os.path.expanduser("~/data/hiv_bench/runs")
    derep_dir = os.path.join(work, "derep")
    os.makedirs(derep_dir, exist_ok=True)
    ref_fa = os.path.expanduser("~/data/hiv_bench/ref/5VM.fasta")
    r1_gz = os.path.expanduser("~/data/hiv_bench/fastq/SRR961514_1.fastq.gz")
    r2_gz = os.path.expanduser("~/data/hiv_bench/fastq/SRR961514_2.fastq.gz")

    seqs = load_5vm(ref_fa)
    windows = find_windows(seqs)
    print(f"Defined {len(windows)} HIV-1 5-virus-mix amplicon windows (155 expected haplotypes/sample)")

    # Write amplicon_info.tsv and reference.fasta
    amp_info = os.path.join(work, "amplicon_info.tsv")
    panel_ref = os.path.join(work, "reference.fasta")
    with open(amp_info, "w", newline="") as af, open(panel_ref, "w") as rf:
        af.write("target_name\tfwd_primer\trev_primer\tamp_len\n")
        for w in windows:
            af.write(f"{w['locus']}\t{w['k1']}\t{w['rk2']}\t{len(w['ref'])}\n")
            rf.write(f">{w['locus']}\n{w['ref']}\n")

    if not os.path.exists(os.path.join(derep_dir, "full.derep.bin")):
        by_loc = extract_pairs(r1_gz, r2_gz, windows)
        write_derep_sample("full", by_loc, derep_dir, windows)
        # Also create 5 independent subsamples of 1,000 pairs/locus (matching SeekDeep downsampling tests!)
        rng = random.Random(42)
        for rep in range(1, 6):
            sub = {loc: (rng.sample(ps, min(len(ps), 1000)) if ps else []) for loc, ps in by_loc.items()}
            write_derep_sample(f"sub1k_r{rep}", sub, derep_dir, windows)

    # 1. Run twain --model
    twain_bin = "/Users/mmurphy/.cache/cargo-target/release/twain"
    tw_out = os.path.join(work, "twain")
    os.makedirs(tw_out, exist_ok=True)
    subprocess.run(
        [
            twain_bin, "call",
            "--derep-dir", derep_dir,
            "--amplicon-info", amp_info,
            "--reference", panel_ref,
            "--model", "-t", "6",
            "-o", os.path.join(tw_out, "dada2.clusters.txt"),
        ],
        check=True,
    )

    # 2. Run VSEARCH UNOISE3
    vs_out = os.path.join(work, "vsearch_unoise")
    os.makedirs(vs_out, exist_ok=True)
    subprocess.run(
        [
            sys.executable,
            "/Users/mmurphy/workspace/twain/bench/baselines/run_vsearch_unoise.py",
            "--derep-dir", derep_dir,
            "--out-dir", vs_out,
            "--vsearch", "/opt/homebrew/bin/vsearch",
            "--minsize", "4", "--alpha", "2.0", "--threads", "6",
        ],
        check=True,
    )

    # 3. Run DADA2 1.28 via R/dada_overlaps.R (same R script used for malaria runs!)
    dada_out = os.path.join(work, "dada2_pool_false")
    dada_pseudo_out = os.path.join(work, "dada2_pool_pseudo")
    os.makedirs(dada_out, exist_ok=True)
    os.makedirs(dada_pseudo_out, exist_ok=True)
    r_env = os.environ.copy()
    r_env["R_LIBS_USER"] = os.path.expanduser("~/data/mad4hatter_bench/native/Rlib")
    r_bin = os.path.expanduser("~/data/mad4hatter_bench/native/bin/Rscript")
    dada_r = "/Users/mmurphy/workspace/twain/R/dada_overlaps.R"
    for pool, omega, outd in [("false", "1e-40", dada_out), ("pseudo", "1e-40", dada_pseudo_out)]:
        subprocess.run(
            [
                r_bin, dada_r,
                "--derep-dir", derep_dir,
                "--ampliconFILE", amp_info,
                "--pool", pool,
                "--omega-a", omega,
                "--cores", "6",
            ],
            env=r_env,
            cwd=outd,
            check=False,
        )

    score_clusters("DADA2 pool=false (1e-40)", os.path.join(dada_out, "dada2.clusters.txt"), windows) if os.path.exists(os.path.join(dada_out, "dada2.clusters.txt")) else None
    score_clusters("DADA2 pool=pseudo (1e-40)", os.path.join(dada_pseudo_out, "dada2.clusters.txt"), windows) if os.path.exists(os.path.join(dada_pseudo_out, "dada2.clusters.txt")) else None
    score_clusters("VSEARCH UNOISE3", os.path.join(vs_out, "dada2.clusters.txt"), windows)
    score_clusters("twain --model (all)", os.path.join(tw_out, "dada2.clusters.txt"), windows)
    score_clusters(
        "twain --model (unflagged)",
        os.path.join(tw_out, "dada2.clusters.txt"),
        windows,
        flag_filter={"chimera", "stutter", "damage", "single_read_site", "low_confidence"},
        calls_tsv=os.path.join(tw_out, "calls.tsv"),
    )


if __name__ == "__main__":
    main()

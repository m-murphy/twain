#!/usr/bin/env python3
"""Convert a filtered paired-end FASTQ pair into a single-locus twain derep store.

Writes:
  <out_dir>/<sample>.derep.tsv
  <out_dir>/<sample>.derep.bin
  <out_dir>/amplicon_info.tsv (single target `16S_V4`, if not already present)

Format matches src/store.rs exactly.
"""
import argparse
import gzip
import os
import struct
import zlib
from collections import OrderedDict


def open_fastq(path):
    if path.endswith(".gz"):
        return gzip.open(path, "rb")
    return open(path, "rb")


def iter_fastq(fh):
    while True:
        hdr = fh.readline()
        if not hdr:
            return
        seq = fh.readline().rstrip(b"\r\n")
        fh.readline()
        qual = fh.readline().rstrip(b"\r\n")
        yield seq, qual


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("-1", "--r1", required=True, help="Filtered forward FASTQ(.gz)")
    ap.add_argument("-2", "--r2", required=True, help="Filtered reverse FASTQ(.gz)")
    ap.add_argument("-s", "--sample", required=True, help="Sample name")
    ap.add_argument("-l", "--locus", default="16S_V4", help="Target locus name")
    ap.add_argument("-o", "--out-dir", required=True, help="Output derep directory")
    ap.add_argument("--reads-in", type=int, default=0, help="Raw input pair count (for metadata)")
    args = ap.parse_args()

    os.makedirs(args.out_dir, exist_ok=True)

    # Dereplicate F, R, and (F, R) pairs with integer Phred quality sums
    f_idx = {}
    f_seqs = []
    f_counts = []
    f_qsums = []

    r_idx = {}
    r_seqs = []
    r_counts = []
    r_qsums = []

    pair_counts = OrderedDict()
    n_out = 0

    with open_fastq(args.r1) as fh1, open_fastq(args.r2) as fh2:
        for (s1, q1), (s2, q2) in zip(iter_fastq(fh1), iter_fastq(fh2)):
            n_out += 1
            fi = f_idx.get(s1)
            if fi is None:
                fi = len(f_seqs)
                f_idx[s1] = fi
                f_seqs.append(s1)
                f_counts.append(1)
                f_qsums.append([b - 33 for b in q1])
            else:
                f_counts[fi] += 1
                qs = f_qsums[fi]
                for i, b in enumerate(q1):
                    qs[i] += b - 33

            ri = r_idx.get(s2)
            if ri is None:
                ri = len(r_seqs)
                r_idx[s2] = ri
                r_seqs.append(s2)
                r_counts.append(1)
                r_qsums.append([b - 33 for b in q2])
            else:
                r_counts[ri] += 1
                qs = r_qsums[ri]
                for i, b in enumerate(q2):
                    qs[i] += b - 33

            key = (fi, ri)
            pair_counts[key] = pair_counts.get(key, 0) + 1

    # Order uniques by descending count (tie-break: original order), matching derepFastq
    ord_f = sorted(range(len(f_seqs)), key=lambda i: (-f_counts[i], i))
    ord_r = sorted(range(len(r_seqs)), key=lambda i: (-r_counts[i], i))
    rank_f = [0] * len(f_seqs)
    for new_i, old_i in enumerate(ord_f):
        rank_f[old_i] = new_i + 1  # 1-based in binary store
    rank_r = [0] * len(r_seqs)
    for new_i, old_i in enumerate(ord_r):
        rank_r[old_i] = new_i + 1

    n_f = len(ord_f)
    n_r = len(ord_r)
    n_pairs = len(pair_counts)
    len_f = sum(len(f_seqs[i]) for i in ord_f)
    len_r = sum(len(r_seqs[i]) for i in ord_r)
    bases_f = sum(f_counts[i] * len(f_seqs[i]) for i in ord_f)
    bases_r = sum(r_counts[i] * len(r_seqs[i]) for i in ord_r)

    # Pack little-endian u32 sections + raw sequence bytes
    buf = bytearray()
    buf += struct.pack("<5I", n_f, n_r, n_pairs, len_f, len_r)
    buf += struct.pack(f"<{n_f}I", *(f_counts[i] for i in ord_f))
    buf += struct.pack(f"<{n_f}I", *(len(f_seqs[i]) for i in ord_f))
    buf += struct.pack(f"<{n_r}I", *(r_counts[i] for i in ord_r))
    buf += struct.pack(f"<{n_r}I", *(len(r_seqs[i]) for i in ord_r))

    fq_flat = [q for i in ord_f for q in f_qsums[i]]
    rq_flat = [q for i in ord_r for q in r_qsums[i]]
    buf += struct.pack(f"<{len_f}I", *fq_flat)
    buf += struct.pack(f"<{len_r}I", *rq_flat)

    pf = [rank_f[fi] for (fi, _) in pair_counts.keys()]
    pr = [rank_r[ri] for (_, ri) in pair_counts.keys()]
    pc = list(pair_counts.values())
    buf += struct.pack(f"<{n_pairs}I", *pf)
    buf += struct.pack(f"<{n_pairs}I", *pr)
    buf += struct.pack(f"<{n_pairs}I", *pc)

    for i in ord_f:
        buf += f_seqs[i]
    for i in ord_r:
        buf += r_seqs[i]

    compressed = zlib.compress(bytes(buf), level=1)

    bin_path = os.path.join(args.out_dir, f"{args.sample}.derep.bin")
    tsv_path = os.path.join(args.out_dir, f"{args.sample}.derep.tsv")
    with open(bin_path, "wb") as f:
        f.write(compressed)

    reads_in = args.reads_in if args.reads_in > 0 else n_out
    sample_name = f"{args.locus}_{args.sample}_trimmed"
    with open(tsv_path, "w") as f:
        f.write(
            "sample_name\treads_in\treads_out\toffset\tsize\tn_f\tn_r\tn_pairs\tlen_f\tlen_r\tbases_f\tbases_r\n"
        )
        f.write(
            f"{sample_name}\t{reads_in}\t{n_out}\t0\t{len(compressed)}\t"
            f"{n_f}\t{n_r}\t{n_pairs}\t{len_f}\t{len_r}\t{bases_f}\t{bases_r}\n"
        )

    amp_path = os.path.join(args.out_dir, "amplicon_info.tsv")
    if not os.path.exists(amp_path):
        with open(amp_path, "w") as f:
            f.write("target_name\tfwd_primer\trev_primer\tpool\n")
            f.write(f"{args.locus}\tN\tN\t16S\n")

    print(
        f"[{args.sample}] {n_out} pairs -> {n_f} unique F, {n_r} unique R, "
        f"{n_pairs} unique pairs ({len(compressed)/1e6:.2f} MB)"
    )


if __name__ == "__main__":
    main()

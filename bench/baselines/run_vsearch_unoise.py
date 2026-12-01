#!/usr/bin/env python3
"""Run VSEARCH UNOISE3 baseline on existing twain/mad4hatter derep stores.

Reads exact per-sample `.derep.tsv` + `.derep.bin` (src/store.rs format), reconstructs
paired-end FASTQ records per (sample, locus) with mean Phred qualities, merges overlapping
pairs via `vsearch --fastq_mergepairs`, denoises via `vsearch --fastx_uniques` +
`--cluster_unoise` + `--uchime3_denovo`, and writes a v1.0-compatible `dada2.clusters.txt`
ready for `twain annotate` and the exact ISGlobal / ENV / NICD scorers.

Usage:
  run_vsearch_unoise.py --derep-dir <dir> --out-dir <dir> [--threads 6] [--minsize 4] [--alpha 2.0]
"""
import argparse
import concurrent.futures
import csv
import os
import shutil
import struct
import subprocess
import tempfile
import time
import zlib
from collections import defaultdict


def parse_derep_sample(tsv_path: str, bin_path: str):
    """Yield (sample_id, locus, f_seqs, f_quals, r_seqs, r_quals, pairs) from one derep pair."""
    sample_id = os.path.basename(tsv_path)
    if sample_id.endswith(".derep.tsv"):
        sample_id = sample_id[: -len(".derep.tsv")]

    with open(tsv_path) as tfh, open(bin_path, "rb") as bfh:
        rdr = csv.DictReader(tfh, delimiter="\t")
        for row in rdr:
            size = int(row["size"])
            if size == 0:
                continue
            offset = int(row["offset"])
            sn = row["sample_name"]
            # sample_name format: <locus>_<sample>_trimmed
            suffix = f"_{sample_id}_trimmed"
            if sn.endswith(suffix):
                locus = sn[: -len(suffix)]
            else:
                locus = sn.rsplit("_", 2)[0]

            bfh.seek(offset)
            raw = zlib.decompress(bfh.read(size))
            pos = 0
            n_f, n_r, n_pairs, len_f, len_r = struct.unpack_from("<5I", raw, pos)
            pos += 20

            f_counts = struct.unpack_from(f"<{n_f}I", raw, pos); pos += 4 * n_f
            f_lengths = struct.unpack_from(f"<{n_f}I", raw, pos); pos += 4 * n_f
            r_counts = struct.unpack_from(f"<{n_r}I", raw, pos); pos += 4 * n_r
            r_lengths = struct.unpack_from(f"<{n_r}I", raw, pos); pos += 4 * n_r

            f_qsums = struct.unpack_from(f"<{len_f}I", raw, pos); pos += 4 * len_f
            r_qsums = struct.unpack_from(f"<{len_r}I", raw, pos); pos += 4 * len_r

            pair_f = struct.unpack_from(f"<{n_pairs}I", raw, pos); pos += 4 * n_pairs
            pair_r = struct.unpack_from(f"<{n_pairs}I", raw, pos); pos += 4 * n_pairs
            pair_c = struct.unpack_from(f"<{n_pairs}I", raw, pos); pos += 4 * n_pairs

            f_seq_bytes = raw[pos : pos + len_f]; pos += len_f
            r_seq_bytes = raw[pos : pos + len_r]; pos += len_r

            f_seqs, f_quals = [], []
            off = 0
            for c, L in zip(f_counts, f_lengths):
                f_seqs.append(f_seq_bytes[off : off + L].decode("ascii"))
                denom = max(1, c)
                qstr = "".join(chr(min(74, max(35, 33 + round(q / denom)))) for q in f_qsums[off : off + L])
                f_quals.append(qstr)
                off += L

            r_seqs, r_quals = [], []
            off = 0
            for c, L in zip(r_counts, r_lengths):
                r_seqs.append(r_seq_bytes[off : off + L].decode("ascii"))
                denom = max(1, c)
                qstr = "".join(chr(min(74, max(35, 33 + round(q / denom)))) for q in r_qsums[off : off + L])
                r_quals.append(qstr)
                off += L

            pairs = [(pf - 1, pr - 1, pc) for pf, pr, pc in zip(pair_f, pair_r, pair_c)]
            yield sample_id, locus, f_seqs, f_quals, r_seqs, r_quals, pairs


def process_sample(args):
    tsv_path, bin_path, vsearch_bin, minsize, alpha, maxdiffs = args
    sample_id = os.path.basename(tsv_path)[: -len(".derep.tsv")]
    tmp_dir = tempfile.mkdtemp(prefix=f"vsearch_{sample_id}_")
    rows = []
    stats = {"loci_in": 0, "pairs_in": 0, "pairs_merged": 0, "loci_called": 0, "calls": 0}
    try:
        for sid, locus, f_seqs, f_quals, r_seqs, r_quals, pairs in parse_derep_sample(tsv_path, bin_path):
            stats["loci_in"] += 1
            total_pairs = sum(pc for _, _, pc in pairs)
            stats["pairs_in"] += total_pairs
            if total_pairs < minsize:
                continue

            # Write one FASTQ entry per unique pair with ;size=N; -> merge unique pairs, then expand/sum!
            # Wait: vsearch --fastq_mergepairs preserves header up to whitespace, so we embed pair index and carry its count!
            fq1 = os.path.join(tmp_dir, "r1.fq")
            fq2 = os.path.join(tmp_dir, "r2.fq")
            merged_fq = os.path.join(tmp_dir, "merged.fq")
            uniq_fa = os.path.join(tmp_dir, "uniq.fa")
            zotu_fa = os.path.join(tmp_dir, "zotu.fa")
            nochim_fa = os.path.join(tmp_dir, "nochim.fa")

            with open(fq1, "w") as f1, open(fq2, "w") as f2:
                for idx, (fi, ri, pc) in enumerate(pairs):
                    hdr = f"@p{idx};size={pc};"
                    f1.write(f"{hdr}\n{f_seqs[fi]}\n+\n{f_quals[fi]}\n")
                    f2.write(f"{hdr}\n{r_seqs[ri]}\n+\n{r_quals[ri]}\n")

            # Merge overlapping unique pairs (allow up to maxdiffs so sequencing errors can be resolved by quality)
            subprocess.run(
                [
                    vsearch_bin,
                    "--fastq_mergepairs", fq1,
                    "--reverse", fq2,
                    "--fastqout", merged_fq,
                    "--fastq_minovlen", "12",
                    "--fastq_maxdiffs", str(maxdiffs),
                    "--fastq_allowmergestagger",
                    "--threads", "1",
                    "--quiet",
                ],
                check=False,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )

            if not os.path.exists(merged_fq) or os.path.getsize(merged_fq) == 0:
                continue

            # Aggregate merged unique sequences by summing original pair sizes
            seq_counts = defaultdict(int)
            with open(merged_fq) as mf:
                while True:
                    hdr = mf.readline()
                    if not hdr:
                        break
                    seq = mf.readline().strip()
                    mf.readline()
                    mf.readline()
                    # parse ;size=N;
                    sz = int(hdr.split(";size=")[1].split(";")[0])
                    seq_counts[seq.upper()] += sz

            if not seq_counts:
                continue
            stats["pairs_merged"] += sum(seq_counts.values())

            # Write size-annotated FASTA sorted by descending abundance (required by --cluster_unoise)
            sorted_seqs = sorted(seq_counts.items(), key=lambda kv: (-kv[1], kv[0]))
            with open(uniq_fa, "w") as uf:
                for i, (seq, cnt) in enumerate(sorted_seqs):
                    uf.write(f">u{i};size={cnt};\n{seq}\n")

            # Run UNOISE3 denoising
            subprocess.run(
                [
                    vsearch_bin,
                    "--cluster_unoise", uniq_fa,
                    "--minsize", str(minsize),
                    "--unoise_alpha", str(alpha),
                    "--centroids", zotu_fa,
                    "--sizein",
                    "--sizeout",
                    "--threads", "1",
                    "--quiet",
                ],
                check=False,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )

            if not os.path.exists(zotu_fa) or os.path.getsize(zotu_fa) == 0:
                continue

            # Run UCHIME3 de novo chimera removal (standard UNOISE3 companion)
            subprocess.run(
                [
                    vsearch_bin,
                    "--uchime3_denovo", zotu_fa,
                    "--nonchimeras", nochim_fa,
                    "--sizein",
                    "--sizeout",
                    "--threads", "1",
                    "--quiet",
                ],
                check=False,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )

            final_fa = nochim_fa if (os.path.exists(nochim_fa) and os.path.getsize(nochim_fa) > 0) else zotu_fa
            locus_calls = []
            with open(final_fa) as ff:
                cur_sz = 0
                cur_seq = []
                for line in ff:
                    line = line.strip()
                    if line.startswith(">"):
                        if cur_seq:
                            locus_calls.append(("".join(cur_seq), cur_sz))
                        cur_sz = int(line.split(";size=")[1].split(";")[0])
                        cur_seq = []
                    else:
                        cur_seq.append(line)
                if cur_seq:
                    locus_calls.append(("".join(cur_seq), cur_sz))

            if locus_calls:
                stats["loci_called"] += 1
                stats["calls"] += len(locus_calls)
                locus_calls.sort(key=lambda x: (-x[1], x[0]))
                tot_reads = sum(c for _, c in locus_calls)
                n_al = len(locus_calls)
                for idx_a, (seq, cnt) in enumerate(locus_calls, start=1):
                    rows.append((sid, locus, seq.upper(), cnt, f"{locus}.{idx_a}", f"{cnt / tot_reads:.6g}", n_al))
    finally:
        shutil.rmtree(tmp_dir, ignore_errors=True)
    return sample_id, rows, stats


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--derep-dir", required=True)
    ap.add_argument("--out-dir", required=True)
    ap.add_argument("--vsearch", default="vsearch")
    ap.add_argument("--threads", type=int, default=6)
    ap.add_argument("--minsize", type=int, default=4, help="UNOISE3 minsize (default 4; vsearch default is 8)")
    ap.add_argument("--alpha", type=float, default=2.0, help="UNOISE3 alpha (default 2.0)")
    ap.add_argument("--maxdiffs", type=int, default=10, help="fastq_mergepairs maxdiffs")
    args = ap.parse_args()

    t0 = time.time()
    os.makedirs(args.out_dir, exist_ok=True)
    tsvs = sorted(
        os.path.join(args.derep_dir, fn)
        for fn in os.listdir(args.derep_dir)
        if fn.endswith(".derep.tsv")
    )
    jobs = []
    for tsv in tsvs:
        b = tsv[: -len(".tsv")] + ".bin"
        if os.path.exists(b):
            jobs.append((tsv, b, args.vsearch, args.minsize, args.alpha, args.maxdiffs))

    print(f"[vsearch_unoise] {len(jobs)} samples from {args.derep_dir} (minsize={args.minsize}, alpha={args.alpha}, threads={args.threads})", flush=True)
    all_rows = []
    tot = defaultdict(int)
    with concurrent.futures.ProcessPoolExecutor(max_workers=args.threads) as ex:
        for sid, rows, st in ex.map(process_sample, jobs):
            all_rows.extend(rows)
            for k, v in st.items():
                tot[k] += v

    # Write v1.0-compatible dada2.clusters.txt: sampleID, locus, asv, reads, allele, norm.reads.locus, n.alleles
    out_clusters = os.path.join(args.out_dir, "dada2.clusters.txt")
    all_rows.sort(key=lambda r: (r[0], r[1], -r[3], r[2]))
    with open(out_clusters, "w", newline="") as fh:
        w = csv.writer(fh, delimiter="\t", lineterminator="\n")
        w.writerow(["sampleID", "locus", "asv", "reads", "allele", "norm.reads.locus", "n.alleles"])
        w.writerows(all_rows)

    dt = time.time() - t0
    print(
        f"[vsearch_unoise] done in {dt:.1f}s | loci_in={tot['loci_in']} called={tot['loci_called']} "
        f"pairs_in={tot['pairs_in']} merged={tot['pairs_merged']} ({100*tot['pairs_merged']/max(1,tot['pairs_in']):.1f}%) "
        f"calls={tot['calls']} -> {out_clusters}",
        flush=True,
    )


if __name__ == "__main__":
    main()

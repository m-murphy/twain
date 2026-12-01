#!/usr/bin/env python3
"""Run SeekDeep (`qluster` + `processClusters`) baseline on existing twain/mad4hatter derep stores.

Reads per-sample `.derep.tsv` + `.derep.bin` (src/store.rs format), reconstructs paired-end
FASTQ records per (sample, locus), merges overlapping pairs via `vsearch --fastq_mergepairs`
(matching SeekDeep's standard Illumina stitched-read workflow), clusters each (sample, locus)
via `SeekDeep qluster --illumina`, and emits a v1.0-compatible `dada2.clusters.txt` ready for
`twain annotate` and the exact ISGlobal / ENV / NICD scorers.

Supports either a native `SeekDeep` binary or Docker (`--docker-image nickjhathaway/seekdeep`).
"""
import argparse
import concurrent.futures
import csv
import os
import shutil
import subprocess
import sys
import tempfile
import time
from collections import defaultdict

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from run_vsearch_unoise import parse_derep_sample  # noqa: E402


def parse_seekdeep_fasta(fa_path):
    """Parse SeekDeep qluster output FASTA (headers contain _t<count> or ;size=<count>;)."""
    calls = []
    if not os.path.exists(fa_path) or os.path.getsize(fa_path) == 0:
        return calls
    with open(fa_path) as fh:
        cur_cnt = 0
        cur_seq = []
        for line in fh:
            line = line.strip()
            if line.startswith(">"):
                if cur_seq and cur_cnt > 0:
                    calls.append(("".join(cur_seq).upper(), cur_cnt))
                cur_seq = []
                # SeekDeep qluster header example: >name.0_t1234 or >name_t1234.00
                cur_cnt = 0
                if "_t" in line:
                    tail = line.rsplit("_t", 1)[1].split()[0]
                    try:
                        cur_cnt = int(round(float(tail)))
                    except ValueError:
                        cur_cnt = 0
                elif ";size=" in line:
                    cur_cnt = int(line.split(";size=")[1].split(";")[0])
            elif line:
                cur_seq.append(line)
        if cur_seq and cur_cnt > 0:
            calls.append(("".join(cur_seq).upper(), cur_cnt))
    return calls


def run_seekdeep_cmd(seekdeep_bin, docker_image, work_dir, subargs):
    if docker_image:
        cmd = [
            "docker", "run", "--rm",
            "-v", f"{work_dir}:/work",
            "-w", "/work",
            docker_image,
            "SeekDeep",
        ] + subargs
    else:
        cmd = [seekdeep_bin] + subargs
    return subprocess.run(cmd, cwd=work_dir, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


def process_sample(args):
    tsv_path, bin_path, vsearch_bin, seekdeep_bin, docker_image, min_frac, maxdiffs = args
    sample_id = os.path.basename(tsv_path)[: -len(".derep.tsv")]
    tmp_dir = tempfile.mkdtemp(prefix=f"seekdeep_{sample_id}_")
    rows = []
    stats = {"loci_in": 0, "loci_called": 0, "calls": 0}
    try:
        for sid, locus, f_seqs, f_quals, r_seqs, r_quals, pairs in parse_derep_sample(tsv_path, bin_path):
            stats["loci_in"] += 1
            total_pairs = sum(pc for _, _, pc in pairs)
            if total_pairs < 2:
                continue

            fq1 = os.path.join(tmp_dir, "r1.fq")
            fq2 = os.path.join(tmp_dir, "r2.fq")
            merged_fq = os.path.join(tmp_dir, "merged.fq")
            expanded_fq = os.path.join(tmp_dir, "expanded.fq")
            out_prefix = "qluster_out"

            with open(fq1, "w") as f1, open(fq2, "w") as f2:
                for idx, (fi, ri, pc) in enumerate(pairs):
                    hdr = f"@p{idx};size={pc};"
                    f1.write(f"{hdr}\n{f_seqs[fi]}\n+\n{f_quals[fi]}\n")
                    f2.write(f"{hdr}\n{r_seqs[ri]}\n+\n{r_quals[ri]}\n")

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
                check=False, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            )
            if not os.path.exists(merged_fq) or os.path.getsize(merged_fq) == 0:
                continue

            # Expand merged unique pairs into individual FASTQ reads for SeekDeep qluster
            n_reads = 0
            with open(merged_fq) as mf, open(expanded_fq, "w") as ef:
                while True:
                    hdr = mf.readline()
                    if not hdr:
                        break
                    seq = mf.readline().strip().upper()
                    mf.readline()
                    qual = mf.readline().strip()
                    sz = int(hdr.split(";size=")[1].split(";")[0])
                    for k in range(sz):
                        n_reads += 1
                        ef.write(f"@r{n_reads}\n{seq}\n+\n{qual}\n")
            if n_reads < 2:
                continue

            # Clean previous qluster output
            out_dir_path = os.path.join(tmp_dir, out_prefix)
            if os.path.exists(out_dir_path):
                shutil.rmtree(out_dir_path, ignore_errors=True)

            run_seekdeep_cmd(
                seekdeep_bin,
                docker_image,
                tmp_dir,
                [
                    "qluster",
                    "--fastq", "expanded.fq",
                    "--illumina",
                    "--dontFilterToMostCommonIlluminaSampleNumber",
                    "--overWriteDir",
                    "--dout", out_prefix,
                ],
            )
            # Load marked chimeras from chiParentsInfo.txt (processClusters removes chimeras by default)
            chimeras = set()
            chi_path = os.path.join(out_dir_path, "chiParentsInfo.txt")
            if os.path.exists(chi_path):
                with open(chi_path) as cfh:
                    cfh.readline()
                    for line in cfh:
                        parts = line.strip().split("\t")
                        if parts and parts[0]:
                            chimeras.add(parts[0])

            # SeekDeep v3.0.1 writes <dout>/output.fastq
            cand_paths = [
                os.path.join(out_dir_path, "output.fastq"),
                os.path.join(out_dir_path, "output.fasta"),
            ]
            locus_calls = []
            for cp in cand_paths:
                if os.path.exists(cp) and os.path.getsize(cp) > 0:
                    if cp.endswith(".fastq"):
                        with open(cp) as fh:
                            while True:
                                h = fh.readline()
                                if not h:
                                    break
                                s = fh.readline().strip().upper()
                                fh.readline(); fh.readline()
                                cid = h[1:].strip().split()[0]
                                if cid.startswith("CHI_") or "_CHI" in cid or cid in chimeras:
                                    continue
                                cnt = 0
                                if "_t" in cid:
                                    try:
                                        cnt = int(round(float(cid.rsplit("_t", 1)[1])))
                                    except ValueError:
                                        cnt = 0
                                if cnt > 0:
                                    locus_calls.append((s, cnt))
                    else:
                        locus_calls = parse_seekdeep_fasta(cp)
                    break

            if locus_calls:
                tot = sum(c for _, c in locus_calls)
                locus_calls = [(s, c) for s, c in locus_calls if c / tot >= min_frac and c >= 2]
            if locus_calls:
                stats["loci_called"] += 1
                stats["calls"] += len(locus_calls)
                locus_calls.sort(key=lambda x: (-x[1], x[0]))
                tot = sum(c for _, c in locus_calls)
                n_al = len(locus_calls)
                for i, (s, c) in enumerate(locus_calls, start=1):
                    rows.append((sid, locus, s, c, f"{locus}.{i}", f"{c / tot:.6g}", n_al))
    finally:
        shutil.rmtree(tmp_dir, ignore_errors=True)
    return sample_id, rows, stats


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--derep-dir", required=True)
    ap.add_argument("--out-dir", required=True)
    ap.add_argument("--vsearch", default="vsearch")
    ap.add_argument("--seekdeep", default="SeekDeep")
    ap.add_argument("--docker-image", default="", help="e.g. nickjhathaway/seekdeep")
    ap.add_argument("--min-frac", type=float, default=0.005, help="SeekDeep default 0.5% abundance cutoff")
    ap.add_argument("--maxdiffs", type=int, default=10)
    ap.add_argument("--threads", type=int, default=4)
    args = ap.parse_args()

    t0 = time.time()
    os.makedirs(args.out_dir, exist_ok=True)
    tsvs = sorted(os.path.join(args.derep_dir, fn) for fn in os.listdir(args.derep_dir) if fn.endswith(".derep.tsv"))
    jobs = [(t, t[:-4] + ".bin", args.vsearch, args.seekdeep, args.docker_image, args.min_frac, args.maxdiffs)
            for t in tsvs if os.path.exists(t[:-4] + ".bin")]

    all_rows = []
    tot = defaultdict(int)
    with concurrent.futures.ProcessPoolExecutor(max_workers=args.threads) as ex:
        for sid, rows, st in ex.map(process_sample, jobs):
            all_rows.extend(rows)
            for k, v in st.items():
                tot[k] += v

    out_clusters = os.path.join(args.out_dir, "dada2.clusters.txt")
    all_rows.sort(key=lambda r: (r[0], r[1], -r[3], r[2]))
    with open(out_clusters, "w", newline="") as fh:
        w = csv.writer(fh, delimiter="\t", lineterminator="\n")
        w.writerow(["sampleID", "locus", "asv", "reads", "allele", "norm.reads.locus", "n.alleles"])
        w.writerows(all_rows)
    print(f"[seekdeep] done in {time.time() - t0:.1f}s | loci={tot['loci_called']}/{tot['loci_in']} calls={tot['calls']} -> {out_clusters}")


if __name__ == "__main__":
    main()

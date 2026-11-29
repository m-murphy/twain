#!/usr/bin/env bash
# Compare m4h demux with the stock cutadapt script at a given -e, on every sample of a dataset.
# Runs the stock bin/cutadapt_process.sh (native cutadapt 4.4) as the reference.
#
# Usage: verify_errors.sh <dataset_dir> <amplicon_info.tsv> <errors> <out_dir> [m4h] [jobs]
set -euo pipefail
data=$1; ai=$2; e=$3; out=$4
m4h=${5:-~/Workspace/mad4hatter-rewrite/tools/m4h/target/release/m4h}
jobs=${6:-6}
bench=~/data/mad4hatter_bench
stock=~/Workspace/mad4hatter
export PATH=$bench/native/bin:/opt/homebrew/opt/coreutils/libexec/gnubin:/opt/homebrew/opt/gnu-sed/libexec/gnubin:/opt/homebrew/opt/gawk/libexec/gnubin:/opt/homebrew/opt/grep/libexec/gnubin:/opt/homebrew/opt/gzip/bin:/opt/homebrew/bin:$PATH

rm -rf "$out"; mkdir -p "$out/primers"
(cd "$out/primers" && bash "$stock/bin/create_primer_files.sh" -a "$ai" -f fwd_primers.fasta -r rev_primers.fasta)

one() {
  r1=$1; r2=${r1/_R1.fastq.gz/_R2.fastq.gz}; s=$(basename "$r1" _R1.fastq.gz)
  mkdir -p "$out/ref/$s" "$out/new/$s"
  (cd "$out/ref/$s" && bash "$stock/bin/cutadapt_process.sh" -1 "$r1" -2 "$r2" \
     -r "$out/primers/rev_primers.fasta" -f "$out/primers/fwd_primers.fasta" \
     -m 100 -g true -q 20 -e "$e" -c 1 -o demultiplexed_fastqs > log.txt 2>&1)
  (cd "$out/new/$s" && "$m4h" demux -1 "$r1" -2 "$r2" -a "$ai" -m 100 -q 20 --nextseq -e "$e" \
     -o demultiplexed_fastqs > log.txt 2>&1)
  result=ok
  for f in "$out/ref/$s"/demultiplexed_fastqs/*.fastq.gz; do
    g=$out/new/$s/demultiplexed_fastqs/$(basename "$f")
    if [[ ! -f $g ]] || ! cmp -s <(gzip -dc "$f") <(gzip -dc "$g"); then result="DIFF $(basename "$f")"; break; fi
  done
  for k in SAMPLEsummary AMPLICONsummary; do
    [[ $result == ok ]] && ! cmp -s "$out/ref/$s/$s.$k.txt" "$out/new/$s/$s.$k.txt" && result="DIFF $k"
  done
  echo "$s $result"
}
export -f one; export out stock m4h e ai
ls "$data"/*_R1.fastq.gz | xargs -P "$jobs" -I{} bash -c 'one "$@"' _ {} | sort

#!/usr/bin/env bash
# Run `teaparty call` + annotate on runs the pipeline has already demultiplexed.
#
# Usage: [LEVEL1=<dir>] run_caller.sh <dataset> <label> [teaparty call options] -- <run> [<run> ...]
#   LEVEL1: also write each run's level-1 Parquet tables under <dir>.
#   EVIDENCE=1: also write per-sample evidence TSVs (large: ~1 GB per MiSeq run).
#   e.g. run_caller.sh envmix/fastq tp-m0 -- ENV_MixtureCTRL SEQ_051520_SA
#
# Reads the demux store of the pipeline's DADA2 task under runs/<dataset>/<run>/rewrite/work and
# writes runs/<dataset>/<run>/<label>/results/ (the layout the scorers read), plus evidence/.
# annotate runs with --no-collapse: v1.0's collapse of N-joined reads can produce a sequence
# that isn't one of the inputs and stop (spec Q3). Non-overlapping loci are redone in M5.
set -euo pipefail
dataset=$1; label=$2; shift 2
opts=()
while [[ $# -gt 0 && $1 != -- ]]; do opts+=("$1"); shift; done
[[ ${1:-} == -- ]] && shift
B=~/data/mad4hatter_bench; T=$(cd "$(dirname "$0")/.." && pwd)
for run in "$@"; do
  W=$B/runs/$dataset/$run/rewrite/work
  dada=$(dirname "$(grep -l dada_overlaps $W/*/*/.command.sh)")
  ann=$(dirname "$(grep -l 'm4h annotate' $W/*/*/.command.sh)")
  out=$B/runs/$dataset/$run/$label/results
  rm -rf "$out"; mkdir -p "$out"; cd "$out"
  start=$(date +%s)
  l1=(); [[ -n ${LEVEL1:-} ]] && l1=(--level1-dir "$LEVEL1" --run-name "$run")
  ev=(); [[ -n ${EVIDENCE:-} ]] && ev=(--evidence-dir evidence)   # ~1 GB per MiSeq run
  nice -n 15 $T/target/release/teaparty call --derep-dir "$dada/derep" --amplicon-info "$dada/amplicon_info.tsv" \
    --reference "$ann/reference.fasta" ${ev[@]+"${ev[@]}"} --threads ${THREADS:-6} ${l1[@]+"${l1[@]}"} \
    ${opts[@]+"${opts[@]}"} > call.log 2>&1
  nice -n 15 $T/target/release/teaparty annotate --clusters dada2.clusters.txt \
    --reference "$ann/reference.fasta" --amplicon-info "$ann/amplicon_info.tsv" \
    --trf-mask "$ann/trf/reference.fasta.2.7.7.80.10.25.3.mask" \
    --homopolymer-threshold 5 --alignment-threshold 60 --no-collapse > annotate.log 2>&1
  echo "$run $label: $(( $(date +%s) - start )) s"
done

#!/usr/bin/env bash
# Annotate an existing runs/<dataset>/<run>/<label>/results/dada2.clusters.txt (caller prototypes).
# Usage: annotate_label.sh <dataset> <label> -- <run> [<run> ...]
set -euo pipefail
dataset=$1; label=$2; shift 2; [[ ${1:-} == -- ]] && shift
B=~/data/mad4hatter_bench; T=$(cd "$(dirname "$0")/.." && pwd); IN=$T/bench/chpc/inputs_D1R1R2
for run in "$@"; do
  cd $B/runs/$dataset/$run/$label/results
  nice -n 15 $T/target/release/teaparty annotate --clusters dada2.clusters.txt --reference $IN/reference.fasta \
    --amplicon-info $IN/amplicon_info.tsv --trf-mask $IN/reference.fasta.2.7.7.80.10.25.3.mask \
    --homopolymer-threshold 5 --alignment-threshold 60 --no-collapse > annotate.log 2>&1
done

#!/usr/bin/env bash
# Rerun DADA2 + annotate with other settings on runs the pipeline has already demultiplexed.
#
# Usage: run_settings.sh <dataset> <label> <pool> <omega_a> [catalog] -- <run> [<run> ...]
#   e.g. run_settings.sh envmix/fastq pool-false false 1e-120 -- ENV_MixtureCTRL SEQ_051520_SA
#
# Reads the pipeline's DADA2 and annotate task directories under
# runs/<dataset>/<run>/rewrite/work and writes runs/<dataset>/<run>/<label>/results/
# (the layout the scorers read). Arguments otherwise match the pipeline's DADA2_ANALYSIS and
# ANNOTATE tasks.
set -euo pipefail
dataset=$1; label=$2; pool=$3; omega=$4; shift 4
catalog=""
[[ ${1:-} == catalog ]] && { catalog=catalog; shift; }
[[ ${1:-} == -- ]] && shift
B=~/data/mad4hatter_bench; T=$(cd "$(dirname "$0")/.." && pwd)
export PATH=$B/native/bin:$PATH R_LIBS_USER=$B/native/Rlib R_ENVIRON_USER=/dev/null
extra=""
[[ $catalog == catalog ]] && extra="--priors-f $B/pairs/catalog/denoised_F.txt --priors-r $B/pairs/catalog/denoised_R.txt"
for run in "$@"; do
  W=$B/runs/$dataset/$run/rewrite/work
  dada=$(dirname "$(grep -l dada_overlaps $W/*/*/.command.sh)")
  ann=$(dirname "$(grep -l 'm4h annotate' $W/*/*/.command.sh)")
  out=$B/runs/$dataset/$run/$label/results
  rm -rf "$out"; mkdir -p "$out"; cd "$out"
  ln -s "$dada/derep" derep
  start=$(date +%s)
  nice -n 15 Rscript $T/R/dada_overlaps.R --derep-dir derep --ampliconFILE "$dada/amplicon_info.tsv" \
    --pool "$pool" --band-size 16 --omega-a "$omega" --maxEE 3 --max-mismatch 0 --cores 6 \
    --concat-non-overlaps --seed 1 $extra > dada.log 2>&1
  nice -n 15 $T/target/release/teaparty annotate --clusters dada2.clusters.txt \
    --reference "$ann/reference.fasta" --amplicon-info "$ann/amplicon_info.tsv" \
    --trf-mask "$ann/trf/reference.fasta.2.7.7.80.10.25.3.mask" \
    --homopolymer-threshold 5 --alignment-threshold 60 > annotate.log 2>&1
  echo "$run $label: $(( $(date +%s) - start )) s"
done

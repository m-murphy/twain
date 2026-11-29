#!/usr/bin/env bash
# Rerun DADA2 + m4h annotate on the ISGlobal runs' demultiplexed stores with other settings.
# Usage: run_settings.sh <label> <omega_a> [catalog]
#   Output: runs/isglobal/fastq/<run>/<label>/results/allele_data.txt (same layout the scorer reads)
# Arguments otherwise match the pipeline's DADA2_ANALYSIS and ANNOTATE tasks.
set -euo pipefail
label=$1; omega=$2; catalog=${3:-}
B=~/data/mad4hatter_bench; R=~/Workspace/mad4hatter-rewrite
export PATH=$B/native/bin:$PATH R_LIBS_USER=$B/native/Rlib R_ENVIRON_USER=/dev/null
extra=""
[[ $catalog == catalog ]] && extra="--priors-f $B/pairs/catalog/denoised_F.txt --priors-r $B/pairs/catalog/denoised_R.txt"
for run in BOH22 HFS22; do
  W=$B/runs/isglobal/fastq/$run/rewrite/work
  dada=$(dirname "$(grep -l dada_overlaps $W/*/*/.command.sh)")
  ann=$(dirname "$(grep -l 'm4h annotate' $W/*/*/.command.sh)")
  out=$B/runs/isglobal/fastq/$run/$label/results
  rm -rf "$out"; mkdir -p "$out"; cd "$out"
  ln -s "$dada/derep" derep
  start=$(date +%s)
  nice -n 15 Rscript $R/bin/dada_overlaps.R --derep-dir derep --ampliconFILE "$dada/amplicon_info.tsv" \
    --pool pseudo --band-size 16 --omega-a "$omega" --maxEE 3 --max-mismatch 0 --cores 6 \
    --concat-non-overlaps --seed 1 $extra > dada.log 2>&1
  nice -n 15 $R/tools/m4h/target/release/m4h annotate --clusters dada2.clusters.txt \
    --reference "$ann/reference.fasta" --amplicon-info "$ann/amplicon_info.tsv" \
    --trf-mask "$ann/trf/reference.fasta.2.7.7.80.10.25.3.mask" \
    --homopolymer-threshold 5 --alignment-threshold 60 > annotate.log 2>&1
  echo "$run $label: $(( $(date +%s) - start )) s"
done

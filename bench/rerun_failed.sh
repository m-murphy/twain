#!/usr/bin/env bash
# Rerun isolated per-mixture runs that have no allele_data.txt, and rebuild their setting's
# combined allele_data.txt. Usage: rerun_failed.sh <runs_dir>... (e.g. pairs/p3/runs/isolated-nopriors-1e-40)
set -uo pipefail
B=~/data/mad4hatter_bench
for R in "$@"; do
  setting=$(basename $R); store=$(cd $(dirname $(dirname $R)) && pwd)/store
  omega=1e-120; [[ $setting == *1e-40* ]] && omega=1e-40
  extra=""; [[ $setting == *catalog* ]] && extra="--priors-f $B/pairs/catalog/denoised_F.txt --priors-r $B/pairs/catalog/denoised_R.txt"
  failed=$(for d in $R/each/*/; do [ -f $d/allele_data.txt ] || basename $d; done)
  [ -z "$failed" ] && continue
  echo "$R: rerunning $(echo $failed | wc -w)"
  printf '%s\n' $failed | CORES=2 EXTRA_DADA="$extra" xargs -P 3 -I{} $B/run_mix_config.sh $R/each/{} false $omega $store {}
  head -1 $(ls $R/each/*/allele_data.txt | head -1) > $R/allele_data.txt
  for d in $R/each/*/; do [ -f $d/allele_data.txt ] && tail -n +2 $d/allele_data.txt >> $R/allele_data.txt || echo "  still failing: $d"; done
done

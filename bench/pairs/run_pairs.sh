#!/usr/bin/env bash
# Mixture experiments over several strain pairs with one shared catalog.
set -uo pipefail
B=~/data/mad4hatter_bench; D=$B/pairs; S=$B/AE_RND3; C=$D/catalog
FRACS="0.005 0.01 0.02 0.05 0.1 0.2"

# 1. catalog from AE_RND3 excluding every pair sample and the controls
excl=$(cut -f2,3 $D/pairs.tsv | tr '\t' '\n' | sed 's/^Zanz_MH_0[79]_AE_2024-08-1[69]_//' | paste -sd'|' -)
mapfile -t cat_samples < <(ls $B/catalog/AE_RND3-excl/store/*.derep.tsv | xargs -n1 basename | sed 's/.derep.tsv//' | grep -vE "$excl|1Kpos|egative|eagtive")
echo "catalog: ${#cat_samples[@]} samples"
EXTRA_DADA="--save-denoised $C/denoised" $B/run_mix_config.sh $C/run pseudo 1e-120 $B/catalog/AE_RND3-excl/store "${cat_samples[@]}"
CAT="--priors-f $C/denoised_F.txt --priors-r $C/denoised_R.txt"
echo "catalog: $(wc -l < $C/denoised_F.txt) F, $(wc -l < $C/denoised_R.txt) R sequences"

isolated() { # <outdir> <pool> <omega> <store> <extra> <samples...>
  local out=$1 pool=$2 omega=$3 store=$4 extra=$5; shift 5
  printf '%s\n' "$@" | CORES=2 EXTRA_DADA="$extra" xargs -P 5 -I{} $B/run_mix_config.sh $out/each/{} $pool $omega $store {}
  head -1 $(ls $out/each/*/allele_data.txt | head -1) > $out/allele_data.txt
  for x in "$@"; do [ -f $out/each/$x/allele_data.txt ] && tail -n +2 $out/each/$x/allele_data.txt >> $out/allele_data.txt || echo "  $(basename $out)/$x: no output"; done
}

while IFS=$'\t' read -r pair major minor depths; do
  P=$D/$pair; mkdir -p $P/demux $P/store
  : > $P/plan.tsv; seed=1
  for d in ${depths//,/ }; do for f in $FRACS; do for r in 1 2 3; do
    printf "MIX-%s-f%s-d%s-rep%s\t%s\t%s\t%s\n" $pair $f $d $r $d $f $seed >> $P/plan.tsv; seed=$((seed+1))
  done; done; done
  $B/tools/mix/target/release/mix $S/${major}_R1.fastq.gz $S/${major}_R2.fastq.gz $S/${minor}_R1.fastq.gz $S/${minor}_R2.fastq.gz $P/plan.tsv $P/fastq 2> $P/mix.log || { echo "$pair: mix failed"; tail -2 $P/mix.log; continue; }
  ls $P/fastq/*_R1.fastq.gz | xargs -P 10 -I{} $B/demux_one.sh {} $P/store $P/demux
  mapfile -t mixes < <(ls $P/store/*.derep.tsv | xargs -n1 basename | sed 's/.derep.tsv//')
  $B/run_mix_config.sh $P/runs/shared-pseudo-1e-120 pseudo 1e-120 $P/store "${mixes[@]}"
  isolated $P/runs/isolated-nopriors false 1e-120 $P/store "" "${mixes[@]}"
  isolated $P/runs/isolated-catalog false 1e-120 $P/store "$CAT" "${mixes[@]}"
  echo "$pair done ($(date +%H:%M))"
done < $D/pairs.tsv
echo PAIRS_DONE

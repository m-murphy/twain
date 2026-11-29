#!/usr/bin/env bash
B=~/data/mad4hatter_bench; P=$B/mixtures/pc-1130; C=$B/catalog/AE_RND3-excl
CAT="--priors-f $C/denoised_F.txt --priors-r $C/denoised_R.txt"
mapfile -t mixes < <(ls $P/store/*.derep.tsv | xargs -n1 basename | sed 's/.derep.tsv//')

# 1. default config again: must be byte-identical to the earlier run
$B/run_mix_config.sh $P/runs/shared-pseudo-1e-120-again pseudo 1e-120 $P/store "${mixes[@]}"
cmp -s $P/runs/shared-pseudo-1e-120/allele_data.txt $P/runs/shared-pseudo-1e-120-again/allele_data.txt \
  && echo "identity check: default output unchanged" || echo "identity check: DIFFERENT"

isolated() { # <label> <pool> <omega> <store> <extra dada args> <samples...>
  local label=$1 pool=$2 omega=$3 store=$4 extra=$5; shift 5
  local out=$(dirname $store)/runs/$label
  printf '%s\n' "$@" | CORES=2 EXTRA_DADA="$extra" xargs -P 5 -I{} $B/run_mix_config.sh $out/each/{} $pool $omega $store {}
  head -1 $out/each/$1/allele_data.txt > $out/allele_data.txt
  for x in "$@"; do tail -n +2 $out/each/$x/allele_data.txt >> $out/allele_data.txt; done
  echo "$label done"
}
# 2. mixtures isolated with the catalog
isolated isolated-false-1e-120-catalog false 1e-120 $P/store "$CAT" "${mixes[@]}"
isolated isolated-false-1e-40-catalog false 1e-40 $P/store "$CAT" "${mixes[@]}"

# 3. controls from AE_RND3, each run alone, without and with the catalog
mapfile -t controls < <(ls $C/store/*.derep.tsv | xargs -n1 basename | sed 's/.derep.tsv//' | grep -E "8068183650_1Kpos|egative|eagtive")
for cfg in "isolated-false-1e-120 false 1e-120" "isolated-pseudo-1e-120 pseudo 1e-120" "isolated-false-1e-40 false 1e-40"; do
  set -- $cfg
  isolated controls-$1 $2 $3 $C/store "" "${controls[@]}"
  isolated controls-$1-catalog $2 $3 $C/store "$CAT" "${controls[@]}"
done
echo CATALOG_MATRIX_DONE

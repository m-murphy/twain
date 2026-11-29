#!/usr/bin/env bash
B=~/data/mad4hatter_bench; C=$B/catalog/AE_RND3-excl
mapfile -t cat_samples < <(ls $C/store/*.derep.tsv | xargs -n1 basename | sed 's/.derep.tsv//' | grep -vE "8068183650_1Kpos|1130854350_1A|egative|eagtive")
EXTRA_DADA="--save-denoised $C/denoised --save-errors $C/errors" $B/run_mix_config.sh $C/run pseudo 1e-120 $C/store "${cat_samples[@]}"
ls -la $C/errors_F.rds $C/errors_R.rds
mapfile -t controls < <(ls $C/store/*.derep.tsv | xargs -n1 basename | sed 's/.derep.tsv//' | grep -E "8068183650_1Kpos|egative|eagtive")
CAT="--priors-f $C/denoised_F.txt --priors-r $C/denoised_R.txt"
ERR="--errors $C/errors"
run() { # <label> <pool> <omega> <extra>
  local out=$C/runs2/$1
  printf '%s\n' "${controls[@]}" | CORES=2 EXTRA_DADA="$4" xargs -P 5 -I{} $B/run_mix_config.sh $out/each/{} $2 $3 $C/store {}
  head -1 $(ls $out/each/*/allele_data.txt | head -1) > $out/allele_data.txt
  local failed=0
  for x in "${controls[@]}"; do
    if [ -f $out/each/$x/allele_data.txt ]; then tail -n +2 $out/each/$x/allele_data.txt >> $out/allele_data.txt
    elif grep -q "no ASV aligned" $out/each/$x/annotate.log 2>/dev/null; then :   # nothing called: zero alleles
    else failed=$((failed+1)); echo "  $1: $x failed: $(tail -2 $out/each/$x/dada.log $out/each/$x/annotate.log 2>/dev/null | tr '\n' ' ' | cut -c1-200)"; fi
  done
  echo "$1 done ($failed failed)"
}
run controls-false-1e-120 false 1e-120 "$ERR"
run controls-false-1e-120-catalog false 1e-120 "$ERR $CAT"
run controls-false-1e-40 false 1e-40 "$ERR"
run controls-false-1e-40-catalog false 1e-40 "$ERR $CAT"
echo CONTROLS_DONE

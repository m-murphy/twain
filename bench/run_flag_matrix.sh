#!/usr/bin/env bash
c=~/data/mad4hatter_bench/compare_flags.sh
$c defaults
$c gtrim --gtrim true
$c pool-false --dada2_pool false
$c pool-true --dada2_pool true
$c no-concat --just_concatenate false
$c tuned --maxEE 2 --maxMismatch 1 --band_size 20 --omega_a 1e-40 --cutadapt_minlen 50 --quality_score 30
$c qc-only --workflow_name qc
$c allowed-errors-1 --allowed_errors 1
echo MATRIX_DONE

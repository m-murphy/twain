#!/usr/bin/env bash
c=~/data/mad4hatter_bench/compare_flags.sh
any=~/Workspace/mad4hatter/tests/example_data/D1.1_reference.fasta
$c pp-defaults
$c pp-no-masking --mask_tandem_repeats false --mask_homopolymers false
$c pp-trf-only --mask_homopolymers false
$c pp-homopolymer-only --mask_tandem_repeats false
$c pp-masked-fasta --masked_fasta $any
$c pp-no-concat --just_concatenate false
$c pp-threshold-150 --alignment_threshold 150
$c pp-mask-params --homopolymer_threshold 3 --trf_min_score 30 --trf_max_period 5
echo MATRIX_DONE

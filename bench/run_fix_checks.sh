#!/usr/bin/env bash
B=~/data/mad4hatter_bench; R=$B/runs/pipeline_test_dataset; ref=$R/native-seeded/results
cd $B
same() { local d=$1; local n=0; local diff=""; for f in $(cd $ref && find . -type f ! -path './run/*' | sort); do cmp -s $ref/$f $d/$f || diff="$diff $f"; n=$((n+1)); done; [ -z "$diff" ] && echo "identical ($n files)" || echo "DIFFERENT:$diff"; }
rm -rf $R/fix-seedarg; REPO=~/Workspace/mad4hatter-rewrite EXTRA_ARGS="--dada2_sample_order $B/runs/dada-step/reference_sample_order.txt --dada2_seed 20261020" ./run_baseline.sh pipeline_test_dataset fix-seedarg native
echo "1. seed via --dada2_seed + reference order vs seeded reference: exit $(cut -d' ' -f1 $R/fix-seedarg/run.status), $(same $R/fix-seedarg/results)"
./compare_flags.sh pool-true --dada2_pool true > /dev/null 2>&1
echo "2. pool=true on example: rewrite exit $(cat runs/flags/pool-true/rewrite/exit), stock exit $(cat runs/flags/pool-true/stock/exit)"
for i in 1 2; do rm -rf $R/fix-default$i; REPO=~/Workspace/mad4hatter-rewrite ./run_baseline.sh pipeline_test_dataset fix-default$i native; done
echo "3a. default runs: exit $(cut -d' ' -f1 $R/fix-default1/run.status) $(cut -d' ' -f1 $R/fix-default2/run.status); run1 vs run2:"
for f in $(cd $R/fix-default1/results && find . -type f ! -path './run/*' | sort); do cmp -s $R/fix-default1/results/$f $R/fix-default2/results/$f || echo "   differs: $f"; done; echo "   (end)"
echo "3b. default vs seeded reference:"; python3 -I compare_clusters.py $ref/raw_dada2_output/dada2.clusters.txt $R/fix-default1/results/raw_dada2_output/dada2.clusters.txt
echo "3c. stock unseeded vs seeded reference (existing noise):"; python3 -I compare_clusters.py $ref/raw_dada2_output/dada2.clusters.txt $R/native-unseeded2/results/raw_dada2_output/dada2.clusters.txt
echo CHECKS_DONE

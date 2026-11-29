#!/usr/bin/env bash
# demux_one.sh <r1> <store_dir> <work_dir>: m4h demux one sample into a derep store (AE_RND3 settings)
set -euo pipefail
r1=$1; r2=${r1%_R1.fastq.gz}_R2.fastq.gz
cd "$3" && ~/Workspace/mad4hatter-rewrite/tools/m4h/target/release/m4h demux -1 "$r1" -2 "$r2" -a /Users/mmurphy/data/mad4hatter_bench/runs/AE_RND3/rewrite/work/03/f9f746e95033a65fdc9c5ece16519f/amplicon_info.tsv --nextseq --no-fastq --derep-dir "$2"

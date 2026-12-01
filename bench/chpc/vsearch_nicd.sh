#!/usr/bin/env bash
#SBATCH --job-name=vsearch-nicd
#SBATCH --output=logs/%x-%j.out
#SBATCH --partition=community_short
#SBATCH --qos=cmnt_short
#SBATCH --cpus-per-task=16
#SBATCH --mem=16G
#SBATCH --time=00:30:00
set -euo pipefail

S=/mnt/scratch/user/mamurphy
RUN=NICD_230131_VH00728
OUT=$S/bench/$RUN/vsearch-unoise/results
mkdir -p "$OUT" logs

python3 "$S/tools/baselines/run_vsearch_unoise.py" \
  --derep-dir "$S/bench/$RUN/derep" \
  --out-dir "$OUT" \
  --vsearch "$S/tools/bin/vsearch" \
  --minsize 4 --alpha 2.0 --threads "${SLURM_CPUS_PER_TASK:-16}"

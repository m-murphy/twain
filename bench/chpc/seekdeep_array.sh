#!/usr/bin/env bash
#SBATCH --job-name=seekdeep-bench
#SBATCH --output=logs/%x-%A_%a.out
#SBATCH --partition=cpu
#SBATCH --cpus-per-task=32
#SBATCH --mem=32G
#SBATCH --time=02:00:00
#SBATCH --array=1-5
set -euo pipefail

RUNS=(BOH22 HFS22 ENV_MixtureCTRL SEQ_051520_SA NICD_230131_VH00728)
RUN=${RUNS[$((SLURM_ARRAY_TASK_ID - 1))]}

S=/mnt/scratch/user/mamurphy
SIF=$S/tools/images/seekdeep_v3.0.1.sif
OUT=$S/bench/$RUN/seekdeep/results
mkdir -p "$OUT" logs

echo "[$(date +%H:%M:%S)] Starting SeekDeep v3.0.1 on $RUN with ${SLURM_CPUS_PER_TASK:-32} CPUs"
apptainer exec -B "$S" -B /tmp "$SIF" \
  python3 "$S/tools/baselines/run_seekdeep.py" \
    --derep-dir "$S/bench/$RUN/derep" \
    --out-dir "$OUT" \
    --vsearch "$S/tools/bin/vsearch" \
    --seekdeep SeekDeep \
    --min-frac 0.005 \
    --threads "${SLURM_CPUS_PER_TASK:-32}"
echo "[$(date +%H:%M:%S)] Finished SeekDeep v3.0.1 on $RUN"

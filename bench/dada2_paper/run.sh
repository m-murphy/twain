#!/usr/bin/env bash
# Reproduce the Callahan et al. (2016) Balanced & Extreme mock community benchmarks
# comparing DADA2 1.28 against twain on identical filtered paired reads.
#
# Usage:
#   bench/dada2_paper/run.sh [balanced|extreme|all] [threads]
set -euo pipefail

MODE=${1:-all}
THREADS=${2:-6}

REPO_ROOT=$(cd "$(dirname "$0")/../.." && pwd)
DATA_ROOT=~/data/dada2_paper_bench
TARGET_DIR=$(cargo metadata --no-deps --format-version 1 --manifest-path "$REPO_ROOT/Cargo.toml" | python3 -c "import sys,json; print(json.load(sys.stdin)['target_directory'])")
TWAIN="$TARGET_DIR/release/twain"
NATIVE_ROOT=~/data/mad4hatter_bench/native
R_ENV_LIB="$NATIVE_ROOT/Rlib"
export PATH="$NATIVE_ROOT/bin:$PATH"

if [[ ! -x "$TWAIN" ]]; then
  echo "Building twain release binary..."
  cargo build --release --manifest-path "$REPO_ROOT/Cargo.toml"
fi

run_one() {
  local ds=$1
  local fnF=$2
  local fnR=$3
  local sdr_dir=$4
  local work="$DATA_ROOT/runs/$ds"
  mkdir -p "$work"

  echo "================================================================"
  echo "Dataset: $ds"
  echo "================================================================"

  # 1. Filter identically to Callahan et al. (2016) + run DADA2 1.28
  R_LIBS_USER="$R_ENV_LIB" R_ENVIRON_USER=/dev/null \
    Rscript "$REPO_ROOT/bench/dada2_paper/run_dada2.R" "$ds" "$fnF" "$fnR" "$work" "$THREADS"

  # 2. Pack the exact same filtered paired FASTQs into a twain derep store
  local derep_dir="$work/derep"
  if [[ ! -f "$derep_dir/$ds.derep.bin" ]]; then
    python3 "$REPO_ROOT/bench/dada2_paper/fastq_to_derep.py" \
      -1 "$work/${ds}_F_filt.fastq.gz" \
      -2 "$work/${ds}_R_filt.fastq.gz" \
      -s "$ds" \
      -l "16S_V4" \
      -o "$derep_dir"
  fi

  # 3. Run twain call --model across key configurations in parallel (single-sample call uses 1 core)
  run_tp() {
    local name=$1
    shift
    local out_dir="$work/$name"
    mkdir -p "$out_dir"
    /usr/bin/time -l -o "$out_dir/time.txt" \
      "$TWAIN" call \
        --derep-dir "$derep_dir" \
        --amplicon-info "$derep_dir/amplicon_info.tsv" \
        --model \
        --min-share 0 \
        -t 1 \
        -o "$out_dir/dada2.clusters.txt" \
        "$@" > "$out_dir/stdout.txt" 2> "$out_dir/stderr.txt"
    printf "[twain %s] " "$name"
    awk '/real/{printf "wall %.2fs  ", $1} /maximum resident/{printf "peak %.0f MB\n", $1/1048576}' "$out_dir/time.txt"
  }

  run_tp tp_default_mr2 --min-reads 2 &
  run_tp tp_default_mr3 --min-reads 3 &
  run_tp tp_nojack_mr2  --no-jackpot --min-reads 2 &
  run_tp tp_nojack_mr3  --no-jackpot --min-reads 3 &
  wait

  # 4. Score all methods using the paper's exact reference + BLAST evaluation
  R_LIBS_USER="$R_ENV_LIB" R_ENVIRON_USER=/dev/null \
    Rscript "$REPO_ROOT/bench/dada2_paper/score.R" "$ds" "$work" "$sdr_dir"
}

if [[ "$MODE" == "balanced" || "$MODE" == "all" ]]; then
  run_one balanced \
    "$DATA_ROOT/balanced/ERR777695_1.fastq.gz" \
    "$DATA_ROOT/balanced/ERR777695_2.fastq.gz" \
    "$DATA_ROOT/sdr/balanced/Balanced_Final"
fi

if [[ "$MODE" == "extreme" || "$MODE" == "all" ]]; then
  if [[ -f "$DATA_ROOT/extreme/SRR2990088_1.fastq" ]]; then
    EX_F="$DATA_ROOT/extreme/SRR2990088_1.fastq"
    EX_R="$DATA_ROOT/extreme/SRR2990088_2.fastq"
  else
    EX_F="$DATA_ROOT/extreme/SRR2990088_1.fastq.gz"
    EX_R="$DATA_ROOT/extreme/SRR2990088_2.fastq.gz"
  fi
  run_one extreme \
    "$EX_F" \
    "$EX_R" \
    "$DATA_ROOT/sdr/extreme/Extreme_Final"
fi

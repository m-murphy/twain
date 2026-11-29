#!/usr/bin/env bash
# Profile one dada_overlaps.R variant statement-by-statement on a baseline run's DADA2 inputs.
# Wall time per statement comes from profile_rscript.R; memory comes from sampling the RSS of
# the R process plus all its descendants (mclapply workers) every 0.5 s.
#
# Usage: profile_dada_step.sh <baseline_run_dir> <dada_overlaps.R> <out_dir> [cores]
set -euo pipefail

run=$1
script=$2
out=$3
cores=${4:-6}
bench=~/data/mad4hatter_bench

# Stage inputs exactly like run_dada_step.sh, but swap Rscript for the profiler.
task=$(awk -F'\t' 'NR==1{for(i=1;i<=NF;i++) c[$i]=i; next} $c["name"] ~ /DADA2_ANALYSIS/ {print $c["workdir"]}' "$run/trace.txt")
rm -rf "$out"; mkdir -p "$out"
for d in "$task"/demultiplexed_fastqs*; do
  src=$(readlink -f "$d"); mkdir "$out/$(basename "$d")"
  for f in "$src"/*.fastq.gz; do ln -s "$f" "$out/$(basename "$d")/"; done
done
ln -s "$(readlink -f "$task/amplicon_info.tsv")" "$out/amplicon_info.tsv"
cmd=$(grep -v '^#!' "$task/.command.sh" | tr '\n' ' ')
cmd=$(sed -E "s#Rscript [^ ]*dada_overlaps.R#Rscript $bench/profile_rscript.R $out/steps.tsv $script#; s#--cores [0-9]+#--cores $cores#" <<<"$cmd")

cd "$out"
export PATH=$bench/native/bin:/opt/homebrew/opt/coreutils/libexec/gnubin:$PATH
export R_LIBS_USER=$bench/native/Rlib R_ENVIRON_USER=/dev/null
export R_PROFILE_USER=$bench/rprofile/seeded.Rprofile

bash -c "$cmd" > stdout.txt 2> stderr.txt &
shell_pid=$!

# Sample RSS (KB) of every process under the R job.
echo -e "time\trss_kb" > rss.tsv
while kill -0 "$shell_pid" 2>/dev/null; do
  tree=$(ps -A -o pid=,ppid=,rss= | awk -v root="$shell_pid" '
    { pid[NR]=$1; ppid[NR]=$2; rss[NR]=$3 }
    END { inset[root]=1; changed=1
          while (changed) { changed=0; for (i=1;i<=NR;i++) if (!(pid[i] in inset) && (ppid[i] in inset)) { inset[pid[i]]=1; changed=1 } }
          for (i=1;i<=NR;i++) if (pid[i] in inset) s+=rss[i]; print s+0 }')
  printf "%s\t%s\n" "$(python3 -c 'import time; print(f"{time.time():.3f}")')" "$tree" >> rss.tsv
  sleep 0.5
done
wait "$shell_pid"

python3 -I - steps.tsv rss.tsv <<'EOF'
import csv, sys
steps = list(csv.DictReader(open(sys.argv[1]), delimiter="\t"))
rss = [(float(r["time"]), int(r["rss_kb"])) for r in csv.DictReader(open(sys.argv[2]), delimiter="\t")]
total = sum(float(s["elapsed_s"]) for s in steps)
print(f"{'line':>5} {'secs':>8} {'%':>5} {'peak_mb':>8}  statement")
for s in sorted(steps, key=lambda s: -float(s["elapsed_s"]))[:15]:
    t0, t1 = float(s["start"]), float(s["end"])
    peak = max([kb for t, kb in rss if t0 <= t <= t1] or [0]) / 1024
    print(f"{s['line']:>5} {float(s['elapsed_s']):>8.1f} {100*float(s['elapsed_s'])/total:>5.1f} {peak:>8.0f}  {s['statement'][:90]}")
print(f"total {total:.0f} s, overall peak {max(kb for _, kb in rss)/1024:.0f} MB")
EOF

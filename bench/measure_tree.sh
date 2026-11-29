#!/usr/bin/env bash
# Run a command and report peak RSS of the main process and of its largest descendant, sampled
# every 0.2 s (summing forked workers would double-count pages they share with the parent).
# Usage: [TIMELINE=file.tsv] [MAIN_DEPTH=n] measure_tree.sh <command...>
#   TIMELINE: epoch, main_kb, worker_kb rows. MAIN_DEPTH: depth of the R process under the
#   command (0 for `Rscript ...`, which execs R; 1 under /usr/bin/time). Deeper = workers.
"$@" &
root=$!
main=0; worker=0
while kill -0 "$root" 2>/dev/null; do
  read -r m w < <(ps -A -o pid=,ppid=,rss= | awk -v root="$root" -v main_depth="${MAIN_DEPTH:-0}" '
    { pid[NR]=$1; ppid[NR]=$2; rss[NR]=$3 }
    END { inset[root]=1; depth[root]=0; changed=1
          while (changed) { changed=0; for (i=1;i<=NR;i++) if (!(pid[i] in inset) && (ppid[i] in inset)) { inset[pid[i]]=1; depth[pid[i]]=depth[ppid[i]]+1; changed=1 } }
          for (i=1;i<=NR;i++) if (pid[i] in inset) { if (depth[pid[i]] <= main_depth) { if (rss[i] > m) m = rss[i] } else if (rss[i] > w) w = rss[i] }
          print m+0, w+0 }')
  [[ -n ${TIMELINE:-} ]] && printf "%s\t%s\t%s\n" "$(date +%s)" "$m" "$w" >> "$TIMELINE"
  (( m > main )) && main=$m
  (( w > worker )) && worker=$w
  sleep 0.2
done
wait "$root"; status=$?
echo "peak main process: $((main / 1024)) MB   peak single worker: $((worker / 1024)) MB" >&2
exit $status

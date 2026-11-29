#!/usr/bin/env python3
"""Join a Nextflow trace with per-task .command.time files (macOS /usr/bin/time -l output).

Usage: task_resources.py <run_dir>   (expects <run_dir>/trace.txt with a workdir column)
Prints one row per task plus totals per process name.
"""
import csv
import re
import sys
from collections import defaultdict
from pathlib import Path


def parse_time(path):
    text = path.read_text()
    real = float(re.search(r"([\d.]+) real", text).group(1))
    user = float(re.search(r"([\d.]+) user", text).group(1))
    sys_ = float(re.search(r"([\d.]+) sys", text).group(1))
    rss = int(re.search(r"(\d+)\s+maximum resident set size", text).group(1))
    return real, user + sys_, rss / 2**20


def main(run_dir):
    rows = []
    with open(Path(run_dir) / "trace.txt", newline="") as fh:
        for t in csv.DictReader(fh, delimiter="\t"):
            tf = Path(t["workdir"]) / ".command.time"
            if t["status"] not in ("COMPLETED", "CACHED") or not tf.exists():
                continue
            real, cpu, rss = parse_time(tf)
            proc = t["name"].split(" (")[0].split(":")[-1]
            rows.append((proc, t.get("tag", "-"), real, cpu, rss))

    print(f"{'process':32} {'tasks':>5} {'wall_s(sum)':>11} {'wall_s(max)':>11} {'cpu_s(sum)':>10} {'peak_rss_mb(max)':>16}")
    by = defaultdict(list)
    for r in rows:
        by[r[0]].append(r)
    for proc, rs in sorted(by.items(), key=lambda kv: -sum(r[2] for r in kv[1])):
        print(f"{proc:32} {len(rs):>5} {sum(r[2] for r in rs):>11.1f} {max(r[2] for r in rs):>11.1f} "
              f"{sum(r[3] for r in rs):>10.1f} {max(r[4] for r in rs):>16.0f}")


if __name__ == "__main__":
    main(sys.argv[1])

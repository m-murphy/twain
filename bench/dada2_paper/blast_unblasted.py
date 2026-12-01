#!/usr/bin/env python3
"""Query NCBI remote BLAST (core_nt / nt) for unblasted sequences from bench/dada2_paper.

Saves results in the exact 12-column tabular BLAST format expected by score.R
to <work_dir>/ncbi_blast_extra.tsv (resumable / cached across runs).
"""
import argparse
import glob
import os
import re
import sys
import time
import urllib.parse
import urllib.request


BLAST_URL = "https://blast.ncbi.nlm.nih.gov/blast/Blast.cgi"


def collect_unblasted(work_dir: str, patterns: list[str]) -> list[str]:
    seqs = set()
    for pat in patterns:
        for path in sorted(glob.glob(os.path.join(work_dir, pat))):
            with open(path) as fh:
                hdr = fh.readline().rstrip("\n").split("\t")
                col_seq = hdr.index("sequence")
                col_in = hdr.index("in_2016_blast")
                for line in fh:
                    parts = line.rstrip("\n").split("\t")
                    if len(parts) <= max(col_seq, col_in):
                        continue
                    if parts[col_in].upper() == "FALSE":
                        seqs.add(parts[col_seq])
    return sorted(seqs)


def load_done_seqs(out_tsv: str) -> set[str]:
    done = set()
    if not os.path.exists(out_tsv):
        return done
    with open(out_tsv) as fh:
        for line in fh:
            if line.startswith("#") or not line.strip():
                continue
            seqid = line.split("\t", 1)[0]
            if seqid.startswith("sq"):
                done.add(seqid[2:])
    return done


def blast_batch(seqs: list[str], db: str = "core_nt", max_hits: int = 5) -> list[str]:
    fasta_lines = []
    for s in seqs:
        fasta_lines.append(f">sq{s}")
        fasta_lines.append(s)
    query = "\n".join(fasta_lines) + "\n"

    params = urllib.parse.urlencode({
        "CMD": "Put",
        "PROGRAM": "blastn",
        "MEGABLAST": "on",
        "DATABASE": db,
        "QUERY": query,
        "HITLIST_SIZE": str(max_hits),
        "FORMAT_TYPE": "Text",
        "ALIGNMENTS": str(max_hits),
        "DESCRIPTIONS": str(max_hits),
        "EXPECT": "1e-20",
    }).encode("utf-8")

    req = urllib.request.Request(
        BLAST_URL,
        data=params,
        headers={"User-Agent": "twain-bench/0.1 (mailto:twain-bench@example.org)"},
    )
    with urllib.request.urlopen(req, timeout=60) as resp:
        body = resp.read().decode("utf-8", errors="replace")

    m_rid = re.search(r"RID = ([A-Z0-9-]+)", body)
    m_rtoe = re.search(r"RTOE = (\d+)", body)
    if not m_rid:
        raise RuntimeError(f"Failed to submit BLAST batch: {body[:400]}")
    rid = m_rid.group(1)
    rtoe = int(m_rtoe.group(1)) if m_rtoe else 15
    print(f"  Submitted RID={rid} ({len(seqs)} seqs, RTOE={rtoe}s)", flush=True)

    time.sleep(max(10, min(rtoe, 30)))
    for attempt in range(90):
        check_url = f"{BLAST_URL}?CMD=Get&FORMAT_OBJECT=SearchInfo&RID={rid}"
        with urllib.request.urlopen(check_url, timeout=60) as resp:
            info = resp.read().decode("utf-8", errors="replace")
        if "Status=WAITING" in info:
            time.sleep(10)
            continue
        if "Status=FAILED" in info or "Status=UNKNOWN" in info:
            raise RuntimeError(f"BLAST RID={rid} failed: {info[:300]}")
        if "Status=READY" in info:
            break
        time.sleep(10)
    else:
        raise TimeoutError(f"BLAST RID={rid} timed out")

    # Fetch tabular output (format 6: ALIGNMENT_VIEW=Tabular)
    get_url = (
        f"{BLAST_URL}?CMD=Get&FORMAT_TYPE=Text&ALIGNMENT_VIEW=Tabular"
        f"&DESCRIPTIONS={max_hits}&ALIGNMENTS={max_hits}&RID={rid}"
    )
    with urllib.request.urlopen(get_url, timeout=120) as resp:
        text = resp.read().decode("utf-8", errors="replace")

    rows = []
    seen = set()
    for line in text.splitlines():
        line = line.strip()
        if not line or line.startswith("#") or line.startswith("<") or line.startswith("RID"):
            continue
        parts = line.split("\t")
        if len(parts) == 12 and parts[0].startswith("sq"):
            rows.append(line)
            seen.add(parts[0][2:])

    # Record a sentinel no-hit comment/row? Better: record a dummy 0-identity row so we know it was blasted!
    for s in seqs:
        if s not in seen:
            rows.append(f"sq{s}\tNO_HIT\t0.0\t0\t0\t0\t0\t0\t0\t0\t10.0\t0")
    return rows


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("work_dir", help="e.g. ~/data/dada2_paper_bench/runs/balanced")
    ap.add_argument("--db", default="core_nt", help="NCBI BLAST DB (default: core_nt)")
    ap.add_argument("--batch-size", type=int, default=25)
    ap.add_argument(
        "--patterns",
        nargs="+",
        default=[
            "spurious_tp_default_mr3_*.tsv",
            "spurious_tp_default_mr2_chimera_.tsv",
            "spurious_tp_default_mr2_chimera_lowconf_.tsv",
        ],
    )
    args = ap.parse_args()

    work_dir = os.path.expanduser(args.work_dir)
    out_tsv = os.path.join(work_dir, "ncbi_blast_extra.tsv")

    all_seqs = collect_unblasted(work_dir, args.patterns)
    done = load_done_seqs(out_tsv)
    todo = [s for s in all_seqs if s not in done]
    print(f"[{os.path.basename(work_dir)}] total unblasted={len(all_seqs)}, cached={len(done)}, todo={len(todo)}", flush=True)
    if not todo:
        return

    with open(out_tsv, "a") as out:
        for i in range(0, len(todo), args.batch_size):
            batch = todo[i : i + args.batch_size]
            print(f"[{os.path.basename(work_dir)}] batch {i//args.batch_size + 1}/{(len(todo)+args.batch_size-1)//args.batch_size}", flush=True)
            rows = blast_batch(batch, db=args.db)
            for r in rows:
                out.write(r + "\n")
            out.flush()
            if i + args.batch_size < len(todo):
                time.sleep(5)


if __name__ == "__main__":
    main()

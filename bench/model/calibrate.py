#!/usr/bin/env python3
"""Does a calibrated posterior beat the fixed tail threshold? Leave-one-run-out.

Usage: uv run --with numpy --with scikit-learn calibrate.py [label]   (default tp-cand)

Needs permissive runs (`call --model --log10p=-1`, so every candidate is called and annotated):
runs/<ds>/<run>/<label>/results/{candidates.tsv, allele_data.txt} for ENV_MixtureCTRL,
SEQ_051520_SA, HFS22, BOH22 and NICD_230131_VH00728.

Labels (non-major candidates only): real = an expected strain allele of the sample; novel = no
strain's allele at the locus; other-strain alleles (contamination) are left out.
Features: -log10 tail (capped at 30), log10 database odds, log10 share, edits from the nearest
more abundant haplotype (1, 2, 3+), log10 N, log10 locus depth.

For each held-out run: the current rule (tail < 10^-(4 - odds)) keeps some real and novel
candidates. At the same number of novel calls, how many real ones does (a) the raw score
-log10 tail + log10 odds and (b) the logistic posterior fitted on the other runs keep?
"""
import csv
import math
import os
import re
import sys
from collections import defaultdict

import numpy as np
from sklearn.linear_model import LogisticRegression

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "envmix"))
sys.path.insert(0, os.path.join(HERE, "..", "isglobal"))
import score_envmix as E  # noqa: E402
import score_isglobal as S  # noqa: E402

B = os.path.expanduser("~/data/mad4hatter_bench/runs")
LABEL = sys.argv[1] if len(sys.argv) > 1 else "tp-cand"
RUNS = {
    "ENV_MixtureCTRL": "envmix/fastq",
    "SEQ_051520_SA": "envmix/fastq",
    "HFS22": "isglobal/fastq",
    "BOH22": "isglobal/fastq",
    "NICD_230131_VH00728": "nicd",
}


def read_tsv(path):
    with open(path) as fh:
        return list(csv.DictReader(fh, delimiter="\t"))


def candidates(run):
    d = f"{B}/{RUNS[run]}/{run}/{LABEL}/results"
    cig = {(r["sample_name"], r["target_name"], r["asv"]): r["pseudocigar_unmasked"] for r in read_tsv(f"{d}/allele_data.txt")}
    out = []
    for r in read_tsv(f"{d}/candidates.tsv"):
        if r["log10_tail"] == "NaN":
            continue
        out.append((r, cig.get((r["sample"], r["locus"], r["asv"]))))
    return out


def label_env(rows, truth, masks, strains, pcts):
    for r, c in rows:
        m = E.NAME.search(r["sample"])
        if not m or c is None or r["locus"] not in masks:
            continue
        mix, comp, _ = m.groups()
        if mix not in strains or comp not in pcts or len(strains[mix]) != len(pcts[comp]):
            continue
        bs = truth[r["locus"]]
        if not all(st in bs for st in strains[mix]):
            continue
        o, _ = E.ops(c)
        o = E.unmasked(o, masks[r["locus"]])
        exp = {bs[st] for st in strains[mix]}
        if o in exp:
            yield r, 1
        elif o not in set(bs.values()):
            yield r, 0


def label_nicd(rows, truth, masks):
    for r, c in rows:
        if c is None or r["locus"] not in masks:
            continue
        bs = truth[r["locus"]]
        if "3D7control" in r["sample"]:
            exp = {bs.get("3D7")}
        elif "DS4-DC2" in r["sample"]:
            exp = {bs.get("W2"), bs.get("D10")}
        else:
            continue
        if None in exp:
            continue
        o, _ = E.ops(c)
        o = E.unmasked(o, masks[r["locus"]])
        if o in exp:
            yield r, 1
        elif o not in set(bs.values()):
            yield r, 0


def label_isg(rows, run, tr):
    for r, _ in rows:
        p = S.parse(f"{run}:{r['sample']}")
        if not p:
            continue
        t3, to = tr[run]["3D7"], tr[run].get(p[0], {})
        loc = r["locus"]
        if loc not in t3 or loc not in to:
            continue
        a = re.sub("N+", "N", r["asv"])
        exp = {t3[loc]} if p[2] == 0 else ({to[loc]} if p[1] == 0 else {t3[loc], to[loc]})
        if a in exp:
            yield r, 1
        elif a not in (t3[loc], to[loc]):
            yield r, 0


def features(r):
    tail = float(r["log10_tail"])
    share = int(r["pairs"]) / max(int(r["locus_pairs"]), 1)
    e = int(r["edits"])
    return [
        min(-tail, 30.0),
        float(r["log10_odds"]),
        math.log10(share),
        float(e == 1),
        float(e == 2),
        math.log10(max(float(r["genomes"]), 1.0)),
        math.log10(max(int(r["locus_pairs"]), 1)),
    ]


def main():
    truth, masks = E.load_truth()
    strains, pcts = E.load_key()
    S.LABEL = "rewrite"
    base, _ = S.load()
    tr = S.truths(base)
    data = {}
    alt = {}
    for run in RUNS:
        rows = candidates(run)
        if RUNS[run].startswith("envmix"):
            lab = list(label_env(rows, truth, masks, strains, pcts))
        elif RUNS[run] == "nicd":
            lab = list(label_nicd(rows, truth, masks))
        else:
            lab = list(label_isg(rows, run, tr))
        X = np.array([features(r) for r, _ in lab])
        y = np.array([v for _, v in lab])
        raw = np.array([min(-float(r["log10_tail"]), 30.0) + float(r["log10_odds"]) for r, _ in lab])
        data[run] = (X, y, raw)
        alt[run] = {
            f"odds x{w}{' , 3+ edits -' + str(pen) if pen else ''}": np.array(
                [min(-float(r["log10_tail"]), 30.0) + w * float(r["log10_odds"]) - (pen if int(r["edits"]) >= 3 else 0) for r, _ in lab]
            )
            for w in (1, 2, 3, 4)
            for pen in (0, 4)
        }
        print(f"{run}: {len(y)} labelled candidates, {int(y.sum())} real, {int((1 - y).sum())} novel")
    print(f"\n{'held out':22s} {'current rule (real/novel)':>26s} {'raw score at same novel':>24s} {'posterior at same novel':>24s}")
    coef = None
    for held in RUNS:
        Xtr = np.vstack([data[r][0] for r in RUNS if r != held])
        ytr = np.concatenate([data[r][1] for r in RUNS if r != held])
        clf = LogisticRegression(max_iter=2000, C=1.0).fit(Xtr, ytr)
        X, y, raw = data[held]
        cur = raw > 4.0
        n_novel = int(((1 - y) * cur).sum())
        tp_cur = int((y * cur).sum())

        def tp_at(score):
            # keep the top-scoring candidates until the novel count reaches n_novel
            order = np.argsort(-score)
            tp = fp = 0
            for i in order:
                if y[i] == 0:
                    if fp == n_novel:
                        break
                    fp += 1
                else:
                    tp += 1
            return tp

        post = clf.predict_proba(X)[:, 1]
        print(f"{held:22s} {tp_cur:>14d}/{n_novel:<11d} {tp_at(raw):>24d} {tp_at(post):>24d}   " + "  ".join(f"{k}: {tp_at(v)}" for k, v in alt[held].items()))
        coef = clf
    names = ["-log10 tail", "log10 odds", "log10 share", "1 edit", "2 edits", "log10 N", "log10 depth"]
    print("\nposterior coefficients (last fold):", ", ".join(f"{n} {c:+.2f}" for n, c in zip(names, coef.coef_[0])), f"intercept {coef.intercept_[0]:+.2f}")


if __name__ == "__main__":
    main()

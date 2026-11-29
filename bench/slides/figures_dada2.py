#!/usr/bin/env python3
"""Figures for the DADA2 walkthrough deck (writes figA-figC PNGs + dada2_numbers.json).

R computes the thresholds with the same ppois DADA2 calls and exports the AE_RND3 error model.
"""
import csv
import io
import json
import subprocess

import matplotlib

matplotlib.use("Agg")
import matplotlib.pyplot as plt

B = "/Users/mmurphy/data/mad4hatter_bench"
OUT = f"{B}/slides"
ERR = f"{B}/catalog/AE_RND3-excl/errors_F.rds"
INK, MUTED, GRID = "#0b0b0b", "#52514e", "#e4e3df"
BLUE, ORANGE, GRAY = "#2a78d6", "#eb6834", "#8a8985"
plt.rcParams.update({
    "font.family": "Helvetica Neue", "font.size": 13, "axes.edgecolor": MUTED, "axes.labelcolor": INK,
    "xtick.color": MUTED, "ytick.color": MUTED, "axes.spines.top": False, "axes.spines.right": False,
    "axes.grid": True, "grid.color": GRID, "grid.linewidth": 0.8, "axes.axisbelow": True,
    "figure.dpi": 160, "savefig.bbox": "tight", "legend.frameon": False,
})

# Reads a 1-SNP variant needs to split from its cluster, as in src/pval.cpp calc_pA and
# src/cluster.cpp b_bud. LAM: one Q37 substitution (~3e-4) times 149 Q37 matches. NRAW: uniques per input.
R = r"""
need <- function(E, thr, prior, nraw) {
  for (k in 1:20000) {
    p <- ppois(k - 1, E, lower.tail = FALSE)
    if (!prior) p <- p / (1 - exp(-E))
    if (p * nraw < thr) return(k)
  }
  NA
}
LAM <- 0.999^149 * 3e-4; NRAW <- 300
tests <- list(c("1e-120", 1e-120, 0, NRAW), c("1e-40", 1e-40, 0, NRAW), c("prior", 1e-4, 1, 1))
cat("kind\ttest\tx\treads\n")
for (N in round(10^seq(log10(200), log10(1e5), length.out = 40))) for (t in tests)
  cat("major", t[1], N, need(N * LAM, as.numeric(t[2]), t[3] == "1", as.numeric(t[4])), "\n", sep = "\t")
for (f in 10^seq(-1, 1, length.out = 21)) for (t in tests)
  cat("errx", t[1], f, need(2000 * LAM * f, as.numeric(t[2]), t[3] == "1", as.numeric(t[4])), "\n", sep = "\t")
e <- readRDS("%s")
for (r in rownames(e)) for (q in colnames(e)) cat("err", r, q, e[r, q], "\n", sep = "\t")
""" % ERR

rows = list(csv.DictReader(io.StringIO(subprocess.run(["Rscript", "-e", R], capture_output=True, text=True,
                                                      check=True).stdout), delimiter="\t"))
TESTS = {
    "1e-120": ("No prior, OMEGA_A 1e-120 (mad4hatter)", BLUE, "-"),
    "1e-40": ("No prior, OMEGA_A 1e-40 (DADA2 default)", GRAY, "-"),
    "prior": ("With a prior, OMEGA_P 1e-4", ORANGE, "-"),
}


def series(kind, test):
    pts = [(float(r["x"]), int(r["reads"])) for r in rows if r["kind"] == kind and r["test"] == test]
    return [p[0] for p in pts], [p[1] for p in pts]


numbers = {}

# Fig A: minor fraction needed vs major-allele reads
fig, axes = plt.subplots(1, 2, figsize=(13, 4.8))
for t, (lbl, c, ls) in TESTS.items():
    x, y = series("major", t)
    axes[0].plot(x, y, color=c, lw=2.6, ls=ls, label=lbl)
    axes[1].plot(x, [100 * k / n for k, n in zip(y, x)], color=c, lw=2.6, ls=ls)
    numbers[t] = {int(n): k for n, k in zip(x, y)}
for ax in axes:
    ax.set_xscale("log")
    ax.set_xlabel("Reads of the major allele at the locus")
    ax.set_xticks([200, 500, 1000, 2000, 5000, 10000, 50000, 100000])
    ax.set_xticklabels(["200", "500", "1k", "2k", "5k", "10k", "50k", "100k"])
axes[0].set_yscale("log")
axes[0].set_ylabel("Minor-allele reads needed")
axes[0].set_yticks([5, 10, 20, 50, 100, 200])
axes[0].set_yticklabels(["5", "10", "20", "50", "100", "200"])
axes[0].set_title("Reads needed", loc="left", fontsize=14, color=INK)
axes[1].set_yscale("log")
axes[1].set_ylabel("Minor-allele share needed (%)")
axes[1].set_yticks([0.05, 0.1, 0.2, 0.5, 1, 2, 5, 10, 20])
axes[1].set_yticklabels(["0.05", "0.1", "0.2", "0.5", "1", "2", "5", "10", "20"])
axes[1].axhline(2, color=MUTED, lw=1, ls=":")
axes[1].text(1.05e5, 2.15, "2% clone", color=MUTED, fontsize=11, ha="right", va="bottom")
axes[1].set_title("Share of the locus needed", loc="left", fontsize=14, color=INK)
fig.legend(loc="lower center", ncol=3, bbox_to_anchor=(0.5, -0.1))
fig.savefig(f"{OUT}/figA_threshold.png")
plt.close(fig)

# Fig B: error-rate sensitivity at a 2,000-read locus
fig, ax = plt.subplots(figsize=(7.5, 4.8))
numbers["errx"] = {}
for t, (lbl, c, ls) in TESTS.items():
    x, y = series("errx", t)
    ax.plot(x, y, color=c, lw=2.6, ls=ls, label=lbl)
    numbers["errx"][t] = {f"{f:.2f}": k for f, k in zip(x, y)}
ax.axvline(1, color=MUTED, lw=1, ls=":")
ax.set_xscale("log")
ax.set_yscale("log")
ax.set_xticks([0.1, 0.3, 1, 3, 10])
ax.set_xticklabels(["÷10", "÷3", "fitted", "×3", "×10"])
ax.set_yticks([5, 10, 20, 50, 100, 200])
ax.set_yticklabels(["5", "10", "20", "50", "100", "200"])
ax.set_xlabel("Error rate relative to the fitted model")
ax.set_ylabel("Minor-allele reads needed")
fig.legend(loc="lower center", ncol=1, bbox_to_anchor=(0.5, -0.22))
fig.savefig(f"{OUT}/figB_err_sensitivity.png")
plt.close(fig)

# Fig C: the fitted AE_RND3 forward error model
err = {}
for r in rows:  # error rows reuse the columns: test = substitution, x = quality, reads = rate
    if r["kind"] == "err":
        err.setdefault(r["test"], {})[int(r["x"])] = float(r["reads"])
fig, axes = plt.subplots(1, 2, figsize=(13, 4.8), sharey=True)
groups = [("Transitions", ["A2G", "G2A", "C2T", "T2C"]), ("Transversions", ["A2C", "A2T", "C2A", "C2G", "G2C", "G2T", "T2A", "T2G"])]
colors = ["#2a78d6", "#eb6834", "#1f9e89", "#8e5bd0", "#c0392b", "#52514e", "#d4a017", "#7fb3e6"]
for ax, (title, subs) in zip(axes, groups):
    for q in (2, 11, 25, 37):
        ax.axvspan(q - 0.5, q + 0.5, color="#f3f2ee", zorder=0)
    for s, c in zip(subs, colors):
        qs = sorted(err[s])
        ax.plot(qs, [err[s][q] for q in qs], color=c, lw=2.2, label=s.replace("2", " > "))
    ax.set_yscale("log")
    ax.set_xlabel("Quality score (shaded: the 4 values NovaSeq reports)")
    ax.set_title(title, loc="left", fontsize=14, color=INK)
    ax.legend(ncol=2 if len(subs) > 4 else 1, fontsize=11, loc="lower left")
axes[0].set_ylabel("Fitted error rate")
fig.savefig(f"{OUT}/figC_error_model.png")
plt.close(fig)
numbers["err_examples"] = {s: {q: err[s][q] for q in (25, 30, 37)} for s in ("A2G", "C2T", "G2A", "T2C")}

json.dump(numbers, open(f"{OUT}/dada2_numbers.json", "w"), indent=1)
print(json.dumps({k: numbers[k] for k in ("errx",)}, indent=1)[:600])

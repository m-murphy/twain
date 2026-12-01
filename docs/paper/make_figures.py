#!/usr/bin/env python3
"""Generate publication-grade Figures 1-6 (300 DPI PNG + vector PDF) and Tables 1-2
for the twain bioRxiv preprint directly from benchmark outputs on disk.

Run with:
  ~/data/mad4hatter_bench/slides/.venv/bin/python docs/paper/make_figures.py
"""
import csv
import math
import os
import re
from collections import defaultdict

import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
import matplotlib.patches as mpatches
from matplotlib.patches import FancyBboxPatch, FancyArrowPatch
import numpy as np

REPO = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
FIG_DIR = os.path.join(REPO, "docs", "paper", "figures")
TAB_DIR = os.path.join(REPO, "docs", "paper", "tables")
DATA_M4H = os.path.expanduser("~/data/mad4hatter_bench")
DATA_KAR = os.path.expanduser("~/data/karstens_bench/runs")
DATA_D2P = os.path.expanduser("~/data/dada2_paper_bench/runs")
DATA_HIV = os.path.expanduser("~/data/hiv_bench")

os.makedirs(FIG_DIR, exist_ok=True)
os.makedirs(TAB_DIR, exist_ok=True)

# Clean Nature / Genome Biology publication styling
plt.rcParams.update({
    "font.family": "sans-serif",
    "font.sans-serif": ["DejaVu Sans", "Arial", "Helvetica"],
    "font.size": 8.3,
    "axes.titlesize": 9.3,
    "axes.titleweight": "bold",
    "axes.labelsize": 8.3,
    "axes.labelweight": "normal",
    "xtick.labelsize": 7.6,
    "ytick.labelsize": 7.6,
    "legend.fontsize": 7.3,
    "axes.spines.top": False,
    "axes.spines.right": False,
    "axes.linewidth": 0.8,
    "xtick.major.width": 0.7,
    "ytick.major.width": 0.7,
    "grid.linewidth": 0.45,
    "grid.alpha": 0.35,
    "savefig.dpi": 300,
    "pdf.fonttype": 42,
    "ps.fonttype": 42,
})

# Colorblind-safe consistent palette across all figures
C = {
    "twain": "#0f766e",        # deep teal
    "twain_light": "#5eead4",  # light teal
    "twain_uf": "#115e59",     # darker teal
    "dada_pseudo": "#2563eb",  # royal blue
    "dada_false": "#60a5fa",   # light sky blue
    "seekdeep": "#dc2626",     # vermilion red
    "vsearch": "#d97706",      # amber orange
    "gray": "#64748b",         # slate gray
    "lgray": "#cbd5e1",
    "ink": "#0f172a",
    "purple": "#7c3aed",
}


def panel_label(ax, letter, x=-0.14, y=1.08):
    ax.text(
        x, y, letter, transform=ax.transAxes,
        fontsize=12, fontweight="bold", va="top", ha="left", color=C["ink"]
    )


def save_fig(fig, stem):
    for ext in ("png", "pdf"):
        p = os.path.join(FIG_DIR, f"{stem}.{ext}")
        fig.savefig(p, bbox_inches="tight", dpi=300)
    plt.close(fig)
    print(f"Wrote {stem}.png / .pdf")


# =============================================================================
# FIGURE 1: Empirical Anatomy of Errors in Paired-End Multiplexed Amplicons
# =============================================================================
def make_fig1():
    # Parse errors_molecule_vs_read.txt
    dens_rows = defaultdict(lambda: {"mol_rate": [], "read_rate": [], "mol_1": [], "read_1": []})
    with open(os.path.join(DATA_M4H, "errors_molecule_vs_read.txt")) as fh:
        for line in fh:
            m = re.match(
                r"^(BOH22|HFS22)\s+\S+\s+([\d,]+/µL)\s+(\d+)\s+([\deE.-]+)\s+([\deE.-]+)\s+\d+%\s+"
                r"(\d+)\s*/\s*(\d+)\s*/\s*(\d+)\s*\|\s*(\d+)\s*/\s*(\d+)\s*/\s*(\d+)",
                line.strip()
            )
            if m:
                dens = m.group(2)
                bases = int(m.group(3))
                if bases < 2_000_000:  # skip low-depth outlier 100Kc (1M bases)
                    continue
                dens_rows[dens]["mol_rate"].append(float(m.group(4)) * 1e3)
                dens_rows[dens]["read_rate"].append(float(m.group(5)) * 1e3)
                dens_rows[dens]["mol_1"].append(int(m.group(7)))
                dens_rows[dens]["read_1"].append(int(m.group(10)))

    # Parse errors_indels.txt stutter table
    stut_del, stut_ins = {}, {}
    with open(os.path.join(DATA_M4H, "errors_indels.txt")) as fh:
        for line in fh:
            m = re.match(r"^\s*1\s+(del|ins)\s+(\d+)\s+(\d+)\s+([\d.]+)\s+([\d.]+)", line)
            if m:
                kind, copies, _, med, mx = m.group(1), int(m.group(2)), int(m.group(3)), float(m.group(4))*100, float(m.group(5))*100
                if kind == "del":
                    stut_del[copies] = (med, mx)
                else:
                    stut_ins[copies] = (med, mx)

    fig, axes = plt.subplots(2, 2, figsize=(10.2, 7.6), gridspec_kw={"hspace": 0.38, "wspace": 0.30})

    # Panel a: Molecule vs Read errors >=1% across pure 3D7 densities
    ax = axes[0, 0]
    dens_order = ["100/µL", "1,000/µL", "10,000/µL", "100,000/µL"]
    x = np.arange(len(dens_order))
    w = 0.35
    read_means = [np.mean(dens_rows[d]["read_1"]) for d in dens_order]
    mol_means = [np.mean(dens_rows[d]["mol_1"]) for d in dens_order]
    b1 = ax.bar(x - w/2, read_means, w, color=C["seekdeep"], alpha=0.85, label="Single-read errors (removed by overlap)")
    b2 = ax.bar(x + w/2, mol_means, w, color=C["twain"], alpha=0.9, label="Molecule errors (seen in both reads)")
    for bars in (b1, b2):
        for bar in bars:
            h = bar.get_height()
            ax.text(bar.get_x() + bar.get_width()/2, h + 4, f"{h:.0f}", ha="center", va="bottom", fontsize=7.2)
    ax.set_xticks(x)
    ax.set_xticklabels(["100", "1,000", "10,000", "100,000"])
    ax.set_xlabel("Pure 3D7 input density (parasites/µL)")
    ax.set_ylabel("Error events ≥ 1% share / sample")
    ax.set_title("Mate-pair overlap removes ~2/3 of errors")
    ax.set_ylim(0, 315)
    ax.grid(axis="y")
    ax.legend(frameon=False, loc="upper left")
    ax.annotate("Low-input jackpots\n& damage (41/sample)", xy=(0 + w/2, 46), xytext=(0.55, 110),
                arrowprops=dict(arrowstyle="->", color=C["ink"], lw=0.8), fontsize=7.0,
                bbox=dict(boxstyle="round,pad=0.2", facecolor="white", edgecolor="#cbd5e1", lw=0.6))
    panel_label(ax, "a")

    # Panel b: Molecule error spectrum (recurrent hotspots vs sample-specific damage)
    ax = axes[0, 1]
    # Exact counts from errors_molecule_vs_read.txt lines 34-35
    cats = ["A>G / T>C\n(polymerase)", "C>T / G>A\n(DNA damage)", "Other\nsubstitutions"]
    rec_vals = [326 + 276, 3 + 2, 6 + 3]          # total 616 (63% of 973)
    spec_vals = [128 + 120, 40 + 40, 6 + 6]       # total 340
    rec_pct = [100 * v / sum(rec_vals) for v in rec_vals]
    spec_pct = [100 * v / sum(spec_vals) for v in spec_vals]
    x = np.arange(len(cats))
    b1 = ax.bar(x - w/2, rec_pct, w, color=C["dada_pseudo"], alpha=0.88, label="Recurrent sites (63%, n=616)")
    b2 = ax.bar(x + w/2, spec_pct, w, color=C["vsearch"], alpha=0.88, label="Sample-specific (37%, n=340)")
    for bars in (b1, b2):
        for bar in bars:
            h = bar.get_height()
            ax.text(bar.get_x() + bar.get_width()/2, h + 1.5, f"{h:.1f}%", ha="center", va="bottom", fontsize=7.2)
    ax.set_xticks(x)
    ax.set_xticklabels(cats)
    ax.set_ylabel("Share of ≥0.5% molecule errors (%)")
    ax.set_title("Polymerase hotspots vs. pre-PCR DNA damage")
    ax.set_ylim(0, 112)
    ax.grid(axis="y")
    ax.legend(frameon=False, loc="upper right")
    panel_label(ax, "b")

    # Panel c: Homopolymer stutter vs run length
    ax = axes[1, 0]
    lens = sorted(stut_del.keys())
    del_med = [stut_del[k][0] for k in lens]
    del_max = [stut_del[k][1] for k in lens]
    ins_med = [stut_ins[k][0] for k in lens]
    ins_max = [stut_ins[k][1] for k in lens]
    ax.plot(lens, del_med, "-o", color=C["seekdeep"], lw=1.8, ms=5, label="1-bp deletion (median)")
    ax.fill_between(lens, del_med, del_max, color=C["seekdeep"], alpha=0.15, label="1-bp deletion (to max)")
    ax.plot(lens, ins_med, "--s", color=C["vsearch"], lw=1.6, ms=4.5, label="1-bp insertion (median)")
    ax.fill_between(lens, ins_med, ins_max, color=C["vsearch"], alpha=0.12)
    ax.axhline(1.0, color=C["gray"], ls=":", lw=0.9)
    ax.text(3.1, 1.25, "1% minor-allele regime", fontsize=7.2, color=C["gray"])
    ax.axvline(5.5, color=C["gray"], ls="--", lw=0.7, alpha=0.6)
    ax.text(5.65, 6.1, "v1.0 masks ≥5 bp\n(stutter rises ≥7 bp)", fontsize=7.0, color=C["gray"], va="top")
    ax.set_xlabel("Homopolymer run length (bp)")
    ax.set_ylabel("Stutter share of locus reads (%)")
    ax.set_title("Homopolymer stutter reaches minor-allele shares")
    ax.set_xticks(lens)
    ax.set_ylim(-0.2, 9.0)
    ax.grid(True)
    ax.legend(frameon=False, loc="upper left")
    panel_label(ax, "c")

    # Panel d: DADA2 pseudo-pooling oracle vs contamination (ENV 2-strain)
    ax = axes[1, 1]
    fracs = ["2% minor", "5% minor", "10% minor"]
    x = np.arange(len(fracs))
    # ENV 2-strain pooled from score_envmix.py: pool=false 1e-40 = 26/42/42%, pseudo = 66/81/81%
    pf_vals = [26, 42, 42]
    ps_vals = [66, 81, 81]
    b1 = ax.bar(x - w/2, pf_vals, w, color=C["dada_false"], label="DADA2 pool=false (no plate help)")
    b2 = ax.bar(x + w/2, ps_vals, w, color=C["dada_pseudo"], label="DADA2 pool=pseudo (plate oracle)")
    for bars in (b1, b2):
        for bar in bars:
            h = bar.get_height()
            ax.text(bar.get_x() + bar.get_width()/2, h + 1.8, f"{h}%", ha="center", va="bottom", fontsize=7.3)
    ax.set_xticks(x)
    ax.set_xticklabels(fracs)
    ax.set_ylabel("Minor-allele recovery (ENV 2-strain, %)")
    ax.set_title("DADA2 borrows sensitivity from the plate")
    ax.set_ylim(0, 108)
    ax.grid(axis="y")
    ax.legend(frameon=False, loc="upper left")
    # Callout box noting contamination side effect
    ax.text(
        0.97, 0.08,
        "Plate-oracle side effect:\n• 2–4 median other-strain calls/mix\n  (up to 56 in one sample)\n• Up to 97 calls in blank DBS",
        transform=ax.transAxes, ha="right", va="bottom", fontsize=7.0,
        bbox=dict(boxstyle="round,pad=0.35", facecolor="#fef2f2", edgecolor="#fca5a5", lw=0.8),
        color="#7f1d1d"
    )
    panel_label(ax, "d")

    save_fig(fig, "fig1_error_anatomy")


# =============================================================================
# FIGURE 2: twain Architecture & Three-Stage Physical Error Model
# =============================================================================
def make_fig2():
    fig = plt.figure(figsize=(10.5, 5.2))
    gs = fig.add_gridspec(1, 2, width_ratios=[1.15, 1.0], wspace=0.26)

    # Panel a: Layered batch-invariant architecture diagram
    ax = fig.add_subplot(gs[0, 0])
    ax.set_xlim(0, 10)
    ax.set_ylim(-0.15, 9.85)
    ax.axis("off")
    ax.set_title("Layered store & batch-invariant workflow", loc="left", pad=8)

    def box(xy, wh, title, body, fc, ec, title_c=C["ink"], title_fs=7.3, body_fs=6.2):
        p = FancyBboxPatch(
            xy, wh[0], wh[1], boxstyle="round,pad=0.12,rounding_size=0.16",
            facecolor=fc, edgecolor=ec, lw=1.1
        )
        ax.add_patch(p)
        ax.text(xy[0] + wh[0]/2, xy[1] + wh[1] - 0.22, title,
                ha="center", va="top", fontsize=title_fs, fontweight="bold", color=title_c)
        ax.text(xy[0] + wh[0]/2, xy[1] + (wh[1] - 0.48)/2, body,
                ha="center", va="center", fontsize=body_fs, color="#334155", linespacing=1.24)

    def arrow(p1, p2, col=C["gray"]):
        ax.annotate("", xy=p2, xytext=p1,
                    arrowprops=dict(arrowstyle="-|>", color=col, lw=1.1, mutation_scale=10))

    # Row 1: FASTQ -> Pass 1 -> Level 1
    box((0.2, 7.95), (2.55, 1.55), "1. twain demux", "Paired FASTQs\nFused demux + filter,\nbounded memory", "#f8fafc", "#94a3b8")
    box((3.45, 7.95), (2.95, 1.55), "2. Pass 1 (per pair)", "Ref overlap (±40 bp indel),\nagreeing-pair resolution,\n100bp+10N joined loci", "#f0fdfa", C["twain"], C["twain_uf"])
    box((7.1, 7.95), (2.7, 1.55), "Level-1 Parquet", "Write-once (pass1=4)\nmodal spans + funnel\n(10–278 MB / run)", "#ecfeff", "#0891b2", "#155e75")
    arrow((2.87, 8.72), (3.33, 8.72))
    arrow((6.52, 8.72), (6.98, 8.72))

    # Row 2: Three pinned inputs
    box((0.2, 4.75), (2.9, 1.85), "twain calibrate-run", "Run class + site rates\n(single- vs both-read),\ncontent-hashed, no IDs", "#eff6ff", C["dada_pseudo"], "#1e40af")
    box((3.55, 4.75), (3.0, 1.85), "twain db-build", "Cross-run field priors\n(other runs, no controls;\nmajor-allele evidence only)", "#f5f3ff", C["purple"], "#5b21b6")
    box((7.0, 4.75), (2.8, 1.85), "qPCR density", "Prior N = κ · density\n+ discrete NB read fit\n(catches bottlenecks)", "#fffbeb", C["vsearch"], "#92400e")

    # Arrows from Level 1 to calibrate-run and db-build
    arrow((8.45, 7.82), (1.65, 6.74), "#64748b")
    arrow((8.45, 7.82), (5.05, 6.74), "#64748b")

    # Row 3: Pass 2 caller (full width, 3-line body comfortably inside border)
    box((0.2, 2.0), (9.6, 1.95), "3. twain call --model (Pass 2 · exact leave-one-out)",
        "Three-stage physical null: templates (N) → cycle-0 damage +\nearly PCR jackpots + homopolymer stutter → single-read sites\n"
        "Bit-for-bit batch invariant (R7); decoupled from COI (R9)",
        "#f0fdfa", C["twain"], C["twain_uf"], title_fs=7.3, body_fs=6.0)
    arrow((1.65, 4.62), (2.8, 4.08), C["dada_pseudo"])
    arrow((5.05, 4.62), (5.05, 4.08), C["purple"])
    arrow((8.4, 4.62), (7.3, 4.08), C["vsearch"])

    # Row 4: Outputs
    box((0.2, 0.05), (3.0, 1.35), "calls.tsv & samples.tsv", "Null tails, numeric scores,\nmechanism flags, fitted N", "#f8fafc", C["twain"], title_fs=6.8, body_fs=6.0)
    box((3.55, 0.05), (2.9, 1.35), "contamination.tsv", "Optional plate-wide\ncross-talk & --plate-match", "#fef2f2", "#ef4444", title_fs=6.8, body_fs=6.0)
    box((6.8, 0.05), (3.0, 1.35), "twain annotate", "v1.0 dada2.clusters.txt\n→ masked allele tables", "#f8fafc", "#64748b", title_fs=6.8, body_fs=6.0)
    arrow((2.8, 1.88), (1.7, 1.54))
    arrow((5.0, 1.88), (5.0, 1.54))
    arrow((7.2, 1.88), (8.3, 1.54))
    ax.text(-0.04, 1.05, "a", transform=ax.transAxes, fontsize=12, fontweight="bold", va="top", color=C["ink"])

    # Panel b: Three-stage physical error share vs input genomes N
    ax2 = fig.add_subplot(gs[0, 1])
    N = np.logspace(0.5, 3.2, 200)  # 3 to 1585 input genomes
    eta = 0.85
    s_c0 = 100.0 / (2.0 * N)
    s_c1 = 100.0 / (2.0 * N * (1.0 + eta)**1)
    s_c2 = 100.0 / (2.0 * N * (1.0 + eta)**2)
    s_det = 100.0 / N
    s_read = np.full_like(N, 0.2)

    ax2.fill_between(N, 0.03, s_det, color="#f1f5f9", alpha=0.85, label="Template-limited zone (N·f < 1)")
    ax2.plot(N, s_det, color=C["ink"], lw=1.6, ls="--", label="1-template detectability (f = 1/N)")
    ax2.plot(N, s_c0, color=C["seekdeep"], lw=2.0, label="Cycle-0 pre-PCR damage: 1/(2N)")
    ax2.plot(N, s_c1, color=C["vsearch"], lw=1.8, label="Cycle-1 PCR jackpot: 1/(2N(1+η))")
    ax2.plot(N, s_c2, color=C["purple"], lw=1.5, ls="-.", label="Cycle-2 PCR jackpot: 1/(2N(1+η)²)")
    ax2.plot(N, s_read, color=C["dada_pseudo"], lw=1.5, ls=":", label="Sequencing error (single-read, flat)")

    for n_val, lbl in [(3.5, "100/µL"), (30, "1K/µL"), (300, "10K/µL")]:
        ax2.axvline(n_val, color=C["lgray"], lw=0.8, zorder=0)
        ax2.text(n_val * 1.08, 68, lbl, fontsize=6.8, color=C["gray"], ha="left", va="top")

    ax2.set_xscale("log")
    ax2.set_yscale("log")
    ax2.set_xlim(3, 1500)
    ax2.set_ylim(0.05, 80)
    ax2.set_yticks([0.1, 0.5, 1, 2, 5, 10, 25, 50])
    ax2.set_yticklabels(["0.1%", "0.5%", "1%", "2%", "5%", "10%", "25%", "50%"])
    ax2.set_xlabel("Effective input genomes per locus (N)")
    ax2.set_ylabel("Characteristic error / minor share (%)")
    ax2.set_title("Three-stage physical scaling with template count N")
    ax2.grid(True, which="major")
    ax2.legend(frameon=True, facecolor="white", edgecolor="#e2e8f0", loc="lower left", fontsize=6.8)
    panel_label(ax2, "b", x=-0.16, y=1.05)

    save_fig(fig, "fig2_architecture")


# =============================================================================
# FIGURE 3: Training-Run Ablations, Variant Classes, Detectability & WSAF
# =============================================================================
def make_fig3():
    fig, axes = plt.subplots(2, 2, figsize=(10.5, 7.8), gridspec_kw={"hspace": 0.38, "wspace": 0.30})

    # Panel a: ENV 10K/uL 2-strain sensitivity (2% & 5% mean) vs median novel false alleles (sweep_table data)
    ax = axes[0, 0]
    # Exact values from docs/RESEARCH.md sweep table (ENV 10K 2-strain: 2%/5%/10% & false)
    # Plot 2% minor recovery vs median novel false alleles (log1p x-axis)
    jk_x = [11, 5, 2, 1]; jk_y = [76, 74, 71, 64]
    db_x = [7, 4, 2, 1];  db_y = [80, 76, 74, 69]
    sr_x = [2, 2, 1, 1];  sr_y = [81, 59, 39, 24]
    ax.plot(jk_x, jk_y, "-o", color=C["gray"], lw=1.4, ms=4.5, label="twain: jackpots only (sweep)")
    ax.plot(db_x, db_y, "-s", color=C["twain_light"], markeredgecolor=C["twain"], lw=1.7, ms=5.5, label="twain: + cross-run field DB")
    # Highlight twain default (log10p=5.0, site-rate N + DB): 81% @ 2.0 false
    ax.scatter([2.0], [81], s=110, marker="*", color=C["twain"], zorder=6, label="twain default (log10p=5.0)")
    ax.scatter([5.0], [89], s=60, marker="D", color=C["dada_pseudo"], zorder=5, label="DADA2 pool=pseudo")
    ax.scatter([9.0], [45], s=60, marker="^", color=C["dada_false"], zorder=5, label="DADA2 pool=false")
    ax.scatter([3.0], [30], s=60, marker="v", color=C["vsearch"], zorder=5, label="VSEARCH UNOISE3")
    ax.scatter([228.0], [93], s=65, marker="X", color=C["seekdeep"], zorder=5, label="SeekDeep v3.0.1")

    ax.annotate("twain\n(81%, 2 false)", xy=(2.0, 81), xytext=(0.85, 92),
                arrowprops=dict(arrowstyle="->", color=C["twain"], lw=0.9), fontsize=7.0, fontweight="bold", color=C["twain_uf"])
    ax.annotate("SeekDeep\n(93%, 228 false)", xy=(228, 93), xytext=(48, 76),
                arrowprops=dict(arrowstyle="->", color=C["seekdeep"], lw=0.8), fontsize=6.9, color=C["seekdeep"])
    ax.annotate("DADA2\npseudo", xy=(5.0, 89), xytext=(8.5, 91), fontsize=6.9, color=C["dada_pseudo"])
    ax.annotate("DADA2\npool=false", xy=(9.0, 45), xytext=(2.8, 50),
                arrowprops=dict(arrowstyle="->", color=C["dada_pseudo"], lw=0.7), fontsize=6.9, color=C["dada_pseudo"])
    ax.annotate("VSEARCH\nUNOISE3", xy=(3.0, 30), xytext=(5.0, 26), fontsize=6.9, color=C["vsearch"])

    ax.set_xscale("log")
    ax.set_xlim(0.7, 350)
    ax.set_ylim(20, 104)
    ax.set_xlabel("Median novel false alleles / mixture (ENV 10K/µL, log)")
    ax.set_ylabel("2% minor-allele recovery (%)")
    ax.set_title("Sensitivity–specificity frontier (ENV 10,000/µL)")
    ax.grid(True)
    ax.legend(frameon=True, facecolor="white", edgecolor="#e2e8f0", loc="lower right", fontsize=6.3)
    panel_label(ax, "a")

    # Panel b: ISGlobal variant classes (SNP 2%, SNP 5%, Indel-only, Joined, Joined cross-run identity)
    ax = axes[0, 1]
    cats = ["SNP\n(2%)", "SNP\n(5%)", "Indel-only\n(all)", "Joined\n(all)", "Joined 3D7\nidentity"]
    x = np.arange(len(cats))
    w = 0.20
    vals_d2 = [72, 82, 66, 52, 16.7]    # 1/6 = 16.7%
    vals_vs = [23, 36, 27, 0,  0]
    vals_sd = [71, 82, 79, 0,  0]
    vals_tw = [68, 81, 78, 67, 100.0]   # 6/6 = 100% (tp-p4 log10p=5.0)

    ax.bar(x - 1.5*w, vals_d2, w, color=C["dada_pseudo"], label="DADA2 pseudo")
    ax.bar(x - 0.5*w, vals_vs, w, color=C["vsearch"], label="VSEARCH UNOISE3")
    ax.bar(x + 0.5*w, vals_sd, w, color=C["seekdeep"], label="SeekDeep v3.0.1")
    ax.bar(x + 1.5*w, vals_tw, w, color=C["twain"], label="twain")

    ax.text(4 + 1.5*w, 102, "6/6", ha="center", va="bottom", fontsize=7.0, fontweight="bold", color=C["twain_uf"])
    ax.text(4 - 1.5*w, 19, "1/6", ha="center", va="bottom", fontsize=7.0, color=C["dada_pseudo"])
    ax.set_xticks(x)
    ax.set_xticklabels(cats)
    ax.set_ylabel("Recovery / consistency (%)")
    ax.set_title("ISGlobal performance across variant classes")
    ax.set_ylim(0, 114)
    ax.grid(axis="y")
    ax.legend(frameon=False, loc="upper left", ncol=2, fontsize=6.8)
    panel_label(ax, "b")

    # Panel c: Detectability calibration (predicted Poisson dropouts vs observed misses at 1K/uL)
    ax = axes[1, 0]
    # From RESEARCH.md line 656-659: ENV+SEQ 2-strain 1,000/uL, N_prior=30:
    # 1%: predicted 240.0 vs observed 241; 2%: predicted 176.2 vs observed 177
    # Also plot theoretical Poisson dropout curve exp(-30*f) vs observed miss rates across 1, 2, 5, 10%
    f_grid = np.linspace(0.005, 0.12, 120)
    ax.plot(f_grid * 100, 100 * np.exp(-30.0 * f_grid), "-", color=C["twain"], lw=2.0,
            label="Poisson template dropout: exp(−N·f), N=30")
    ax.fill_between(f_grid * 100, 100 * np.exp(-54.0 * f_grid), 100 * np.exp(-9.0 * f_grid),
                    color=C["twain"], alpha=0.14, label="Library IQR (N = 9–54)")
    # Observed ENV 1K miss rates for twain (tp-p4 log10p=5.0: recovery 44/65/71% at 2/5/10% -> miss 56/35/29%;
    # and exact counts at 1% & 2% from eval_m2: 241/325 ~ 74.1% vs exp(-0.3)=74.1%; 177/321 ~ 55.1% vs exp(-0.6)=54.9%)
    obs_f = [1.0, 2.0, 5.0, 10.0]
    obs_miss = [74.1, 55.1, 35.0, 29.0]
    pred_miss = [100 * math.exp(-30 * (f/100)) for f in obs_f]
    ax.scatter(obs_f, obs_miss, s=60, color=C["ink"], zorder=5, label="Observed ENV 1,000/µL misses")
    ax.annotate("1%: 241 obs\nvs 240.0 pred", xy=(1.0, 74.1), xytext=(2.4, 65),
                arrowprops=dict(arrowstyle="->", color=C["ink"], lw=0.8), fontsize=7.0)
    ax.annotate("2%: 177 obs\nvs 176.2 pred", xy=(2.0, 55.1), xytext=(4.2, 46),
                arrowprops=dict(arrowstyle="->", color=C["ink"], lw=0.8), fontsize=7.0)
    ax.set_xlabel("Expected minor-allele fraction f (%)")
    ax.set_ylabel("Missed minor alleles (%)")
    ax.set_title("Template sampling explains low-density misses")
    ax.set_xlim(0.4, 11.2)
    ax.set_ylim(0, 100)
    ax.grid(True)
    ax.legend(frameon=False, loc="upper right", fontsize=6.8)
    panel_label(ax, "c")

    # Panel d: WSAF quantification R2 across densities (ENV & held-out AAD1017ZANZ from wsaf_results.txt)
    ax = axes[1, 1]
    groups = ["AAD\n10/µL", "AAD\n100/µL", "AAD\n1K/µL", "ENV\n1K/µL", "ENV\n10K/µL"]
    x = np.arange(len(groups))
    w = 0.34
    d2_r2 = [0.6380, 0.7060, 0.8534, 0.9338, 0.9462]
    tw_r2 = [0.6359, 0.7145, 0.8570, 0.9328, 0.9502]
    b1 = ax.bar(x - w/2, d2_r2, w, color=C["dada_pseudo"], label="DADA2 pseudo")
    b2 = ax.bar(x + w/2, tw_r2, w, color=C["twain"], label="twain")
    for bars in (b1, b2):
        for bar in bars:
            h = bar.get_height()
            ax.text(bar.get_x() + bar.get_width()/2, h + 0.012, f"{h:.2f}", ha="center", va="bottom", fontsize=6.6)
    ax.set_xticks(x)
    ax.set_xticklabels(groups)
    ax.set_ylabel("Within-sample allele freq. R² (all expected)")
    ax.set_title("WSAF accuracy matches DADA2 across densities")
    ax.set_ylim(0.45, 1.13)
    ax.grid(axis="y")
    ax.legend(frameon=False, loc="upper right", ncol=2, fontsize=7.0)
    ax.text(0.03, 0.96, "Shared calls (n=7,273 AAD):\nmedian Δ = +0.00 pp, MAE = 0.76 pp",
            transform=ax.transAxes, va="top", fontsize=6.8, color=C["ink"],
            bbox=dict(boxstyle="round,pad=0.28", facecolor="#f8fafc", edgecolor="#cbd5e1", lw=0.7))
    panel_label(ax, "d")

    save_fig(fig, "fig3_training_ablations")


# =============================================================================
# FIGURE 4: Held-Out Multi-Lab Validation Without Retuning (NICD & AAD1017ZANZ)
# =============================================================================
def make_fig4():
    fig, axes = plt.subplots(2, 2, figsize=(10.5, 7.8), gridspec_kw={"hspace": 0.38, "wspace": 0.30})

    # Panel a: Held-out NICD W2 2% minor recovery across densities (10..10K/uL)
    ax = axes[0, 0]
    dens = ["10", "100", "1,000", "10,000"]
    x = np.arange(len(dens))
    ax.plot(x, [18, 86, 99, 97], "-D", color=C["dada_pseudo"], lw=1.8, ms=5.5, label="DADA2 default (pseudo)")
    ax.plot(x, [11, 84, 99, 99], "-X", color=C["seekdeep"], lw=1.7, ms=6.0, label="SeekDeep v3.0.1")
    ax.plot(x, [9,  31, 28, 28], "-v", color=C["vsearch"], lw=1.7, ms=5.5, label="VSEARCH UNOISE3")
    ax.plot(x, [16, 74, 95, 97], "-o", color=C["twain"], lw=2.4, ms=6.5, label="twain (held-out, untuned)")
    ax.set_xticks(x)
    ax.set_xticklabels(dens)
    ax.set_xlabel("Input density (parasites/µL)")
    ax.set_ylabel("W2 2% minor-allele recovery (%)")
    ax.set_title("Held-out NICD NextSeq 2000: 2% minor sensitivity")
    ax.set_ylim(0, 108)
    ax.grid(True)
    ax.legend(frameon=False, loc="lower right", fontsize=7.0)
    panel_label(ax, "a")

    # Panel b: Held-out NICD novel false alleles per mixture AND per pure 3D7 control
    ax = axes[0, 1]
    # Grouped log1p bars across densities for Mixtures (solid) + Pure 3D7 markers
    w = 0.20
    # Add 0.5 offset so 0 plots cleanly on log scale (or plot count+1 with custom ticks!)
    def lval(arr): return [v + 0.5 for v in arr]
    d2_m = [10.5, 73, 64, 43]
    sd_m = [85.5, 275, 47.5, 39.5]
    vs_m = [7.5,  6,  3,  0]
    tw_m = [14.5, 3,  1,  3]

    d2_p = [31, 59, 35, 60]
    sd_p = [271, 314, 35, 27]
    tw_p = [12, 7, 1, 0]

    ax.bar(x - 1.5*w, lval(d2_m), w, color=C["dada_pseudo"], alpha=0.88, label="DADA2 pseudo (mix)")
    ax.bar(x - 0.5*w, lval(sd_m), w, color=C["seekdeep"], alpha=0.88, label="SeekDeep v3.0.1 (mix)")
    ax.bar(x + 0.5*w, lval(vs_m), w, color=C["vsearch"], alpha=0.88, label="VSEARCH UNOISE3 (mix)")
    ax.bar(x + 1.5*w, lval(tw_m), w, color=C["twain"], alpha=0.95, label="twain (mix)")

    # Overlay pure 3D7 dots for DADA2, SeekDeep, twain
    ax.scatter(x - 1.5*w, lval(d2_p), s=24, facecolors="white", edgecolors=C["ink"], zorder=5, label="Pure 3D7 clonal control")
    ax.scatter(x - 0.5*w, lval(sd_p), s=24, facecolors="white", edgecolors=C["ink"], zorder=5)
    ax.scatter(x + 1.5*w, lval(tw_p), s=24, facecolors="white", edgecolors=C["ink"], zorder=5)

    for i, (tv, tpv) in enumerate(zip(tw_m, tw_p)):
        ax.text(x[i] + 1.5*w, lval([tv])[0] * 1.18, f"{tv:g}", ha="center", va="bottom",
                fontsize=6.8, fontweight="bold", color=C["twain_uf"])
    ax.set_yscale("log")
    ax.set_yticks([0.5, 1.5, 5.5, 10.5, 50.5, 100.5, 300.5])
    ax.set_yticklabels(["0", "1", "5", "10", "50", "100", "300"])
    ax.set_xticks(x)
    ax.set_xticklabels(dens)
    ax.set_xlabel("Input density (parasites/µL)")
    ax.set_ylabel("Median novel false alleles / sample")
    ax.set_title("NICD false alleles (14–92× lower at 100–10K/µL)")
    ax.set_ylim(0.35, 1600)
    ax.grid(axis="y")
    ax.legend(frameon=False, loc="upper right", fontsize=6.4, ncol=2)
    panel_label(ax, "b")

    # Panel c: Held-out AAD1017ZANZ (653-sample field plate) embedded coded mixtures recovery
    ax = axes[1, 0]
    fracs = ["≤1%", "2%", "5%", "10%"]
    xf = np.arange(len(fracs))
    # Exact log10p=5.0 hold-out numbers from RESEARCH.md lines 700-702 & 589:
    # 10/uL: DADA2 1/2/24/38%, twain 1/0/19/34%
    # 100/uL: DADA2 15/22/43/63%, twain 13/22/44/62%
    # 1K/uL: DADA2 68/76/94/97%, twain 63/76/93/98%
    ax.plot(xf, [68, 76, 94, 97], "--D", color=C["dada_pseudo"], lw=1.6, ms=4.8, alpha=0.8, label="DADA2 1,000/µL")
    ax.plot(xf, [63, 76, 93, 98], "-o",  color=C["twain"], lw=2.2, ms=5.5, label="twain 1,000/µL")
    ax.plot(xf, [15, 22, 43, 63], "--D", color=C["dada_false"], lw=1.5, ms=4.5, label="DADA2 100/µL")
    ax.plot(xf, [13, 22, 44, 62], "-s",  color=C["twain_light"], markeredgecolor=C["twain"], lw=2.0, ms=5.2, label="twain 100/µL")
    ax.plot(xf, [1,  2,  24, 38], ":D",  color=C["gray"], lw=1.3, ms=4.0, label="DADA2 10/µL")
    ax.plot(xf, [1,  0,  19, 34], "-^",  color="#94a3b8", markeredgecolor=C["ink"], lw=1.5, ms=4.5, label="twain 10/µL")
    ax.set_xticks(xf)
    ax.set_xticklabels(fracs)
    ax.set_xlabel("Expected minor-allele fraction")
    ax.set_ylabel("Minor-allele recovery (%)")
    ax.set_title("Held-out AAD1017ZANZ field plate: embedded mixtures")
    ax.set_ylim(-3, 106)
    ax.grid(True)
    ax.legend(frameon=False, loc="upper left", ncol=2, fontsize=6.6)
    panel_label(ax, "c")

    # Panel d: Held-out AAD1017ZANZ novel, other-strain contamination, and negative calls
    ax = axes[1, 1]
    cats = ["Novel\n10/µL", "Novel\n100/µL", "Novel\n1K/µL", "Other-strain\n10/µL", "Other-strain\n100/µL", "Other-strain\n1K/µL"]
    xc = np.arange(len(cats))
    w = 0.35
    d2_c = [6, 14, 10, 3, 4, 5]
    tw_c = [2, 9,  10, 0, 1, 0]
    b1 = ax.bar(xc - w/2, d2_c, w, color=C["dada_pseudo"], label="DADA2 pseudo")
    b2 = ax.bar(xc + w/2, tw_c, w, color=C["twain"], label="twain")
    for bars in (b1, b2):
        for bar in bars:
            h = bar.get_height()
            ax.text(bar.get_x() + bar.get_width()/2, h + 0.35, f"{h:g}", ha="center", va="bottom", fontsize=7.0)
    ax.axvline(2.5, color=C["lgray"], ls="--", lw=0.9)
    ax.set_xticks(xc)
    ax.set_xticklabels(cats, fontsize=7.2)
    ax.set_ylabel("Median false alleles / mixture")
    ax.set_title("AAD1017ZANZ eliminates plate-borne contamination")
    ax.set_ylim(0, 17.5)
    ax.grid(axis="y")
    ax.legend(frameon=False, loc="upper right")
    ax.text(0.97, 0.72, "Water negatives:\nDADA2: 844 calls\ntwain: 464 calls (−45%)",
            transform=ax.transAxes, ha="right", va="top", fontsize=7.0,
            bbox=dict(boxstyle="round,pad=0.3", facecolor="#f0fdfa", edgecolor=C["twain"], lw=0.7))
    panel_label(ax, "d")

    save_fig(fig, "fig4_holdout_validation")


# =============================================================================
# FIGURE 5: Cross-Domain Generality (Karstens 16S, HIV-1 5VM, DADA2 2016 Mocks)
# =============================================================================
def make_fig5():
    # Read karstens_summary.tsv directly
    kar = defaultdict(dict)
    with open(os.path.join(DATA_KAR, "karstens_summary.tsv")) as fh:
        for r in csv.DictReader(fh, delimiter="\t"):
            kar[r["method"]][r["sample"]] = (int(r["zymo_asvs"]), int(r["non_zymo_asvs"]), float(r["zymo_pct"]))

    # Read karstens fitted N from twain_default/samples.tsv
    kar_n = {}
    with open(os.path.join(DATA_KAR, "twain_default/samples.tsv")) as fh:
        for r in csv.DictReader(fh, delimiter="\t"):
            kar_n[r["sample"]] = (float(r["genomes"]), float(r["damage"]))

    fig, axes = plt.subplots(2, 2, figsize=(10.5, 7.8), gridspec_kw={"hspace": 0.40, "wspace": 0.30})

    # Panel a: Karstens 16S low-biomass dilution series (non-Zymo ASVs across D0..D8 + Blank)
    ax = axes[0, 0]
    samps = ["D0", "D1", "D2", "D3", "D4", "D5", "D6", "D7", "D8", "Blank"]
    x = np.arange(len(samps))
    for m_key, lbl, col, mk, ls in [
        ("DADA2 pool=pseudo", "DADA2 pool=pseudo", C["dada_pseudo"], "D", "--"),
        ("DADA2 pool=false",  "DADA2 pool=false",  C["dada_false"],  "^", "-"),
        ("VSEARCH UNOISE",    "VSEARCH UNOISE3",   C["vsearch"],     "v", "-"),
        ("twain (unflagged)", "twain (unflagged)", C["twain"],       "o", "-"),
    ]:
        ys = [kar[m_key][s][1] + 0.5 for s in samps]
        ax.plot(x, ys, ls=ls, marker=mk, color=col, lw=2.0 if "twain" in m_key else 1.5, ms=5, label=lbl)
    ax.set_yscale("log")
    ax.set_yticks([0.5, 1.5, 10.5, 100.5, 1000.5])
    ax.set_yticklabels(["0", "1", "10", "100", "1,000"])
    ax.set_xticks(x)
    ax.set_xticklabels(samps, rotation=25)
    ax.set_ylabel("Non-Zymo ASVs called (log)")
    ax.set_title("Karstens 16S dilution: 0 false ASVs in D0–D2")
    ax.set_ylim(0.35, 3800)
    ax.grid(True)
    ax.legend(frameon=False, loc="lower right", fontsize=6.8)
    ax.annotate("9/9 Zymo in D0–D7;\nBlank cross-talk: 1/9\n(vs 5/9 DADA2 pseudo)",
                xy=(0, 0.5), xytext=(0.15, 700),
                arrowprops=dict(arrowstyle="->", color=C["twain"], lw=0.8), fontsize=6.7, color=C["twain_uf"],
                bbox=dict(boxstyle="round,pad=0.25", facecolor="#f0fdfa", edgecolor=C["twain"], lw=0.6))
    panel_label(ax, "a")

    # Panel b: Karstens blind fitted N across 3-fold serial dilution
    ax = axes[0, 1]
    ns = [kar_n[s][0] for s in samps]
    dmgs = [kar_n[s][1] for s in samps]
    cols = [C["seekdeep"] if d > 0 else C["twain"] for d in dmgs]
    bars = ax.bar(x, ns, 0.62, color=cols, alpha=0.88)
    for i, (nv, dv) in enumerate(zip(ns, dmgs)):
        ax.text(i, nv + 18, f"{nv:.0f}", ha="center", va="bottom", fontsize=6.8)
    ax.set_xticks(x)
    ax.set_xticklabels(samps, rotation=25)
    ax.set_ylabel("Blindly fitted effective genomes (N̂)")
    ax.set_title("Blind N̂ & damage detect ultra-low biomass")
    ax.set_ylim(0, 930)
    ax.grid(axis="y")
    p1 = mpatches.Patch(color=C["twain"], label="Fitted damage δ̂ = 0")
    p2 = mpatches.Patch(color=C["seekdeep"], label="Elevated damage δ̂ = 3.2×10⁻³")
    ax.legend(handles=[p1, p2], frameon=False, loc="upper right", fontsize=7.0)
    panel_label(ax, "b")

    # Panel c: HIV-1 5-virus-mix (SRR961514, 31 loci × 5 strains = 155 GenBank haplotypes)
    ax = axes[1, 0]
    methods_hiv = ["DADA2\npool=false", "DADA2\npool=pseudo", "VSEARCH\nUNOISE3", "twain\n(all)", "twain\n(unflagged)"]
    xh = np.arange(len(methods_hiv))
    full_tp = [142, 142, 144, 144, 143]
    sub_tp = [np.mean([140,138,138,137,137]), np.mean([141,140,140,140,140]),
              np.mean([144,144,145,144,144]), np.mean([144,143,145,145,143]),
              np.mean([143,141,142,143,141])]
    fp_nonstock = [11 - 10, 11 - 10, 30 - 10, 106 - 10, 29 - 10]  # subtracting 10 shared stock consensus mutations
    w = 0.34
    ax.bar(xh - w/2, [100*v/155 for v in full_tp], w, color=C["twain"], alpha=0.88, label="Full depth recall (/155)")
    ax.bar(xh + w/2, [100*v/155 for v in sub_tp],  w, color=C["twain_light"], edgecolor=C["twain"], lw=0.8, label="1k-pair subsample recall (5× mean)")
    for i, (ft, st) in enumerate(zip(full_tp, sub_tp)):
        ax.text(i - w/2, 100*ft/155 + 0.6, f"{ft}", ha="center", va="bottom", fontsize=6.6)
        ax.text(i + w/2, 100*st/155 + 0.6, f"{st:.0f}", ha="center", va="bottom", fontsize=6.6)
    ax.set_xticks(xh)
    ax.set_xticklabels(methods_hiv, fontsize=7.2)
    ax.set_ylabel("GenBank 5VM haplotype recall (%)")
    ax.set_ylim(84, 99.5)
    ax.set_title("HIV-1 5-virus-mix (31 loci; +10 stock variants)")
    ax.grid(axis="y")
    ax.legend(frameon=False, loc="upper left", ncol=2, fontsize=6.5)
    ax.text(0.98, 0.06, "Flags catch 77/106 non-ref calls\n(66 chimera, 32 low_confidence)",
            transform=ax.transAxes, ha="right", va="bottom", fontsize=6.7,
            bbox=dict(boxstyle="round,pad=0.28", facecolor="#f8fafc", edgecolor="#cbd5e1", lw=0.7))
    panel_label(ax, "c")

    # Panel d: Callahan 2016 Balanced & Extreme mocks (post-NCBI BLAST)
    ax = axes[1, 1]
    # Read exact numbers from benchmark_summary.tsv
    def load_d2p(ds):
        out = {}
        with open(os.path.join(DATA_D2P, ds, "benchmark_summary.tsv")) as fh:
            for r in csv.DictReader(fh, delimiter="\t"):
                out[r["Method"]] = r
        return out
    bal = load_d2p("balanced")
    ext = load_d2p("extreme")

    cats = ["Balanced\nStrains (/57)", "Balanced\nExact (nt)", "Balanced\nSpurious", "Extreme\nStrains (/27)", "Extreme\n10⁻⁵ (/10)"]
    xd = np.arange(len(cats))
    w = 0.26
    d2_vals = [
        int(bal["DADA2_1.28 (learnErrors, nochim_FR)"]["Strains"]),
        int(bal["DADA2_1.28 (learnErrors, nochim_FR)"]["Exact"]),
        int(bal["DADA2_1.28 (learnErrors, nochim_FR)"]["OneOff"]) + int(bal["DADA2_1.28 (learnErrors, nochim_FR)"]["Other"]),
        int(ext["DADA2_1.28 (learnErrors, nochim_FR)"]["Strains"]),
        4,
    ]
    tw3_vals = [
        int(bal["tp_default_mr3 [!chimera]"]["Strains"]),
        int(bal["tp_default_mr3 [!chimera]"]["Exact"]),
        int(bal["tp_default_mr3 [!chimera&!lowconf]"]["OneOff"]) + int(bal["tp_default_mr3 [!chimera&!lowconf]"]["Other"]),
        int(ext["tp_default_mr3 [!chimera]"]["Strains"]),
        5,
    ]
    tw2_vals = [
        int(bal["tp_default_mr2 [!chimera]"]["Strains"]),
        int(bal["tp_default_mr2 [!chimera]"]["Exact"]),
        int(bal["tp_default_mr2 [!chimera&!lowconf]"]["OneOff"]) + int(bal["tp_default_mr2 [!chimera&!lowconf]"]["Other"]),
        int(ext["tp_default_mr2 [!chimera]"]["Strains"]),
        8,
    ]
    b1 = ax.bar(xd - w, d2_vals,  w, color=C["dada_pseudo"], label="DADA2 1.28")
    b2 = ax.bar(xd,     tw3_vals, w, color=C["twain"],       label="twain mr3 (!chim)")
    b3 = ax.bar(xd + w, tw2_vals, w, color=C["twain_light"], edgecolor=C["twain"], lw=0.8, label="twain mr2 (!chim)")
    for bars in (b1, b2, b3):
        for bar in bars:
            h = bar.get_height()
            ax.text(bar.get_x() + bar.get_width()/2, h + 1.0, f"{h}", ha="center", va="bottom", fontsize=6.5)
    ax.set_xticks(xd)
    ax.set_xticklabels(cats, fontsize=7.0)
    ax.set_ylabel("Count (post-NCBI BLAST)")
    ax.set_title("DADA2 (2016) single-sample 16S mocks")
    ax.set_ylim(0, 68)
    ax.grid(axis="y")
    ax.legend(frameon=False, loc="upper right", fontsize=6.7)
    panel_label(ax, "d")

    save_fig(fig, "fig5_cross_domain")


# =============================================================================
# FIGURE 6: Zanzibar Field-Plate Impact, Mechanism Flags, QC & Performance
# =============================================================================
def make_fig6():
    # Load field_coi_comparison.tsv
    coi_rows = []
    with open(os.path.join(DATA_M4H, "aad_vignette/field_coi_comparison.tsv")) as fh:
        for r in csv.DictReader(fh, delimiter="\t"):
            if int(r["dada_loci"]) >= 50 or int(r["twain_loci"]) >= 50:
                coi_rows.append({k: int(v) if k != "sample" else v for k, v in r.items()})

    # Load resistance_loci_summary.tsv
    res_by_gene = defaultdict(lambda: [0, 0, 0])
    with open(os.path.join(DATA_M4H, "aad_vignette/resistance_loci_summary.tsv")) as fh:
        for r in csv.DictReader(fh, delimiter="\t"):
            g = r["genes"]
            res_by_gene[g][0] += int(r["dada_asvs"])
            res_by_gene[g][1] += int(r["twain_asvs"])
            res_by_gene[g][2] += int(r["twain_uf_asvs"])

    # Load latest samples.tsv from runs/aad/AAD1017ZANZ/tp-p4/results
    n_field, n_ctrl, n_neg = [], [], []
    neg_re = re.compile(r"neg|blank|water|ntc", re.I)
    with open(os.path.join(DATA_M4H, "runs/aad/AAD1017ZANZ/tp-p4/results/samples.tsv")) as fh:
        for r in csv.DictReader(fh, delimiter="\t"):
            g = r["genomes"]
            if g in ("NA", ""):
                continue
            val = float(g)
            s = r["sample"]
            if neg_re.search(s):
                n_neg.append(val)
            elif s.startswith(("ZANZ22", "SOUTHAFRICA22")):
                n_field.append(val)
            else:
                n_ctrl.append(val)

    fig, axes = plt.subplots(2, 2, figsize=(10.5, 7.8), gridspec_kw={"hspace": 0.40, "wspace": 0.30})

    # Panel a: Mechanism flag enrichment on held-out runs (NICD & AAD1017ZANZ from RESEARCH.md lines 673-680)
    ax = axes[0, 0]
    sets = ["ENV\n(train)", "SEQ\n(train)", "BOH22\n(train)", "NICD mix\n(hold-out)", "NICD 3D7\n(hold-out)", "AAD mix\n(hold-out)"]
    xf = np.arange(len(sets))
    w = 0.35
    novel_flag = [73, 68, 63, 71, 68, 79]
    real_flag  = [36, 31, 21, 32,  0, 17]
    b1 = ax.bar(xf - w/2, novel_flag, w, color=C["seekdeep"], alpha=0.88, label="Novel false alleles flagged (%)")
    b2 = ax.bar(xf + w/2, real_flag,  w, color=C["twain"],    alpha=0.88, label="Real minor alleles flagged (%)")
    for bar in b1:
        h = bar.get_height()
        ax.text(bar.get_x() + bar.get_width()/2, h + 1.5, f"{h}%", ha="center", va="bottom", fontsize=6.7)
    for i, bar in enumerate(b2):
        h = bar.get_height()
        if i == 4:
            ax.text(bar.get_x() + bar.get_width()/2, 2, "n/a", ha="center", va="bottom", fontsize=6.3, color=C["gray"])
        else:
            ax.text(bar.get_x() + bar.get_width()/2, h + 1.5, f"{h}%", ha="center", va="bottom", fontsize=6.7)
    ax.axvline(2.5, color=C["lgray"], ls="--", lw=0.9)
    ax.set_xticks(xf)
    ax.set_xticklabels(sets, fontsize=7.0)
    ax.set_ylabel("Calls carrying ≥1 mechanism flag (%)")
    ax.set_title("Mechanism flags enrich 2–5× for false calls")
    ax.set_ylim(0, 96)
    ax.grid(axis="y")
    ax.legend(frameon=False, loc="upper left", fontsize=7.0)
    panel_label(ax, "a")

    # Panel b: Zanzibar 546 field samples — heterozygous loci distribution (DADA2 vs twain unflagged)
    ax = axes[0, 1]
    d_het = np.array([r["dada_het"] for r in coi_rows])
    t_het = np.array([r["twain_uf_het"] for r in coi_rows])
    bins = np.array([0, 1, 2, 5, 10, 20, 40, 80, 160, 260])
    # Plot empirical CDF of heterozygous loci per sample!
    for arr, lbl, col, ls in [
        (d_het, f"DADA2 pseudo (med {np.median(d_het):.0f}, poly {100*np.mean(d_het>=2):.1f}%)", C["dada_pseudo"], "--"),
        (np.array([r["twain_het"] for r in coi_rows]), f"twain all (med {np.median([r['twain_het'] for r in coi_rows]):.0f}, poly 92.1%)", C["twain_light"], "-."),
        (t_het, f"twain unflagged (med {np.median(t_het):.0f}, poly {100*np.mean(t_het>=2):.1f}%)", C["twain"], "-"),
    ]:
        s_arr = np.sort(arr)
        cdf = np.arange(1, len(s_arr) + 1) / len(s_arr) * 100
        ax.plot(s_arr, cdf, ls=ls, color=col, lw=2.1 if "unflagged" in lbl else 1.7, label=lbl)
    ax.set_xscale("symlog", linthresh=2)
    ax.set_xlabel("Heterozygous loci per Zanzibar field sample (n = 546)")
    ax.set_ylabel("Cumulative fraction of samples (%)")
    ax.set_title("Zanzibar field polyclonality: removing plate leakage")
    ax.set_xlim(-0.2, 220)
    ax.set_ylim(0, 104)
    ax.grid(True)
    ax.legend(frameon=True, facecolor="white", framealpha=0.92, edgecolor="#e2e8f0", loc="lower right", fontsize=6.5)
    ax.text(0.03, 0.96,
            "10,444 DADA2-only field minors:\n• median share = 0.44%\n• 79.3% are major in ≥2 other plate wells",
            transform=ax.transAxes, va="top", fontsize=6.8, color="#1e3a8a",
            bbox=dict(boxstyle="round,pad=0.3", facecolor="#eff6ff", edgecolor="#93c5fd", lw=0.7))
    panel_label(ax, "b")

    # Panel c: Principal drug-resistance loci (distinct ASVs in Zanzibar field samples)
    ax = axes[1, 0]
    genes = ["crt", "mdr1", "csp", "k13", "dhfr", "dhps", "mdr2", "fd"]
    xg = np.arange(len(genes))
    w = 0.35
    d_asv = [res_by_gene[g][0] for g in genes]
    u_asv = [res_by_gene[g][2] for g in genes]
    b1 = ax.bar(xg - w/2, d_asv, w, color=C["dada_pseudo"], label="DADA2 pseudo")
    b2 = ax.bar(xg + w/2, u_asv, w, color=C["twain"], label="twain (unflagged)")
    for bars in (b1, b2):
        for bar in bars:
            h = bar.get_height()
            ax.text(bar.get_x() + bar.get_width()/2, h + 3, f"{h}", ha="center", va="bottom", fontsize=6.5)
    ax.set_xticks(xg)
    ax.set_xticklabels([f"pf{g}" for g in genes], rotation=15)
    ax.set_ylabel("Distinct ASVs across 569 field samples")
    ax.set_title("Cleaner drug-resistance haplotypes (e.g., pfcrt, pfk13)")
    ax.set_ylim(0, 238)
    ax.grid(axis="y")
    ax.legend(frameon=False, loc="upper right")
    panel_label(ax, "c")

    # Panel d: Library QC — fitted N distribution across field, controls, negatives
    ax = axes[1, 1]
    groups = [n_field, n_ctrl, n_neg]
    labels = [f"Field\n(n={len(n_field)})", f"Controls\n(n={len(n_ctrl)})", f"Negatives\n(n={len(n_neg)})"]
    colors = [C["twain"], C["vsearch"], C["seekdeep"]]
    positions = [0, 1, 2]
    rng = np.random.default_rng(7)
    for pos, arr, col in zip(positions, groups, colors):
        a = np.array(arr)
        jitter = rng.normal(0, 0.08, size=len(a))
        ax.scatter(pos + jitter, a, s=11, alpha=0.45, color=col, edgecolors="none", zorder=2)
        q25, q50, q75 = np.percentile(a, [25, 50, 75])
        ax.plot([pos - 0.22, pos + 0.22], [q50, q50], color=C["ink"], lw=2.2, zorder=4)
        ax.plot([pos, pos], [q25, q75], color=C["ink"], lw=1.4, zorder=3)
        ax.text(pos + 0.25, q50, f"med\n{q50:.1f}", va="center", fontsize=6.9, fontweight="bold", color=C["ink"])
    ax.axhline(20, color=C["gray"], ls="--", lw=0.9)
    ax.text(2.48, 17.5, "N = 20 (5% det. limit)", ha="right", va="top", fontsize=6.6, color=C["gray"],
            bbox=dict(boxstyle="round,pad=0.15", facecolor="white", edgecolor="none", alpha=0.85))
    ax.annotate("Contaminated water\nwell (29,080 pairs)", xy=(2.0, 23.3), xytext=(1.15, 130),
                arrowprops=dict(arrowstyle="->", color=C["seekdeep"], lw=0.8), fontsize=6.9, color=C["seekdeep"])
    ax.set_yscale("log")
    ax.set_xticks(positions)
    ax.set_xticklabels(labels)
    ax.set_xlim(-0.5, 2.55)
    ax.set_ylim(1.2, 700)
    ax.set_ylabel("Fitted effective input genomes (N̂)")
    ax.set_title("Per-sample N̂ QC separates field, controls & blanks")
    ax.grid(axis="y")
    panel_label(ax, "d")

    save_fig(fig, "fig6_field_vignette")


# =============================================================================
# TABLES 1 & 2 (Frozen TSV + Markdown tables)
# =============================================================================
def write_tables():
    t1_rows = [
        # Dataset, Role, Platform, Caller, Sensitivity, False_Alleles, Notes
        ("ISGlobal (BOH22+HFS22)", "Train (malaria)", "NextSeq 500", "DADA2 pseudo (1e-120)", "SNP 47/72/82/97% | Indel 66% | Joined 52%", "10.0 med (6.0 >=1%) | Neg: 482", "1/6 joined 3D7 identity"),
        ("ISGlobal (BOH22+HFS22)", "Train (malaria)", "NextSeq 500", "VSEARCH UNOISE3", "SNP 10/23/36/62% | Indel 27% | Joined 0%", "11.0 med (7.0 >=1%) | Neg: 13", "234/430 false are 1-indel"),
        ("ISGlobal (BOH22+HFS22)", "Train (malaria)", "NextSeq 500", "SeekDeep v3.0.1", "SNP 43/71/82/98% | Indel 79% | Joined 0%", "281.0 med (128.0 >=1%) | Neg: 199", "9,065 1-SNP + 869 1-indel"),
        ("ISGlobal (BOH22+HFS22)", "Train (malaria)", "NextSeq 500", "twain (log10p=5.0)", "SNP 44/68/81/99% | Indel 78% | Joined 67%", "16.0 med (max 46) | Neg: 37", "6/6 joined 3D7 identity"),

        ("ENV+SEQ (2/3/7-strain)", "Train (malaria)", "MiSeq", "DADA2 pseudo (1e-120)", "10K 2/5/10%: 89/94/89% | 1K: 50/71/73% | 7S 5%: 78%", "10K: 5.0 novel, 4.0 other | 1K: 4.0 novel, 2.0 other", "Plate oracle; up to 97 blank calls"),
        ("ENV+SEQ (2/3/7-strain)", "Train (malaria)", "MiSeq", "DADA2 pool=false (1e-40)", "10K 2/5/10%: 45/68/57% | 1K: 13/22/29% | 7S 5%: 55%", "10K: 9.0 novel | 1K: 6.0 novel", "No plate oracle"),
        ("ENV+SEQ (2/3/7-strain)", "Train (malaria)", "MiSeq", "VSEARCH UNOISE3", "10K 2/5/10%: 30/45/57% | 1K: 13/36/51% | 7S 5%: 55%", "10K: 3.0 novel | 1K: 5.0 novel", "Collapses <12.5% minors"),
        ("ENV+SEQ (2/3/7-strain)", "Train (malaria)", "MiSeq", "SeekDeep v3.0.1", "10K 2/5/10%: 93/95/82% | 1K: 46/62/70% | 7S 5%: 80%", "10K: 228.0 novel | 1K: 139.0 novel", "No replicates -> 114x false at 10K"),
        ("ENV+SEQ (2/3/7-strain)", "Train (malaria)", "MiSeq", "twain (log10p=5.0)", "10K 2/5/10%: 81/96/90% | 1K: 44/65/71% | 7S 5%: 85%", "10K: 2.0 novel, 0 other | 1K: 15.0 novel, 0 other", "Field DB (no controls); R7 invariant"),

        ("NICD 230131_VH00728", "Hold-out (malaria)", "NextSeq 2000", "DADA2 pseudo (1e-120)", "W2 2% (10/100/1K/10K): 18/86/99/97%", "Mix: 10.5/73/64/43 | Pure 3D7: 31/59/35/60", "Water negs: 373/263/116"),
        ("NICD 230131_VH00728", "Hold-out (malaria)", "NextSeq 2000", "VSEARCH UNOISE3", "W2 2% (10/100/1K/10K): 9/31/28/28%", "Mix: 7.5/6/3/0 | Pure 3D7: 3.5/0.5/1/5", "Water negs: 251/99/11"),
        ("NICD 230131_VH00728", "Hold-out (malaria)", "NextSeq 2000", "SeekDeep v3.0.1", "W2 2% (10/100/1K/10K): 11/84/99/99%", "Mix: 85.5/275/47.5/39.5 | Pure 3D7: 271/314/35/27", "Water negs: 273/190/83"),
        ("NICD 230131_VH00728", "Hold-out (malaria)", "NextSeq 2000", "twain (log10p=5.0)", "W2 2% (10/100/1K/10K): 16/74/95/97%", "Mix: 14.5/3/1/3 | Pure 3D7: 12/7/1/0", "14-92x fewer false; untuned"),

        ("AAD1017ZANZ (653 samp)", "Hold-out (field plate)", "NovaSeq/NextSeq", "DADA2 pseudo (1e-120)", "100/µL: 15/22/43/63% | 1K/µL: 68/76/94/97%", "Novel 6/14/10 | Other 3/4/5 | Neg: 844", "Field poly 96.0%, med 15 het loci"),
        ("AAD1017ZANZ (653 samp)", "Hold-out (field plate)", "NovaSeq/NextSeq", "twain (log10p=5.0)", "100/µL: 13/22/44/62% | 1K/µL: 63/76/93/98%", "Novel 2/9/10 | Other 0/1/0 | Neg: 464", "Field poly 84.4% uf, med 4 het loci"),

        ("Karstens SRP155048", "Cross-domain (16S)", "MiSeq", "DADA2 pool=false / pseudo", "9/9 D0-D6 (8/9 D7 pf; 9/9 ps); Blank 3/9 / 5/9", "Non-Zymo D0-D3: 8/14/106/158 (pf) | 24/41/188/190 (ps)", "834.4s wall time (6 cores)"),
        ("Karstens SRP155048", "Cross-domain (16S)", "MiSeq", "VSEARCH UNOISE3", "9/9 D0-D6 (8/9 D7); Blank 3/9", "Non-Zymo D0-D3: 15/16/261/332 | Blank: 1,228", "11.3s wall time"),
        ("Karstens SRP155048", "Cross-domain (16S)", "MiSeq", "twain (unflagged, 0.1%)", "9/9 D0-D7, 8/9 D8; Blank 1/9", "Non-Zymo D0-D3: 0/0/0/2 | Blank: 79", "1.96s wall; blind N 796->31.7"),

        ("HIV-1 5VM SRR961514", "Cross-domain (viral)", "MiSeq", "DADA2 pool=false / pseudo", "142/155 full; 137-141/155 sub-1k (+10 stock)", "11 non-ref (10 stock + 1 FP)", "31 conserved 170-230bp windows"),
        ("HIV-1 5VM SRR961514", "Cross-domain (viral)", "MiSeq", "VSEARCH UNOISE3", "144/155 full; 144-145/155 sub-1k", "30 non-ref (10 stock + 20 FP)", "4.8s wall time"),
        ("HIV-1 5VM SRR961514", "Cross-domain (viral)", "MiSeq", "twain (unflagged)", "143/155 full (144 all); 141-143/155 sub-1k", "29 non-ref uf (77/106 flagged chimera/lc)", "0.20s wall, 61 MB RSS"),

        ("Callahan 2016 Balanced", "Cross-domain (16S)", "MiSeq", "DADA2 1.28", "55/57 strains (57 Ref, 29 Exact)", "1 OneOff, 0 Other (3 reads)", "Single-sample 493k pairs"),
        ("Callahan 2016 Balanced", "Cross-domain (16S)", "MiSeq", "twain mr3 (!chim / uf)", "55/57 strains (55 Ref, 34 Exact; 53/57 uf)", "2 OneOff, 3 Other (1+2 uf, 9 reads)", "Full NCBI BLAST: +5 Exact; 25.4s"),
        ("Callahan 2016 Extreme", "Cross-domain (16S)", "MiSeq", "DADA2 1.28", "21/27 strains (4/10 at 1e-5)", "0 OneOff, 0 Other", "Single-sample 1.18M pairs"),
        ("Callahan 2016 Extreme", "Cross-domain (16S)", "MiSeq", "twain mr2 / mr3 (!chim&!lc)", "25/27 mr2 (8/10 at 1e-5) | 22/27 mr3 (5/10)", "mr3 uf: 10 OneOff, 6 Other (0.044% reads)", "Boundary: 1-sample, --min-share 0"),
    ]
    with open(os.path.join(TAB_DIR, "table1_benchmarks.tsv"), "w", newline="") as fh:
        w = csv.writer(fh, delimiter="\t")
        w.writerow(["Dataset", "Role", "Platform", "Caller", "Sensitivity", "False_Alleles", "Notes"])
        w.writerows(t1_rows)

    t2_rows = [
        ("SEQ_051520_SA (80 samples, MiSeq)", "DADA2 1.28 (v1.0 container)", "16 CPUs (CoreHPC)", "3m 00s (call)", "28 GB (11 GB @ 6c)", "3/17,158 macOS vs Linux diffs"),
        ("SEQ_051520_SA (80 samples, MiSeq)", "VSEARCH UNOISE3", "6 CPUs (Mac)", "2m 03s", "<1 GB", "Deterministic"),
        ("SEQ_051520_SA (80 samples, MiSeq)", "SeekDeep v3.0.1 (Apptainer)", "32 CPUs (CoreHPC)", "25m 05s", "6.0 GB", "Deterministic"),
        ("SEQ_051520_SA (80 samples, MiSeq)", "twain (fused demux->L1 + call + ann)", "6 CPUs (Mac)", "46.8s L1 + 6.7s call (3.7s cal)", "1.43 GB (L1) / 648 MB (call)", "49 MB L1; R7 & cross-OS identical"),

        ("AE_RND3 (192 samples, NovaSeq)", "twain (fused demux->L1 + db-build)", "6 CPUs (Mac)", "3m 57s L1 + 0.77s db", "1.09 GB (L1) / 119 MB (db)", "81 MB L1; sample.parquet funnel"),

        ("NICD 230131_VH00728 (84 samp, NextSeq 2000)", "VSEARCH UNOISE3", "16 CPUs (CoreHPC)", "5m 00s", "4.0 GB", "Deterministic"),
        ("NICD 230131_VH00728 (84 samp, NextSeq 2000)", "SeekDeep v3.0.1 (Apptainer)", "32 CPUs (CoreHPC)", "1h 38m", "7.6 GB", "Deterministic"),
        ("NICD 230131_VH00728 (84 samp, NextSeq 2000)", "twain call --from-level1", "6 CPUs (Mac)", "56.4s direct / 28.7s --cal", "2.44 GB / 2.28 GB", "278 MB L1; bit-for-bit R7 identical"),

        ("AAD1017ZANZ (653 samples, field plate)", "twain call --from-level1 + db", "6 CPUs (Mac)", "51.6s direct / 27.1s --cal", "1.14 GB / 1.02 GB", "269 MB L1; 11.7x < prior RSS; 3.2s db"),
        ("Karstens SRP155048 (10 samples, 16S)", "DADA2 1.28 (pool=F + pseudo)", "6 CPUs (Mac)", "13m 54s (834s)", "—", "—"),
        ("Karstens SRP155048 (10 samples, 16S)", "VSEARCH UNOISE3", "6 CPUs (Mac)", "11.3s", "<1 GB", "—"),
        ("Karstens SRP155048 (10 samples, 16S)", "twain call --model (0.1%)", "6 CPUs (Mac)", "1.96s", "3.14 GB", "425x faster than DADA2; deterministic"),
        ("HIV-1 5VM SRR961514 (31 loci x 6)", "twain call --model", "6 CPUs (Mac)", "0.20s", "60.7 MB", "Bit-for-bit deterministic"),
    ]
    with open(os.path.join(TAB_DIR, "table2_performance.tsv"), "w", newline="") as fh:
        w = csv.writer(fh, delimiter="\t")
        w.writerow(["Run", "Tool", "Hardware", "Wall_Time", "Peak_RSS", "Determinism_Notes"])
        w.writerows(t2_rows)
    print(f"Wrote Table 1 ({len(t1_rows)} rows) and Table 2 ({len(t2_rows)} rows) to {TAB_DIR}")


if __name__ == "__main__":
    make_fig1()
    make_fig2()
    make_fig3()
    make_fig4()
    make_fig5()
    make_fig6()
    write_tables()

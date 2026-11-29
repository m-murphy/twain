#!/usr/bin/env python3
"""Figures for the lab-meeting slides on minority-clone recovery (writes PNGs + numbers.json)."""
import json
import re
import subprocess
from collections import defaultdict

import matplotlib

matplotlib.use("Agg")
import matplotlib.pyplot as plt

B = "/Users/mmurphy/data/mad4hatter_bench"
D = f"{B}/pairs"
OUT = f"{B}/slides"
exec(open(f"{D}/score_pairs.py").read().split("def main(floors):")[0])  # load(), floored()

SETTINGS = {
    "shared-pseudo-1e-120": ("Current default\n(shared run, pseudo-pooling)", "#2a78d6"),
    "isolated-catalog": ("Each sample alone\n+ catalog priors", "#eb6834"),
    "isolated-nopriors": ("Each sample alone,\nno priors", "#8a8985"),
}
FRACS = [0.005, 0.01, 0.02, 0.05, 0.1, 0.2]
INK, MUTED, GRID = "#0b0b0b", "#52514e", "#e4e3df"
plt.rcParams.update({
    "font.family": "Helvetica Neue", "font.size": 13, "axes.edgecolor": MUTED, "axes.labelcolor": INK,
    "xtick.color": MUTED, "ytick.color": MUTED, "axes.spines.top": False, "axes.spines.right": False,
    "axes.grid": True, "grid.color": GRID, "grid.linewidth": 0.8, "axes.axisbelow": True,
    "figure.dpi": 160, "savefig.bbox": "tight", "legend.frameon": False,
})

truth = load(f"{B}/runs/AE_RND3/rewrite/results/allele_data.txt")
catalog = load(f"{D}/catalog/run/allele_data.txt")
in_catalog = {(t, a) for loci in catalog.values() for t, v in loci.items() for a in v}
pairs = [l.split("\t")[:3] for l in open(f"{D}/pairs.tsv").read().splitlines() if l.strip()]
info = {}
for pair, major, minor in pairs:
    ta = {t: next(iter(v)) for t, v in truth[major].items() if len(v) == 1}
    tb = {t: next(iter(v)) for t, v in truth[minor].items() if len(v) == 1}
    use = set(ta) & set(tb)
    inf = [t for t in use if ta[t] != tb[t]]
    info[pair] = (ta, tb, use, inf, {t for t in inf if (t, tb[t]) in in_catalog})
runs = {(p, s): load(f"{D}/{p}/runs/{s}/allele_data.txt") for p in info for s in SETTINGS}
name_re = re.compile(r"MIX-(\w+)-f([0-9.]+)-d(\d+)-rep(\d+)$")
mean = lambda xs: sum(xs) / len(xs) if xs else float("nan")


def mixtures(pair, setting):
    for s, loci in runs[(pair, setting)].items():
        m = name_re.search(s)
        if m:
            yield float(m.group(2)), ("low" if int(m.group(3)) <= 50000 else "high"), loci


def score(floor):
    sens, fp = defaultdict(list), defaultdict(list)
    for setting in SETTINGS:
        for pair, (ta, tb, use, inf, cov) in info.items():
            for f, grp, loci in mixtures(pair, setting):
                kept = {t: floored(v, floor) for t, v in loci.items()}
                hit = {t: tb[t] in kept.get(t, {}) for t in inf}
                sens[(setting, f, grp, "all")].append(mean(list(hit.values())))
                sens[(setting, f, grp, "cov")].append(mean([hit[t] for t in cov]))
                priv = set(inf) - cov
                if priv:
                    sens[(setting, f, grp, "priv")].append(mean([hit[t] for t in priv]))
                fp[(setting, grp)].append(sum(1 for t in use for a in kept.get(t, {}) if a not in (ta[t], tb[t])))
    return sens, fp


nums = {}
sens0, fp0 = score(0)
sens5, fp5 = score(0.005)
sens25, fp25 = score(0.0025)
pct = lambda xs: [100 * x for x in xs]
xt = [0.5, 1, 2, 5, 10, 20]


def frac_axis(ax):
    ax.set_xscale("log")
    ax.set_xticks(xt, [f"{x:g}%" for x in xt])
    ax.minorticks_off()
    ax.set_ylim(0, 100)
    ax.set_xlabel("Minor clone share of reads")


# 1. Sensitivity vs minor fraction, two depths
fig, axes = plt.subplots(1, 2, figsize=(12, 4.6), sharey=True)
for ax, grp, title in zip(axes, ("low", "high"), ("50k read pairs per sample", "150k–250k read pairs per sample")):
    for setting, (label, color) in SETTINGS.items():
        ys = pct([mean(sens0[(setting, f, grp, "all")]) for f in FRACS])
        ax.plot(xt, ys, "-o", color=color, lw=2, ms=7, label=label)
        nums[f"sens_{setting}_{grp}"] = ys
    ax.set_title(title, loc="left", color=INK, fontsize=14)
    frac_axis(ax)
axes[0].set_ylabel("Minor-clone alleles recovered (%)")
fig.legend(*axes[0].get_legend_handles_labels(), loc="lower center", ncol=3, fontsize=11, bbox_to_anchor=(0.5, -0.13))
fig.savefig(f"{OUT}/fig1_sensitivity.png")
plt.close(fig)

# 2. Catalog-covered vs private (high depth shows private better; use both depths pooled per group)
n_priv = sum(len(set(inf) - cov) for _, _, _, inf, cov in info.values())
n_cov = sum(len(cov) for _, _, _, _, cov in info.values())
fig, axes = plt.subplots(1, 2, figsize=(12, 4.6), sharey=True)
for ax, kind, title in zip(axes, ("cov", "priv"), (f"Minor allele seen in catalog (n = {n_cov})",
                                                   f"Minor allele private to the clone (n = {n_priv})")):
    for setting, (label, color) in SETTINGS.items():
        ys = pct([mean(sens0[(setting, f, "high", kind)]) for f in FRACS])
        ax.plot(xt, ys, "-o", color=color, lw=2, ms=7, label=label)
        nums[f"{kind}_{setting}_high"] = ys
    ax.set_title(title, loc="left", color=INK, fontsize=14)
    frac_axis(ax)
axes[0].set_ylabel("Recovered (%), 150k–250k pairs")
fig.legend(*axes[0].get_legend_handles_labels(), loc="lower center", ncol=3, fontsize=11, bbox_to_anchor=(0.5, -0.13))
fig.savefig(f"{OUT}/fig2_catalog_private.png")
plt.close(fig)

# 3. False alleles per mixture vs floor, and sensitivity cost at low fractions
fig, axes = plt.subplots(1, 2, figsize=(12, 4.6))
floors = [("none", fp0, sens0), ("0.25%", fp25, sens25), ("0.5%", fp5, sens5)]
w = 0.26
for i, (setting, (label, color)) in enumerate(SETTINGS.items()):
    ys = [mean(fp[(setting, "high")]) for _, fp, _ in floors]
    bars = axes[0].bar([x + (i - 1) * w for x in range(3)], ys, w - 0.03, color=color, label=label)
    axes[0].bar_label(bars, fmt="%.1f", fontsize=10, color=MUTED, padding=2)
    nums[f"fp_{setting}_high"] = ys
axes[0].set_xticks(range(3), [f for f, _, _ in floors])
axes[0].set_xlabel("Minimum share of the locus (floor)")
axes[0].set_ylabel("False alleles per mixture")
axes[0].set_title("False alleles, 150k–250k pairs", loc="left", color=INK, fontsize=14)
axes[0].grid(axis="x", visible=False)
axes[0].legend(fontsize=10, loc="upper right")
for (fl, _, sens), ls in zip(floors, ("-", "--", ":")):
    ys = pct([mean(sens[("isolated-catalog", f, "high", "all")]) for f in FRACS])
    axes[1].plot(xt, ys, ls, marker="o", color="#eb6834", lw=2, ms=6, label=f"floor {fl}")
frac_axis(axes[1])
axes[1].set_ylabel("Recovered (%)")
axes[1].set_title("Cost of the floor (catalog priors, 150k–250k)", loc="left", color=INK, fontsize=14)
axes[1].legend(fontsize=11, loc="lower right")
fig.savefig(f"{OUT}/fig3_floor.png")
plt.close(fig)

# 4. Sensitivity at 20% minor by locus depth (50k)
bins = [(0, 50, "<50"), (50, 100, "50–100"), (100, 200, "100–200"), (200, 500, "200–500"), (500, 10**9, "500+")]
fig, ax = plt.subplots(figsize=(10, 4.6))
for i, setting in enumerate(["shared-pseudo-1e-120", "isolated-catalog"]):
    label, color = SETTINGS[setting]
    rows = []
    for pair, (ta, tb, use, inf, cov) in info.items():
        for f, grp, loci in mixtures(pair, setting):
            if f == 0.2 and grp == "low":
                rows += [(sum(loci.get(t, {}).values()), tb[t] in loci.get(t, {})) for t in inf]
    ys = [100 * mean([h for n, h in rows if lo <= n < hi]) for lo, hi, _ in bins]
    nums[f"depth_{setting}"] = ys
    bars = ax.bar([x + (i - 0.5) * 0.38 for x in range(len(bins))], ys, 0.36, color=color, label=label.replace("\n", " "))
    ax.bar_label(bars, fmt="%.0f", fontsize=10, color=MUTED, padding=2)
ax.set_xticks(range(len(bins)), [b[2] for b in bins])
ax.set_xlabel("Reads at the locus in the mixture")
ax.set_ylabel("Minor alleles recovered (%)")
ax.set_ylim(0, 105)
ax.grid(axis="x", visible=False)
ax.set_title("20% minor clone, 50k pairs: losses are at weakly amplifying loci", loc="left", color=INK, fontsize=14)
ax.legend(fontsize=11, loc="lower center", ncol=2, bbox_to_anchor=(0.5, -0.32))
fig.savefig(f"{OUT}/fig4_depth.png")
plt.close(fig)

# 5. Miss rate by A-B distance (20% minor, 50k)
def dist(a, b):
    if len(a) != len(b):
        return "≥3 / indel"
    d = sum(x != y for x, y in zip(a, b))
    return "1" if d == 1 else "2" if d == 2 else "≥3 / indel"

cats = ["1", "2", "≥3 / indel"]
fig, ax = plt.subplots(figsize=(7.5, 4.4))
for i, setting in enumerate(["shared-pseudo-1e-120", "isolated-catalog"]):
    label, color = SETTINGS[setting]
    miss = defaultdict(list)
    for pair, (ta, tb, use, inf, cov) in info.items():
        for f, grp, loci in mixtures(pair, setting):
            if f == 0.2 and grp == "low":
                for t in inf:
                    miss[dist(ta[t], tb[t])].append(tb[t] not in loci.get(t, {}))
    ys = [100 * mean(miss[c]) for c in cats]
    nums[f"dist_{setting}"] = ys
    bars = ax.bar([x + (i - 0.5) * 0.38 for x in range(3)], ys, 0.36, color=color, label=label.replace("\n", " "))
    ax.bar_label(bars, fmt="%.0f%%", fontsize=10, color=MUTED, padding=2)
ax.set_xticks(range(3), cats)
ax.set_xlabel("Differences between the two clones' alleles")
ax.set_ylabel("Minor alleles missed (%)")
ax.set_ylim(0, 50)
ax.grid(axis="x", visible=False)
ax.legend(fontsize=10, loc="lower center", ncol=1, bbox_to_anchor=(0.5, -0.42))
fig.savefig(f"{OUT}/fig5_distance.png")
plt.close(fig)

# per-pair spread and loci never recovered in shared runs
nums["per_pair_2pct_low"] = {s: {p: round(100 * mean([mean([tb[t] in l.get(t, {}) for t in inf])
                                                       for f, g, l in mixtures(p, s) if f == 0.02 and g == "low"]))
                                 for p, (ta, tb, use, inf, cov) in info.items()} for s in SETTINGS}
nums["n_informative"] = {p: len(v[3]) for p, v in info.items()}
nums["bimeras"] = {p: subprocess.run(["grep", "-h", "Identified", f"{D}/{p}/runs/shared-pseudo-1e-120/dada.log"],
                                     capture_output=True, text=True).stdout.strip() for p in info}
json.dump(nums, open(f"{OUT}/numbers.json", "w"), indent=1, ensure_ascii=False)
print(json.dumps(nums, indent=1, ensure_ascii=False))

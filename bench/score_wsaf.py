#!/usr/bin/env python3
"""Within-sample allele frequency (WSAF) & precision benchmark reproducing:
  - MAD4HatTeR paper (Aranda-Diaz et al. 2025, PMC11953298) Fig. 4E & FP thresholds (>0.75%, >2%, >5%)
  - Heterozygome paper (Tessema et al. 2022, PMC8974853) Fig. 3D (expected vs observed WSAF by density)

Evaluates DADA2 1.28 vs twain on coded lab mixtures already on disk in ~/data/mad4hatter_bench:
  1. ENV_MixtureCTRL + SEQ_051520_SA (1,000 & 10,000 parasites/uL; 2-, 3-, 7-strain mixtures)
  2. AAD1017ZANZ hold-out field plate (10, 100, 1,000 parasites/uL; coded mixtures)
"""
import csv
import math
import os
import re
import sys
from collections import defaultdict
from statistics import mean, median

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "envmix"))
import score_envmix as E  # noqa: E402

B = os.path.expanduser("~/data/mad4hatter_bench")
ENV_NAME = re.compile(r"((?:DS|TS|QS|7S)\d)-((?:DC|TC|QC|7C)\d+)-(\d+)-parasitedensity")
AAD_NAME = re.compile(r"((?:DS|TS|QS|7S)\d)-((?:DC|TC|QC|7C)\d+)_(\d+K?)_")
DENS_NORM = {"10": 10, "100": 100, "1K": 1000, "1000": 1000, "10K": 10000, "10000": 10000}


def corr_stats(xs, ys):
    """Return (n, R2, pearson_r, mae_pp, med_bias_pp) for expected xs and observed ys in [0, 100]."""
    n = len(xs)
    if n < 2:
        return (n, float("nan"), float("nan"), float("nan"), float("nan"))
    mx, my = sum(xs) / n, sum(ys) / n
    sxx = sum((x - mx) ** 2 for x in xs)
    syy = sum((y - my) ** 2 for y in ys)
    sxy = sum((x - mx) * (y - my) for x, y in zip(xs, ys))
    r = sxy / math.sqrt(sxx * syy) if sxx > 0 and syy > 0 else float("nan")
    # Coefficient of determination around y = x (and Pearson r^2)
    r2 = r * r if not math.isnan(r) else float("nan")
    mae = sum(abs(y - x) for x, y in zip(xs, ys)) / n
    bias = median([y - x for x, y in zip(xs, ys)])
    return (n, r2, r, mae, bias)


def load_run_calls(path, masks):
    d = defaultdict(lambda: defaultdict(lambda: defaultdict(int)))
    with open(path) as fh:
        for r in csv.DictReader(fh, delimiter="\t"):
            loc = r["target_name"]
            if loc not in masks:
                continue
            o, _ = E.ops(r["pseudocigar_unmasked"])
            d[r["sample_name"]][loc][E.unmasked(o, masks[loc])] += int(r["reads"])
    return d


def qc_env_samples(calls_ref, truth, strains, pcts):
    """Same QC rule as score_envmix.py (evaluation.md rule 4): decided once on DADA2 default."""
    keep = set()
    for s, loci in calls_ref.items():
        m = ENV_NAME.search(s)
        if not m:
            continue
        mix, comp, _ = m.groups()
        if mix not in strains or comp not in pcts or len(strains[mix]) != len(pcts[comp]):
            continue
        if sum(sum(al.values()) for al in loci.values()) < E.MIN_READS:
            continue
        mixture = dict(zip(strains[mix], pcts[comp]))
        devs = []
        for st, pc in mixture.items():
            obs = []
            for loc, bs in truth.items():
                if not all(x in bs for x in mixture):
                    continue
                if sum(1 for x in mixture if bs[x] == bs[st]) != 1:
                    continue
                al = loci.get(loc, {})
                tot = sum(al.values())
                if tot >= 20:
                    obs.append(100.0 * al.get(bs[st], 0) / tot)
            if obs:
                devs.append(abs(median(obs) - pc))
        if devs and max(devs) <= E.MAX_DEV:
            keep.add(s)
    return keep


def eval_suite(suite_name, sample_calls_by_method, name_re, truth, strains, pcts, keep_set=None):
    print(f"\n{'=' * 96}")
    print(f"SUITE: {suite_name}")
    print(f"{'=' * 96}")

    # Decide included (sample, locus) pairs ONCE on the first method (DADA2 default, tot >= 100)
    # so every caller is evaluated on the exact same set of loci (evaluation.md rule 4).
    ref_calls = next(iter(sample_calls_by_method.values()))
    valid_loci = defaultdict(set)  # sample -> set of loci with ref tot >= 100
    for s, loci in ref_calls.items():
        if keep_set is not None and s not in keep_set:
            continue
        if "_or_" in s or not name_re.search(s):
            continue
        for loc, al in loci.items():
            if sum(al.values()) >= 100:
                valid_loci[s].add(loc)

    # Collect per-method stats stratified by density
    by_method_dens = {}
    for mname, calls in sample_calls_by_method.items():
        stats = defaultdict(lambda: {
            "all_x": [], "all_y": [],
            "det_x": [], "det_y": [],
            "det_nofp_x": [], "det_nofp_y": [],
            "samp_x": [], "samp_y": [],
            "minor_all_x": [], "minor_all_y": [],
            "minor_det_x": [], "minor_det_y": [],
            "fp_075": [], "fp_2": [], "fp_5": [],
            "fp_share": [],
            "n_samples": 0,
        })
        for s, vlocs in valid_loci.items():
            if s not in calls:
                continue
            m = name_re.search(s)
            mix, comp, dens_s = m.groups()
            if mix not in strains or comp not in pcts or len(strains[mix]) != len(pcts[comp]):
                continue
            dens = DENS_NORM[dens_s]
            st_d = stats[dens]
            st_d["n_samples"] += 1
            mixture = dict(zip(strains[mix], pcts[comp]))
            loci = calls[s]

            fp075 = fp2 = fp5 = 0
            by_exp_sample = defaultdict(list)  # exp_pc -> list of obs_nofp across loci in sample
            for loc in vlocs:
                bs = truth.get(loc)
                if not bs or not all(st in bs for st in mixture):
                    continue
                exp = defaultdict(float)
                for st, pc in mixture.items():
                    exp[bs[st]] += pc
                al = loci.get(loc, {})
                tot = sum(al.values())
                if tot == 0:
                    continue
                fp_reads = 0
                for a, rd in al.items():
                    if a not in exp:
                        fp_reads += rd
                        wsaf = 100.0 * rd / tot
                        if wsaf >= 0.75:
                            fp075 += 1
                        if wsaf >= 2.0:
                            fp2 += 1
                        if wsaf >= 5.0:
                            fp5 += 1
                st_d["fp_share"].append(100.0 * fp_reads / tot)
                tot_nofp = tot - fp_reads

                if len(exp) < 2:
                    continue
                for a, exp_pc in exp.items():
                    rd = al.get(a, 0)
                    obs_raw = 100.0 * rd / tot
                    obs_nofp = (100.0 * rd / tot_nofp) if tot_nofp > 0 else 0.0
                    st_d["all_x"].append(exp_pc)
                    st_d["all_y"].append(obs_raw)
                    if exp_pc <= 20.0:
                        st_d["minor_all_x"].append(exp_pc)
                        st_d["minor_all_y"].append(obs_raw)
                    if rd > 0:
                        st_d["det_x"].append(exp_pc)
                        st_d["det_y"].append(obs_raw)
                        st_d["det_nofp_x"].append(exp_pc)
                        st_d["det_nofp_y"].append(obs_nofp)
                        by_exp_sample[exp_pc].append(obs_nofp)
                        if exp_pc <= 20.0:
                            st_d["minor_det_x"].append(exp_pc)
                            st_d["minor_det_y"].append(obs_raw)
            for exp_pc, vals in by_exp_sample.items():
                st_d["samp_x"].append(exp_pc)
                st_d["samp_y"].append(median(vals))
            st_d["fp_075"].append(fp075)
            st_d["fp_2"].append(fp2)
            st_d["fp_5"].append(fp5)
        by_method_dens[mname] = stats

    densities = sorted({d for st in by_method_dens.values() for d in st.keys()})
    for dens in densities:
        print(f"\n--- Density: {dens:,} parasites/uL ---")
        print(f"{'Method':28s} | {'N':>3s} | {'Locus R2 (det,noFP)':>19s} | {'All R2 (miss=0)':>15s} | {'Sample Med R2':>13s} | {'Minor≤20% det/all':>17s} | {'Minor bias':>10s} | {'FP ≥0.75 / ≥2 / ≥5% (med/mean)':>30s}")
        print("-" * 160)
        for mname, stats in by_method_dens.items():
            d = stats[dens]
            _, r2_4e, _, mae_4e, _ = corr_stats(d["det_nofp_x"], d["det_nofp_y"])
            n_all, r2_all, _, mae_all, _ = corr_stats(d["all_x"], d["all_y"])
            _, r2_samp, _, mae_samp, _ = corr_stats(d["samp_x"], d["samp_y"])
            n_md, _, _, mae_md, bias_md = corr_stats(d["minor_det_x"], d["minor_det_y"])
            n_ma = len(d["minor_all_x"])
            det_pct = 100.0 * n_md / n_ma if n_ma else 0.0
            fp_str = (f"{median(d['fp_075']):.0f}/{mean(d['fp_075']):.1f} | "
                      f"{median(d['fp_2']):.0f}/{mean(d['fp_2']):.1f} | "
                      f"{median(d['fp_5']):.0f}/{mean(d['fp_5']):.1f}")
            print(f"{mname:28s} | {d['n_samples']:3d} | "
                  f"R2={r2_4e:.4f} (MAE {mae_4e:4.2f}) | "
                  f"R2={r2_all:.4f} ({n_all:5d}) | "
                  f"R2={r2_samp:.4f} ({mae_samp:4.2f}) | "
                  f"{det_pct:5.1f}% (MAE {mae_md:4.2f}) | "
                  f"{bias_md:+6.2f}pp  | {fp_str}")

    # Direct head-to-head shared-allele bias: twain vs DADA2 default on exact same (sample, locus, allele)
    mnames = list(sample_calls_by_method.keys())
    if len(mnames) >= 2:
        ref_m = mnames[0]
        tp_m = mnames[-1]
        diffs = []
        diffs_minor = []
        ref_c = sample_calls_by_method[ref_m]
        tp_c = sample_calls_by_method[tp_m]
        for s in ref_c:
            if keep_set is not None and s not in keep_set:
                continue
            if "_or_" in s or not name_re.search(s) or s not in tp_c:
                continue
            m = name_re.search(s)
            mix, comp, _ = m.groups()
            if mix not in strains or comp not in pcts or len(strains[mix]) != len(pcts[comp]):
                continue
            mixture = dict(zip(strains[mix], pcts[comp]))
            for loc, bs in truth.items():
                if not all(st in bs for st in mixture):
                    continue
                exp = defaultdict(float)
                for st, pc in mixture.items():
                    exp[bs[st]] += pc
                if len(exp) < 2:
                    continue
                al1, al2 = ref_c[s].get(loc, {}), tp_c[s].get(loc, {})
                t1, t2 = sum(al1.values()), sum(al2.values())
                if t1 < 100 or t2 < 100:
                    continue
                for a, exp_pc in exp.items():
                    r1, r2 = al1.get(a, 0), al2.get(a, 0)
                    if r1 > 0 and r2 > 0:
                        d_pp = 100.0 * r2 / t2 - 100.0 * r1 / t1
                        diffs.append(d_pp)
                        if exp_pc <= 20.0:
                            diffs_minor.append(d_pp)
        if diffs:
            print(f"\n  Head-to-head WSAF delta ({tp_m} minus {ref_m}) on {len(diffs):,} shared true calls:")
            print(f"    All alleles:       median={median(diffs):+.3f} pp, mean={mean(diffs):+.3f} pp, MAE={mean(abs(x) for x in diffs):.3f} pp")
            if diffs_minor:
                print(f"    Minors (<=20%):    median={median(diffs_minor):+.3f} pp, mean={mean(diffs_minor):+.3f} pp, MAE={mean(abs(x) for x in diffs_minor):.3f} pp")


def main():
    truth, masks = E.load_truth()
    strains, pcts = E.load_key()

    # 1. ENV_MixtureCTRL + SEQ_051520_SA
    env_methods = {}
    for mname, lab in [
        ("DADA2 default (pseudo)", "rewrite"),
        ("DADA2 pool=false 1e-40", "pool-false-omega40"),
        ("twain (tp-p3)", "tp-p3"),
    ]:
        merged = {}
        for run in ["ENV_MixtureCTRL", "SEQ_051520_SA"]:
            p = f"{B}/runs/envmix/fastq/{run}/{lab}/results/allele_data.txt"
            for s, loci in load_run_calls(p, masks).items():
                merged[f"{run}:{s}"] = loci
        env_methods[mname] = merged
    keep_env = qc_env_samples(env_methods["DADA2 default (pseudo)"], truth, strains, pcts)
    eval_suite("ENV_MixtureCTRL + SEQ_051520_SA (MiSeq, 2/3/7-strain, D1 truth)", env_methods, ENV_NAME, truth, strains, pcts, keep_env)

    # 2. AAD1017ZANZ hold-out field plate
    aad_methods = {}
    for mname, lab in [
        ("DADA2 default (pseudo)", "dada2-default"),
        ("twain (tp-p3)", "tp-p3"),
    ]:
        p = f"{B}/runs/aad/AAD1017ZANZ/{lab}/results/allele_data.txt"
        aad_methods[mname] = load_run_calls(p, masks)
    eval_suite("AAD1017ZANZ Hold-Out Field Plate (67 coded mixtures, 10–1,000/uL, D1 truth)", aad_methods, AAD_NAME, truth, strains, pcts)


if __name__ == "__main__":
    main()

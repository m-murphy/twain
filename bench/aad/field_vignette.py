#!/usr/bin/env python3
"""Zanzibar field-plate (AAD1017ZANZ) epidemiological & QC vignette.

Compares DADA2 default (pseudo-pooling) vs twain (all calls, and unflagged calls)
across the ~559 Zanzibar / South Africa field samples on AAD1017ZANZ (held-out run):
  1. Per-sample COI / polyclonality metrics & discordant-sample anatomy
  2. Mechanism flag & contamination audit across field vs control vs negative samples
  3. Library QC diagnostic from samples.tsv (fitted N, detection_share, damage, bottlenecks)
  4. Principal drug-resistance locus comparison (k13, crt, mdr1, dhfr, dhps)

Writes summary TSVs to ~/data/mad4hatter_bench/aad_vignette/ for Figure 6.
"""
import csv
import os
import re
import sys
from collections import Counter, defaultdict
from statistics import mean, median

B = os.path.expanduser("~/data/mad4hatter_bench")
AAD = os.path.join(B, "runs/aad/AAD1017ZANZ")
OUT = os.path.join(B, "aad_vignette")
PANEL = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "panel")

NEG_RE = re.compile(r"neg|blank|water|ntc", re.I)
FIELD_PREFIXES = ("ZANZ22", "SOUTHAFRICA22")


def read_tsv(path):
    with open(path) as fh:
        return list(csv.DictReader((l for l in fh if not l.startswith("#")), delimiter="\t"))


def classify_sample(name):
    if NEG_RE.search(name):
        return "negative"
    if name.startswith(FIELD_PREFIXES):
        return "field"
    return "control"


def load_resistance_targets(observed_targets):
    """Map observed amplicon target names (Pf3D7_XX_v3-START-END*) to principal resistance genes."""
    markers = []
    with open(os.path.join(PANEL, "principal_resistance_marker_info_table.tsv")) as fh:
        for r in csv.DictReader(fh, delimiter="\t"):
            markers.append((r["chrom"], int(r["start"]), int(r["stop"]), r["gene"], r["aa_position"]))

    target_genes = defaultdict(set)
    for t in observed_targets:
        m = re.match(r"^(Pf3D7_\d+_v3)-(\d+)-(\d+)", t)
        if not m:
            continue
        chrom, s, e = m.group(1), int(m.group(2)), int(m.group(3))
        for mc, ms, me, gene, aa in markers:
            if mc == chrom and ms <= e and me >= s:
                target_genes[t].add(gene)
    return {t: sorted(gs) for t, gs in target_genes.items()}


def coi_metrics(sample_loci):
    """Return (loci_called, het_loci, max_alleles, second_max_alleles, total_calls)."""
    counts = sorted((len(al) for al in sample_loci.values() if al), reverse=True)
    if not counts:
        return (0, 0, 0, 0, 0)
    het = sum(1 for c in counts if c > 1)
    max_a = counts[0]
    sec_a = counts[1] if len(counts) > 1 else counts[0]
    return (len(counts), het, max_a, sec_a, sum(counts))


def main():
    os.makedirs(OUT, exist_ok=True)
    dada_path = os.path.join(AAD, "dada2-default/results/allele_data.txt")
    tp_dir = os.path.expanduser(sys.argv[1]) if len(sys.argv) > 1 else os.path.join(AAD, "tp-p3/results")
    tp_allele_path = os.path.join(tp_dir, "allele_data.txt")
    tp_calls_path = os.path.join(tp_dir, "calls.tsv")
    tp_samples_path = os.path.join(tp_dir, "samples.tsv")
    tp_contam_path = os.path.join(tp_dir, "contamination.tsv")

    print("Loading DADA2 default allele_data.txt ...", flush=True)
    dada_rows = read_tsv(dada_path)
    print("Loading twain (tp-p3) allele_data.txt, calls.tsv, samples.tsv, contamination.tsv ...", flush=True)
    tp_rows = read_tsv(tp_allele_path)
    tp_calls = read_tsv(tp_calls_path)
    tp_samples = read_tsv(tp_samples_path)
    tp_contam = read_tsv(tp_contam_path) if os.path.exists(tp_contam_path) else []

    # Index twain flags & evidence by (sample, locus, asv)
    call_meta = {}
    for r in tp_calls:
        flags_raw = r.get("flags", "").strip()
        flags = [f for f in flags_raw.split(";") if f and f != "-" and f != "none"]
        call_meta[(r["sample"], r["locus"], r["asv"])] = {
            "reads": int(r["reads"]),
            "share": float(r["share"]),
            "flags": flags,
            "needs_prior": r.get("needs_prior", ""),
            "log10_tail": r.get("log10_tail", ""),
        }

    # Build sample -> locus -> asv -> reads maps
    dada_map = defaultdict(lambda: defaultdict(dict))
    dada_cigar = defaultdict(lambda: defaultdict(dict))
    for r in dada_rows:
        s, t, a = r["sample_name"], r["target_name"], r["asv"]
        dada_map[s][t][a] = dada_map[s][t].get(a, 0) + int(r["reads"])
        dada_cigar[s][t][a] = r.get("pseudocigar", r.get("pseudocigar_unmasked", ""))

    tp_all_map = defaultdict(lambda: defaultdict(dict))
    tp_unflag_map = defaultdict(lambda: defaultdict(dict))
    tp_cigar = defaultdict(lambda: defaultdict(dict))
    for r in tp_rows:
        s, t, a = r["sample_name"], r["target_name"], r["asv"]
        n = int(r["reads"])
        tp_all_map[s][t][a] = tp_all_map[s][t].get(a, 0) + n
        tp_cigar[s][t][a] = r.get("pseudocigar", r.get("pseudocigar_unmasked", ""))
        meta = call_meta.get((s, t, a))
        if not meta or not meta["flags"]:
            tp_unflag_map[s][t][a] = tp_unflag_map[s][t].get(a, 0) + n

    # Track plate-wide majors in DADA2 to check whether DADA2-only field minors are plate-shared majors
    plate_majors = defaultdict(Counter)
    for s, loci in dada_map.items():
        for t, al in loci.items():
            if al:
                maj = max(al, key=al.get)
                plate_majors[t][maj] += 1

    all_samples = sorted(set(dada_map) | set(tp_all_map))
    field_samples = [s for s in all_samples if classify_sample(s) == "field"]
    control_samples = [s for s in all_samples if classify_sample(s) == "control"]
    neg_samples = [s for s in all_samples if classify_sample(s) == "negative"]

    print(f"\n=== AAD1017ZANZ SAMPLE COUNTS ===")
    print(f"Total: {len(all_samples)} | Field: {len(field_samples)} | Controls: {len(control_samples)} | Negatives: {len(neg_samples)}")

    # 1. COI / Polyclonality on Field Samples (with >= 50 loci called)
    per_sample_rows = []
    dada_poly2 = tp_poly2 = tpu_poly2 = 0
    dada_poly1 = tp_poly1 = tpu_poly1 = 0
    disc_dada_only_poly = []
    disc_tp_only_poly = []

    kept_field = 0
    for s in field_samples:
        dl, dh, dmax, d2, dtot = coi_metrics(dada_map[s])
        tl, th, tmax, t2, ttot = coi_metrics(tp_all_map[s])
        ul, uh, umax, u2, utot = coi_metrics(tp_unflag_map[s])
        per_sample_rows.append({
            "sample": s,
            "dada_loci": dl, "dada_het": dh, "dada_max": dmax, "dada_2nd": d2, "dada_calls": dtot,
            "twain_loci": tl, "twain_het": th, "twain_max": tmax, "twain_2nd": t2, "twain_calls": ttot,
            "twain_uf_loci": ul, "twain_uf_het": uh, "twain_uf_max": umax, "twain_uf_2nd": u2, "twain_uf_calls": utot,
        })
        if dl < 50 and tl < 50:
            continue
        kept_field += 1
        dada_poly1 += (dh >= 1)
        tp_poly1 += (th >= 1)
        tpu_poly1 += (uh >= 1)
        dada_poly2 += (dh >= 2)
        tp_poly2 += (th >= 2)
        tpu_poly2 += (uh >= 2)
        if dh >= 2 and th < 2:
            disc_dada_only_poly.append((s, dh, th, d2, t2))
        if th >= 2 and dh < 2:
            disc_tp_only_poly.append((s, dh, th, d2, t2))

    # Write per-sample COI table
    with open(os.path.join(OUT, "field_coi_comparison.tsv"), "w", newline="") as fh:
        w = csv.DictWriter(fh, fieldnames=list(per_sample_rows[0].keys()), delimiter="\t")
        w.writeheader()
        w.writerows(per_sample_rows)

    kept_rows = [r for r in per_sample_rows if r["dada_loci"] >= 50 or r["twain_loci"] >= 50]
    print(f"\n=== 1. FIELD SAMPLE COI & POLYCLONALITY (n={kept_field} samples with >=50 loci) ===")
    print(f"Polyclonal (>=1 het locus): DADA2={dada_poly1} ({dada_poly1/kept_field:.1%}) | twain={tp_poly1} ({tp_poly1/kept_field:.1%}) | twain_unflagged={tpu_poly1} ({tpu_poly1/kept_field:.1%})")
    print(f"Polyclonal (>=2 het loci):  DADA2={dada_poly2} ({dada_poly2/kept_field:.1%}) | twain={tp_poly2} ({tp_poly2/kept_field:.1%}) | twain_unflagged={tpu_poly2} ({tpu_poly2/kept_field:.1%})")
    print(f"Mean het loci / sample:     DADA2={mean(r['dada_het'] for r in kept_rows):.2f} (med {median(r['dada_het'] for r in kept_rows):.1f}) | twain={mean(r['twain_het'] for r in kept_rows):.2f} (med {median(r['twain_het'] for r in kept_rows):.1f}) | twain_uf={mean(r['twain_uf_het'] for r in kept_rows):.2f} (med {median(r['twain_uf_het'] for r in kept_rows):.1f})")
    print(f"Mean 2nd-max COI / sample:  DADA2={mean(r['dada_2nd'] for r in kept_rows):.2f} | twain={mean(r['twain_2nd'] for r in kept_rows):.2f} | twain_uf={mean(r['twain_uf_2nd'] for r in kept_rows):.2f}")
    print(f"Discordant (>=2 het): DADA2-only polyclonal={len(disc_dada_only_poly)} | twain-only polyclonal={len(disc_tp_only_poly)}")

    # Anatomy of DADA2-only vs twain-only minor calls in field samples
    dada_only_minors = 0
    dada_only_plate_major = 0
    dada_only_shares = []
    tp_only_minors = 0
    tp_only_flagged = 0
    tp_only_shares = []
    shared_minors = 0

    for s in field_samples:
        loci = set(dada_map[s]) | set(tp_all_map[s])
        for t in loci:
            da = dada_map[s].get(t, {})
            ta = tp_all_map[s].get(t, {})
            dtot = sum(da.values())
            ttot = sum(ta.values())
            dmaj = max(da, key=da.get) if da else None
            tmaj = max(ta, key=ta.get) if ta else None
            d_min = {a for a in da if a != dmaj}
            t_min = {a for a in ta if a != tmaj}
            shared_minors += len(d_min & t_min)
            for a in d_min - set(ta):
                dada_only_minors += 1
                if dtot > 0:
                    dada_only_shares.append(da[a] / dtot)
                if plate_majors[t].get(a, 0) >= 2:
                    dada_only_plate_major += 1
            for a in t_min - set(da):
                tp_only_minors += 1
                if ttot > 0:
                    tp_only_shares.append(ta[a] / ttot)
                m = call_meta.get((s, t, a))
                if m and m["flags"]:
                    tp_only_flagged += 1

    print(f"\nField minor-allele concordance:")
    print(f"  Shared minors:      {shared_minors}")
    print(f"  DADA2-only minors:  {dada_only_minors} (median share={median(dada_only_shares)*100 if dada_only_shares else 0:.2f}%, {dada_only_plate_major}/{dada_only_minors} = {dada_only_plate_major/max(1,dada_only_minors):.1%} are major in >=2 other samples on plate)")
    print(f"  twain-only minors:  {tp_only_minors} (median share={median(tp_only_shares)*100 if tp_only_shares else 0:.2f}%, {tp_only_flagged}/{tp_only_minors} = {tp_only_flagged/max(1,tp_only_minors):.1%} flagged by twain)")

    # 2. Mechanism flags across field / control / negative calls
    flag_counts = defaultdict(Counter)
    group_totals = Counter()
    group_minors = Counter()
    group_flagged_minors = Counter()
    for r in tp_calls:
        grp = classify_sample(r["sample"])
        group_totals[grp] += 1
        is_minor = (r.get("log10_tail") != "major")
        if is_minor:
            group_minors[grp] += 1
        flags = [f for f in r.get("flags", "").split(";") if f and f != "-" and f != "none"]
        if is_minor and flags:
            group_flagged_minors[grp] += 1
        for f in flags:
            flag_counts[grp][f] += 1

    print(f"\n=== 2. MECHANISM FLAGS BY SAMPLE GROUP ===")
    for grp in ("field", "control", "negative"):
        tot = group_totals[grp]
        mn = group_minors[grp]
        fm = group_flagged_minors[grp]
        top = ", ".join(f"{k}={v}" for k, v in flag_counts[grp].most_common())
        print(f"  {grp:8s}: total={tot:6d}, minors={mn:5d}, flagged_minors={fm:5d} ({fm/max(1,mn):.1%}) | {top}")

    # 3. Library QC from samples.tsv
    print(f"\n=== 3. LIBRARY QC DIAGNOSTIC (samples.tsv) ===")
    by_grp_n = defaultdict(list)
    by_grp_dmg = defaultdict(list)
    bottlenecks = []
    for r in tp_samples:
        grp = classify_sample(r["sample"])
        g_str = r.get("genomes", "NA")
        p_str = r.get("prior_genomes", "NA")
        d_str = r.get("damage", "NA")
        if g_str not in ("NA", ""):
            g = float(g_str)
            by_grp_n[grp].append(g)
            if p_str not in ("NA", "") and float(p_str) > 0:
                p = float(p_str)
                if g < p / 5.0:
                    bottlenecks.append((r["sample"], grp, p, g, g / p))
        if d_str not in ("NA", ""):
            by_grp_dmg[grp].append(float(d_str))

    for grp in ("field", "control", "negative"):
        ns = sorted(by_grp_n[grp])
        ds = sorted(by_grp_dmg[grp])
        if ns:
            q10, q50, q90 = ns[len(ns)//10], ns[len(ns)//2], ns[(9*len(ns))//10]
            low_n = sum(1 for x in ns if x < 20)
            print(f"  {grp:8s} (n={len(ns):3d}): fitted N p10/med/p90 = {q10:.1f} / {q50:.1f} / {q90:.1f} | N<20 (detection_share>5%): {low_n} ({low_n/len(ns):.1%})")
        if ds:
            print(f"           damage med/max = {median(ds):.2e} / {max(ds):.2e}")
    print(f"  Samples with fitted N < prior_genomes/5 (bottleneck flag): {len(bottlenecks)}")
    for b in sorted(bottlenecks, key=lambda x: x[4])[:8]:
        print(f"    {b[0]} ({b[1]}): prior={b[2]:.1f}, fitted={b[3]:.1f} (ratio={b[4]:.3f})")

    # 4. Contamination / plate-match audit
    if tp_contam:
        print(f"\n=== 4. PLATE-MATCH & CONTAMINATION AUDIT ===")
        field_pm = [r for r in tp_contam if classify_sample(r["sample"]) == "field"]
        fracs = []
        for r in field_pm:
            v = r.get("match_fraction", r.get("match_frac", r.get("plate_match_frac", "")))
            if v not in ("", "NA"):
                fracs.append((float(v), r["sample"], r.get("best_match", ""), r.get("informative_loci", "")))
        high50 = [x for x in fracs if x[0] >= 0.5]
        high90 = [x for x in fracs if x[0] >= 0.9]
        print(f"  Field samples in contamination.tsv: {len(field_pm)} | >=50% match: {len(high50)} | >=90% match: {len(high90)}")
        for x in sorted(high90, reverse=True)[:8]:
            print(f"    {x[1]} -> {x[2]}: match={x[0]:.3f} (inf_loci={x[3]})")

    # 5. Principal drug-resistance loci
    observed_targets = set()
    for s in field_samples:
        observed_targets.update(dada_map[s].keys())
        observed_targets.update(tp_all_map[s].keys())
    res_targets = load_resistance_targets(observed_targets)
    print(f"\n=== 5. PRINCIPAL DRUG-RESISTANCE LOCI ({len(res_targets)} overlapping amplicons) ===")
    res_summary = []
    for t in sorted(res_targets):
        genes = ",".join(res_targets[t])
        d_het = t_het = u_het = 0
        d_alleles = Counter()
        t_alleles = Counter()
        u_alleles = Counter()
        for s in field_samples:
            da = dada_map[s].get(t, {})
            ta = tp_all_map[s].get(t, {})
            ua = tp_unflag_map[s].get(t, {})
            if len(da) > 1: d_het += 1
            if len(ta) > 1: t_het += 1
            if len(ua) > 1: u_het += 1
            for a in da: d_alleles[a] += 1
            for a in ta: t_alleles[a] += 1
            for a in ua: u_alleles[a] += 1
        if d_alleles or t_alleles:
            res_summary.append((genes, t, len(d_alleles), len(t_alleles), len(u_alleles), d_het, t_het, u_het))

    by_gene = defaultdict(lambda: [0, 0, 0, 0, 0, 0, 0])
    for genes, t, da, ta, ua, dh, th, uh in res_summary:
        g = by_gene[genes]
        g[0] += 1; g[1] += da; g[2] += ta; g[3] += ua; g[4] += dh; g[5] += th; g[6] += uh
    for genes, v in sorted(by_gene.items()):
        print(f"  {genes:15s} ({v[0]:2d} loci): distinct ASVs DADA2={v[1]:3d} twain={v[2]:3d} twain_uf={v[3]:3d} | het sample-loci DADA2={v[4]:4d} twain={v[5]:4d} twain_uf={v[6]:4d}")

    with open(os.path.join(OUT, "resistance_loci_summary.tsv"), "w", newline="") as fh:
        w = csv.writer(fh, delimiter="\t")
        w.writerow(["genes", "target", "dada_asvs", "twain_asvs", "twain_uf_asvs", "dada_het_samples", "twain_het_samples", "twain_uf_het_samples"])
        w.writerows(res_summary)
    print(f"\nSaved summary TSVs to {OUT}")


if __name__ == "__main__":
    main()

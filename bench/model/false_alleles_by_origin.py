#!/usr/bin/env python3
"""Where ENV novel false alleles (prototype label tp-m1q) come from, using level 1.

Usage: uv run --with duckdb false_alleles_by_origin.py

1. Recurrence: is the false haplotype present at >= 0.1% in >= 3 other samples of its run?
2. For single-SNP false alleles: was the changed base inside the read overlap of its pairs
   (both reads saw it: a molecule error) or outside (one read: a sequencing error)?
   Also split by locus depth.
"""
import sys, csv, os
sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "../envmix")))
import score_envmix as E
from collections import defaultdict
import duckdb
truth, masks = E.load_truth(); strains, pcts = E.load_key()
label = "tp-m1q"
B = E.B
# false alleles: (run, sample, locus, asv, share)
false = []
for run in E.RUNS:
    path = f"{B}/runs/envmix/fastq/{run}/{label}/results/allele_data.txt"
    by = defaultdict(lambda: defaultdict(list))
    for r in csv.DictReader(open(path), delimiter="\t"):
        if r["target_name"] not in masks: continue
        o, _ = E.ops(r["pseudocigar_unmasked"]); o = E.unmasked(o, masks[r["target_name"]])
        by[r["sample_name"]][r["target_name"]].append((o, r["asv"], int(r["reads"])))
    for s, loci in by.items():
        m = E.NAME.search(s)
        if not m: continue
        mix, comp, dens = m.groups()
        if mix not in strains or comp not in pcts or len(strains[mix]) != len(pcts[comp]): continue
        mixture = dict(zip(strains[mix], pcts[comp]))
        for loc, calls in loci.items():
            bs = truth[loc]
            if not all(st in bs for st in mixture): continue
            exp = {bs[st] for st in mixture}; known = set(bs.values())
            tot = sum(n for *_, n in calls)
            for o, asv, n in calls:
                if o not in exp and o not in known:
                    false.append((run, s, loc, asv, n / tot, int(dens), E.edit_class(o, exp)))
print(len(false), "novel false alleles")
con = duckdb.connect()
l1 = os.path.expanduser("~/data/mad4hatter_bench/level1")
con.execute(f"""create table h as select run, sample, locus, seq, pairs,
  pairs / sum(pairs) over (partition by run, sample, locus) share
  from read_parquet('{l1}/pass1=*/run=*/haplotype.parquet', hive_partitioning=true)
  where run in ('ENV_MixtureCTRL','SEQ_051520_SA')""")
con.execute("create table f as select * from (values " + ",".join("('%s','%s','%s','%s',%f,%d,'%s')" % x for x in false) + ") t(run, sample, locus, seq, share, dens, cls)")
res = con.execute("""
  select f.dens, f.cls, count(*) n,
    avg(case when k.others >= 3 then 1 else 0 end) frac_recurrent,
    median(f.share) med_share, median(k.others) med_other_samples
  from f join lateral (
    select count(distinct h.sample) others from h
    where h.run = f.run and h.locus = f.locus and h.seq = f.seq and h.sample <> f.sample and h.share >= 0.001) k on true
  group by all order by 1, 2""").fetchall()
print("density class n frac_seen_in>=3_other_samples(>=0.1%) median_share median_other_samples")
for r in res: print(*[round(x, 3) if isinstance(x, float) else x for x in r])

# Where is the differing base? Compare each 1-SNP false allele with the sample's haplotypes of the
# same length at one mismatch (its likely parent), and ask whether that position was inside the
# overlap for its read pairs.
con.execute(f"""create table sp as select run, sample, locus, hap, ov_start, ov_end, pairs
  from read_parquet('{l1}/pass1=*/run=*/span.parquet', hive_partitioning=true) where run in ('ENV_MixtureCTRL','SEQ_051520_SA')""")
con.execute(f"""create table hh as select run, sample, locus, hap, seq, pairs from read_parquet('{l1}/pass1=*/run=*/haplotype.parquet', hive_partitioning=true)
  where run in ('ENV_MixtureCTRL','SEQ_051520_SA')""")
rows = con.execute("""
  select f.run, f.sample, f.locus, f.seq, f.dens, x.hap, (select sum(pairs) from hh d where d.run=f.run and d.sample=f.sample and d.locus=f.locus) depth
  from f join hh x on x.run=f.run and x.sample=f.sample and x.locus=f.locus and x.seq=f.seq where f.cls='1 SNP'""").fetchall()
from collections import Counter
cnt = Counter(); subs = Counter(); depthbins = Counter()
for run, sample, locus, seq, dens, hap, depth in rows:
    par = con.execute("select seq from hh where run=? and sample=? and locus=? and length(seq)=? and hap<? order by pairs desc", [run, sample, locus, len(seq), hap]).fetchall()
    p = None
    for (ps,) in par:
        d = [i for i in range(len(seq)) if seq[i] != ps[i]]
        if len(d) == 1:
            p = d[0]; ref = ps[p]; break
    if p is None:
        cnt[(dens, "no 1-edit parent")] += 1; continue
    sp = con.execute("select ov_start, ov_end, pairs from sp where run=? and sample=? and locus=? and hap=?", [run, sample, locus, hap]).fetchall()
    tot = sum(n for *_, n in sp); inside = sum(n for a, b, n in sp if a <= p < b)
    k = "both reads" if inside >= 0.9 * tot else ("one read" if inside == 0 else "mixed")
    cnt[(dens, k)] += 1; subs[(k, ref + ">" + seq[p])] += 1
    depthbins[(dens, k, "<1000" if depth < 1000 else "<5000" if depth < 5000 else ">=5000")] += 1
print("\n1-SNP false alleles by where the change was seen:")
for k, v in sorted(cnt.items()): print(" ", k, v)
print("top substitutions:", subs.most_common(12))
print("by locus depth:", sorted(depthbins.items()))

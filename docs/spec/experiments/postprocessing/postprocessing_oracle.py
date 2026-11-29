#!/usr/bin/env python3
"""Reference re-implementation of the mad4hatter postprocessing chain (minus the
pairwise alignment itself), written without pandas/R, to validate the spec
against real intermediate files byte-for-byte."""
import re
import sys
from collections import OrderedDict

N10 = "N" * 10


def read_tsv(path):
    with open(path) as fh:
        lines = fh.read().split("\n")
    if lines and lines[-1] == "":
        lines.pop()
    header = lines[0].split("\t")
    rows = [dict(zip(header, l.split("\t"))) for l in lines[1:]]
    return header, rows


def write_tsv(path, header, rows):
    with open(path, "w") as fh:
        fh.write("\t".join(header) + "\n")
        for r in rows:
            fh.write("\t".join(str(r[h]) for h in header) + "\n")


def read_fasta(path):
    d = OrderedDict()
    name = None
    for line in open(path):
        line = line.rstrip("\n")
        if line.startswith(">"):
            name = line[1:]
            d[name] = []
        elif name is not None:
            d[name].append(line.strip())
    return OrderedDict((k, "".join(v).upper()) for k, v in d.items())


def pyfloat(x):
    return repr(float(x))


# ---------------------------------------------------------------- collapse
def collapse(clusters_path, out_path):
    header, rows = read_tsv(clusters_path)
    for r in rows:
        r["reads"] = int(r["reads"])
    conc = [r for r in rows if r["asv"].count("N") == 10]
    unconc = [r for r in rows if r["asv"].count("N") != 10]
    if conc:
        groups = OrderedDict()
        for r in conc:
            parts = r["asv"].split(N10)
            r["left"], r["right"] = parts[0], parts[1]
            groups.setdefault((r["sampleID"], r["locus"]), []).append(r)
        collapsed = []
        for (s, l), g in groups.items():
            opts = [(r["left"], r["right"]) for r in g]
            sums = {}
            for r in g:
                nl, nr = r["left"], r["right"]
                for ol, orr in opts:
                    lm = r["left"].startswith(ol) or ol.startswith(r["left"])
                    rm = r["right"].endswith(orr) or orr.endswith(r["right"])
                    if lm and rm:
                        if len(ol) < len(nl):
                            nl = ol
                        if len(orr) < len(nr):
                            nr = orr
                sums[(nl, nr)] = sums.get((nl, nr), 0) + r["reads"]
            alle = OrderedDict()
            for r in g:
                alle.setdefault((r["locus"], r["asv"], r["allele"]), None)
            for (nl, nr) in sorted(sums):
                a = nl + N10 + nr
                matches = [al for (lo, asv, al) in alle if lo == l and asv == a]
                for al in (matches or [""]):
                    collapsed.append({"sampleID": s, "locus": l, "asv": a.replace(N10, "N"),
                                      "reads": sums[(nl, nr)], "allele": al})
        final = unconc + collapsed
        tot, cnt = {}, {}
        for r in final:
            k = (r["sampleID"], r["locus"])
            tot[k] = tot.get(k, 0) + r["reads"]
            cnt[k] = cnt.get(k, 0) + 1
        for r in final:
            k = (r["sampleID"], r["locus"])
            r["norm.reads.locus"] = pyfloat(r["reads"] / tot[k])
            r["n.alleles"] = cnt[k]
    else:
        final = unconc
        for r in final:
            r["norm.reads.locus"] = pyfloat(r["norm.reads.locus"])
    final.sort(key=lambda r: (r["sampleID"], r["locus"], r["asv"]))  # stable
    cols = ["sampleID", "locus", "asv", "reads", "allele", "norm.reads.locus", "n.alleles"]
    write_tsv(out_path, cols, final)
    return final


# ---------------------------------------------------------------- filter
def awk_num(s):
    return re.fullmatch(r"\s*[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?\s*", s) is not None


def filter_asvs(in_path, out_path, thresh=60):
    out = []
    with open(in_path) as fh:
        for i, line in enumerate(fh):
            if i == 0:
                out.append(line)
                continue
            fields = line.split()
            score = fields[5] if len(fields) > 5 else ""
            if awk_num(score):
                keep = float(score) > thresh
            else:
                keep = score > str(thresh)
            if keep:
                out.append(line)
    open(out_path, "w").write("".join(out))


# ---------------------------------------------------------------- homopolymer
def homomask(seq, T=5):
    vals, lens = [], []
    for ch in seq:
        if vals and vals[-1] == ch:
            lens[-1] += 1
        else:
            vals.append(ch)
            lens.append(1)
    k = len(vals)
    H = [l > T for l in lens]
    for i in range(k):
        if H[i]:
            vals[i] = "N"
            lens[i] += 2
    H2 = [l > T for l in lens]
    for i in range(1, k):            # lag
        if H2[i - 1]:
            lens[i] -= 1
    H3 = [l > T for l in lens]
    for i in range(k - 1):           # lead
        if H3[i + 1]:
            lens[i] -= 1
    M1 = [l == -1 for l in lens]
    for i in range(k - 1):
        if M1[i + 1]:
            lens[i] -= 1
    # first/last adjust; R vector assignment with duplicate index when k == 1
    first_adj = lens[0] - (1 if vals[0] == "N" else 0)
    last_adj = lens[k - 1] - (1 if vals[k - 1] == "N" else 0)
    lens[0] = first_adj
    lens[k - 1] = last_adj
    return "".join(v * max(l, 0) for v, l in zip(vals, lens))


def write_fasta80(path, d):
    with open(path, "w") as fh:
        for k, v in d.items():
            fh.write(">" + k + "\n")
            for i in range(0, len(v), 80):
                fh.write(v[i:i + 80] + "\n")


# ---------------------------------------------------------------- masking
def mask_positions(mask_paths):
    pos = {}
    for p in mask_paths:
        for k, v in read_fasta(p).items():
            s = pos.setdefault(k, set())
            s.update(i + 1 for i, c in enumerate(v) if c in "Nn")
    return pos


def mask_refseq(refseq, P):
    if not P:
        return refseq
    out, j = [], 0
    for c in refseq:
        if c == "-":
            out.append(c)
        else:
            j += 1
            out.append("N" if j in P else c)
    return "".join(out)


def mask_hapseq(refseq, hapseq, P):
    if not P:
        return hapseq
    cols, j = [], 0
    for i, c in enumerate(refseq):
        if c != "-":
            j += 1
            if j in P:
                cols.append(i)
    h = list(hapseq)
    for i in cols:
        h[i] = "n"
    return re.sub(r"n[ACTG]n", "nn", "".join(h))


def mask_sequences(aln_path, mask_paths, out_path):
    header, rows = read_tsv(aln_path)
    P = mask_positions(mask_paths)
    out = []
    for r in rows:
        p = P.get(r["refid"], set())
        out.append({"sampleID": r["sampleID"], "asv": r["asv"], "refid": r["refid"],
                    "hapseq": r["hapseq"], "refseq": mask_refseq(r["refseq"], p),
                    "masked_hapseq": mask_hapseq(r["refseq"], r["hapseq"], p),
                    "score": r["score"], "indels": r["indels"]})
    write_tsv(out_path, ["sampleID", "asv", "refid", "hapseq", "refseq", "masked_hapseq", "score", "indels"], out)


# ---------------------------------------------------------------- pseudocigar
def pseudocigar(ref, q):
    assert len(ref) == len(q)
    L = len(ref)
    rp, c = [], 0
    for ch in ref:
        if ch != "-":
            c += 1
        rp.append(c)
    masked = [False] * L
    events = []
    for m in re.finditer(r"N[N-]*", ref):
        for i in range(m.start(), m.end()):
            masked[i] = True
        n = sum(1 for ch in m.group(0) if ch != "-")
        events.append((m.start(), f"{rp[m.start()]}+{n}N"))
    i = 0
    while i < L:
        if masked[i]:
            i += 1
            continue
        if ref[i] == "-":
            j = i
            while j < L and ref[j] == "-" and not masked[j]:
                j += 1
            events.append((i, f"{rp[i] + 1}I={q[i:j]}"))
            i = j
        elif q[i] == "-":
            j = i
            while j < L and q[j] == "-" and not masked[j] and ref[j] != "-":
                j += 1
            events.append((i, f"{rp[i]}D={ref[i:j]}"))
            i = j
        else:
            if ref[i] != q[i]:
                events.append((i, f"{rp[i]}{q[i]}"))
            i += 1
    events.sort()
    s = "".join(e for _, e in events)
    return s if s else "."


def build_pseudocigar(aln_path, out_path):
    header, rows = read_tsv(aln_path)
    cache = {}
    out = []
    for r in rows:
        k = (r["refseq"], r["hapseq"])
        if k not in cache:
            cache[k] = pseudocigar(*k)
        out.append({"sampleID": r["sampleID"], "refid": r["refid"], "asv": r["asv"], "pseudo_cigar": cache[k]})
    write_tsv(out_path, ["sampleID", "refid", "asv", "pseudo_cigar"], out)


# ---------------------------------------------------------------- allele table
def build_alleletable(ampinfo, denoised, masked_pc, unmasked_pc, masked_aln, out1, out2):
    _, amp = read_tsv(ampinfo)
    _, den = read_tsv(denoised)
    _, mpc = read_tsv(masked_pc)
    _, upc = read_tsv(unmasked_pc)
    h, mal = read_tsv(masked_aln)
    hcol = "masked_hapseq" if "masked_hapseq" in h else "hapseq"

    def index(rows, keyf):
        d = {}
        for r in rows:
            d.setdefault(keyf(r), []).append(r)
        return d
    ku = index(upc, lambda r: (r["sampleID"], r["refid"], r["asv"]))
    km = index(mpc, lambda r: (r["sampleID"], r["refid"], r["asv"]))
    ka = index(mal, lambda r: (r["sampleID"], r["refid"], r["asv"]))
    rows = []
    for d in den:
        k = (d["sampleID"], d["locus"], d["asv"])
        for u in ku.get(k, []):
            for m in km.get(k, []):
                for a in ka.get(k, []):
                    rows.append((d["sampleID"], d["locus"], d["asv"], int(d["reads"]),
                                 u["pseudo_cigar"], m["pseudo_cigar"], a[hcol]))
    rows.sort(key=lambda r: r[1].encode())  # stable, C locale
    seen, uniq = set(), []
    for r in rows:
        if r not in seen:
            seen.add(r)
            uniq.append(r)
    pool = index(amp, lambda r: r["target_name"])
    allele = []
    for (s, t, asv, reads, pcu, pcm, am) in uniq:
        for p in pool.get(t, [{"pool": "NA"}]):
            allele.append({"sample_name": s, "target_name": t, "asv": asv, "pseudocigar_unmasked": pcu,
                           "asv_masked": am, "pseudocigar_masked": pcm, "reads": reads, "pool": p["pool"]})
    write_tsv(out1, ["sample_name", "target_name", "asv", "pseudocigar_unmasked", "asv_masked",
                     "pseudocigar_masked", "reads", "pool"], allele)
    sums = {}
    for r in allele:
        k = (r["sample_name"], r["target_name"], r["asv_masked"], r["pseudocigar_masked"])
        sums[k] = sums.get(k, 0) + r["reads"]
    seen, coll = set(), []
    for r in allele:
        k = (r["sample_name"], r["target_name"], r["asv_masked"], r["pseudocigar_masked"])
        rr = (k, sums[k], r["pool"])
        if rr not in seen:
            seen.add(rr)
            coll.append({"sample_name": k[0], "target_name": k[1], "asv_masked": k[2],
                         "pseudocigar_masked": k[3], "reads": sums[k], "pool": r["pool"]})
    coll.sort(key=lambda r: r["target_name"].encode())
    write_tsv(out2, ["sample_name", "target_name", "asv_masked", "pseudocigar_masked", "reads", "pool"], coll)

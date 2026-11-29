"""Read the demux store (`<sample>.derep.tsv` + `.derep.bin`); layout documented in src/store.rs."""
import csv
import struct
import zlib
from dataclasses import dataclass


@dataclass
class Amplicon:
    f_seqs: list      # forward uniques (bytes), derepFastq order
    f_counts: list
    r_seqs: list      # reverse uniques
    r_counts: list
    pairs: list       # (f index, r index, count), 0-based


def index(tsv_path):
    with open(tsv_path) as fh:
        return list(csv.DictReader(fh, delimiter="\t"))


def read_block(bin_path, offset, size):
    with open(bin_path, "rb") as fh:
        fh.seek(offset)
        raw = zlib.decompress(fh.read(size))
    n_f, n_r, n_pairs, len_f, len_r = struct.unpack_from("<5I", raw, 0)
    pos = 20

    def u32(n):
        nonlocal pos
        out = list(struct.unpack_from(f"<{n}I", raw, pos))
        pos += 4 * n
        return out

    f_counts, f_lengths = u32(n_f), u32(n_f)
    r_counts, r_lengths = u32(n_r), u32(n_r)
    u32(len_f)
    u32(len_r)                      # per-position quality sums, unused here
    pf, pr, pc = u32(n_pairs), u32(n_pairs), u32(n_pairs)
    seqs = raw[pos:]
    f_seqs, at = [], 0
    for n in f_lengths:
        f_seqs.append(seqs[at:at + n])
        at += n
    r_seqs = []
    for n in r_lengths:
        r_seqs.append(seqs[at:at + n])
        at += n
    return Amplicon(f_seqs, f_counts, r_seqs, r_counts,
                    [(a - 1, b - 1, c) for a, b, c in zip(pf, pr, pc)])


def amplicons(derep_dir, sample):
    """Yield (amplicon name, Amplicon) for one sample's store."""
    for row in index(f"{derep_dir}/{sample}.derep.tsv"):
        if int(row["size"]) == 0:
            continue
        name = row["sample_name"].removesuffix("_trimmed")
        amp = name.split("_" + sample)[0] if ("_" + sample) in name else name.rsplit("_", 2)[0]
        yield amp, read_block(f"{derep_dir}/{sample}.derep.bin", int(row["offset"]), int(row["size"]))

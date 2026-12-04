//! Synthetic end-to-end tests of native demux (`pass1=5`) through the `twain` binary: every
//! scenario of the per-ticket spec (06, §9a), with exact demux and Pass-1 counters.
//!
//! Panel P (reads 150 bp, Q37 unless stated; reference pre-trimmed by 1 bp at each end):
//!
//! | target | fwd | rev | insert |
//! |---|---|---|---|
//! | T1 | F1 | R1 | I1, 180 bp |
//! | T2 | F1 (shared) | R2 = R1 with 2 substitutions | I2, 180 bp |
//! | T3 | F3 | R3 | I3, 180 bp |
//! | T4 | F4 | R1 (shared with T1) | I4, 60 bp (short amplicon: read-through on both mates) |
//!
//! Derep collapses identical sequences and averages their qualities, so every scenario whose
//! qualities matter uses its own insert variant (a scenario-specific SNP).

#![cfg(feature = "native")]

use arrow_array::{Array, BooleanArray, RecordBatch, StringArray, UInt32Array, UInt64Array};
use flate2::write::GzEncoder;
use parquet::arrow::arrow_reader::ParquetRecordBatchReaderBuilder;
use std::collections::BTreeMap;
use std::fs;
use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::process::{Command, Output};

const PHIX_FASTA: &str = include_str!("../data/phix_genome.fa");
const READ_LEN: usize = 150;
const Q37: u8 = b'F';
const Q5: u8 = b'&';
const Q2: u8 = b'#';
/// Bases before the insert on R1 (the forward primer).
const P: usize = 20;

struct Rng(u64);

impl Rng {
    fn next(&mut self) -> u64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        self.0
    }
    fn seq(&mut self, len: usize) -> Vec<u8> {
        (0..len).map(|_| b"ACGT"[(self.next() >> 32) as usize % 4]).collect()
    }
}

fn rc(s: &[u8]) -> Vec<u8> {
    s.iter()
        .rev()
        .map(|b| match b {
            b'A' => b'T',
            b'C' => b'G',
            b'G' => b'C',
            b'T' => b'A',
            x => *x,
        })
        .collect()
}

fn hamming(a: &[u8], b: &[u8]) -> usize {
    a.iter().zip(b).filter(|(x, y)| x != y).count()
}

/// `seq` with base `i` replaced by the next base in ACGT order (or by `N`).
fn substitute(seq: &[u8], i: usize, n: bool) -> Vec<u8> {
    let mut s = seq.to_vec();
    s[i] = if n {
        b'N'
    } else {
        match s[i] {
            b'A' => b'C',
            b'C' => b'G',
            b'G' => b'T',
            _ => b'A',
        }
    };
    s
}

/// `R1 = fwd + insert + rc(rev) + tail`, `R2 = rev + rc(insert) + rc(fwd) + tail`, each truncated
/// to `READ_LEN`.
fn make_pair(fwd: &[u8], insert: &[u8], rev: &[u8], tail: &[u8]) -> (Vec<u8>, Vec<u8>) {
    let mut r1 = [fwd, insert, &rc(rev), tail].concat();
    let mut r2 = [rev, &rc(insert), &rc(fwd), tail].concat();
    r1.truncate(READ_LEN);
    r2.truncate(READ_LEN);
    (r1, r2)
}

/// One read pair with per-base qualities.
struct Pair {
    r1: Vec<u8>,
    q1: Vec<u8>,
    r2: Vec<u8>,
    q2: Vec<u8>,
}

impl Pair {
    fn new((r1, r2): (Vec<u8>, Vec<u8>)) -> Self {
        let (q1, q2) = (vec![Q37; r1.len()], vec![Q37; r2.len()]);
        Pair { r1, q1, r2, q2 }
    }
}

struct Fixture {
    i1: Vec<u8>,
    i4: Vec<u8>,
    /// Scenario 13's and 16's designed haplotypes.
    var13: Vec<u8>,
    var16: Vec<u8>,
    amplicon_info: PathBuf,
    reference: PathBuf,
    r1: PathBuf,
    r2: PathBuf,
}

/// Random 20-mers with pairwise Hamming distance ≥ 6.
fn distinct_primers(rng: &mut Rng, n: usize, avoid: &[Vec<u8>]) -> Vec<Vec<u8>> {
    let mut out: Vec<Vec<u8>> = Vec::new();
    while out.len() < n {
        let p = rng.seq(20);
        if out.iter().chain(avoid).all(|q| hamming(&p, q) >= 6) {
            out.push(p);
        }
    }
    out
}

fn gzip_fastq(path: &Path, reads: &[(&[u8], &[u8])], mate: u8) {
    let mut text = String::new();
    for (n, (seq, qual)) in reads.iter().enumerate() {
        text.push_str(&format!(
            "@M00123:45:000000000-ABCDE:1:1101:{n}:1000 {mate}:N:0:1\n{}\n+\n{}\n",
            String::from_utf8_lossy(seq),
            String::from_utf8_lossy(qual)
        ));
    }
    let mut e = GzEncoder::new(Vec::new(), flate2::Compression::fast());
    e.write_all(text.as_bytes()).unwrap();
    fs::write(path, e.finish().unwrap()).unwrap();
}

fn build_fixture(dir: &Path) -> Fixture {
    let mut rng = Rng(0x5eed_1234_abcd_0001);
    let fwd = distinct_primers(&mut rng, 3, &[]);
    let (f1, f3, f4) = (&fwd[0], &fwd[1], &fwd[2]);
    let rev = distinct_primers(&mut rng, 2, &[]);
    let (r1p, r3p) = (&rev[0], &rev[1]);
    let (i, j) = (5, 14);
    let r2p = substitute(&substitute(r1p, i, false), j, false);
    assert!(hamming(&r2p, r3p) >= 6, "pick another seed");
    let i1 = rng.seq(180);
    let i2 = rng.seq(180);
    let i3 = rng.seq(180);
    let i4 = rng.seq(60);
    let tail = [&b"AGATCGGAAGAGCACACGTCTGAACTCCAGTCAC"[..], &rng.seq(150)].concat();

    let s = |b: &[u8]| String::from_utf8_lossy(b).into_owned();
    let amplicon_info = dir.join("amplicon_info.tsv");
    fs::write(
        &amplicon_info,
        format!(
            "target_name\tfwd_primer\trev_primer\tchrom\tinsert_start\tinsert_end\n\
             T1\t{}\t{}\tc1\t1000\t1180\n\
             T2\t{}\t{}\tc1\t2000\t2180\n\
             T3\t{}\t{}\tc2\t1000\t1180\n\
             T4\t{}\t{}\tc2\t5000\t5060\n",
            s(f1),
            s(r1p),
            s(f1),
            s(&r2p),
            s(f3),
            s(r3p),
            s(f4),
            s(r1p),
        ),
    )
    .unwrap();
    let reference = dir.join("reference.fasta");
    let pre = |x: &[u8]| s(&x[1..x.len() - 1]);
    fs::write(
        &reference,
        format!(">T1\n{}\n>T2\n{}\n>T3\n{}\n>T4\n{}\n", pre(&i1), pre(&i2), pre(&i3), pre(&i4)),
    )
    .unwrap();

    let mut pairs: Vec<Pair> = Vec::new();
    let mut add = |n: usize, mk: &dyn Fn() -> Pair| pairs.extend((0..n).map(|_| mk()));
    let t1 = || make_pair(f1, &i1, r1p, &tail);

    // 1. T1 exact: kept.
    add(10, &|| Pair::new(t1()));
    // 2. T2 exact: kept.
    add(5, &|| Pair::new(make_pair(f1, &i2, &r2p, &tail)));
    // 3. T3 exact: kept.
    add(5, &|| Pair::new(make_pair(f3, &i3, r3p, &tail)));
    // 4. T4 exact, short amplicon: both mates read through into the opposite primer.
    add(6, &|| Pair::new(make_pair(f4, &i4, r1p, &tail)));
    // 5. T1 with 1 mismatch in F1: kept.
    add(4, &|| Pair::new(make_pair(&substitute(f1, 7, false), &i1, r1p, &tail)));
    // 6. T1 with 2 mismatches in F1: no forward primer.
    let f1_2mm = substitute(&substitute(f1, 3, false), 12, false);
    assert!(fwd.iter().all(|f| hamming(&f1_2mm, f) >= 2));
    add(3, &|| Pair::new(make_pair(&f1_2mm, &i1, r1p, &tail)));
    // 7. F1 on R1, R3 on R2: mismatched primers (chimera).
    add(2, &|| Pair::new((t1().0, make_pair(f3, &i3, r3p, &tail).1)));
    // 8. R2 primer one mismatch from both R1 and R2: tie between T1 and T2.
    let mixed = substitute(r1p, j, false);
    assert_eq!((hamming(&mixed, r1p), hamming(&mixed, &r2p)), (1, 1));
    add(2, &|| Pair::new(make_pair(f1, &i1, &mixed, &tail)));
    // 9. F1 on R1, random R2: no reverse primer.
    let random_r2: Vec<Vec<u8>> = (0..3).map(|_| rng.seq(READ_LEN)).collect();
    assert!(random_r2.iter().all(|r| [r1p, &r2p, r3p].iter().all(|p| hamming(&r[..20], p) > 1)));
    for r in &random_r2 {
        add(1, &|| Pair::new((t1().0, r.clone())));
    }
    // 10. Fully random pairs: no forward primer.
    let random_pairs: Vec<(Vec<u8>, Vec<u8>)> = (0..4).map(|_| (rng.seq(READ_LEN), rng.seq(READ_LEN))).collect();
    assert!(random_pairs.iter().all(|(r, _)| fwd.iter().all(|p| hamming(&r[..20], p) > 1)));
    for p in &random_pairs {
        add(1, &|| Pair::new(p.clone()));
    }
    // 11. F4–R1 same-target primer-dimer: read-through cuts to 0 (< min_len), so dropped_primer_dimer.
    add(3, &|| Pair::new(make_pair(f4, b"", r1p, &tail)));
    // 12. F1 + 130 bp phiX / R1 + rc(phiX): phiX.
    let genome: Vec<u8> = PHIX_FASTA.lines().skip(1).flat_map(|l| l.trim().bytes()).collect();
    let phix = &genome[1000..1130];
    add(2, &|| Pair::new(([&f1[..], phix].concat(), [&r1p[..], &rc(phix)].concat())));
    // 13. T1 variant, Q2 at overlap position 100 on R1, R2 agreeing at Q37: kept.
    let var13 = substitute(&i1, 10, false);
    add(2, &|| {
        let mut p = Pair::new(make_pair(f1, &var13, r1p, &tail));
        p.q1[P + 100] = Q2;
        p
    });
    // 14. T1 variant, 12 Q5 bases in the R1-only region (EE ≈ 3.8): Pass-1 pairs_dropped_ee.
    let var14 = substitute(&i1, 40, false);
    add(2, &|| {
        let mut p = Pair::new(make_pair(f1, &var14, r1p, &tail));
        p.q1[P + 10..P + 22].fill(Q5);
        p
    });
    // 15. T1 variant with an internal N in the R1-only region: Pass-1 pairs_dropped_n.
    let var15 = substitute(&i1, 30, true);
    add(2, &|| {
        let mut p = Pair::new(make_pair(f1, &var15, r1p, &tail));
        p.q1[P + 30] = Q2;
        p
    });
    // 16. T1 variant with N on R1 at overlap position 100, R2 confident: kept with R2's base.
    let var16 = substitute(&i1, 15, false);
    add(2, &|| {
        let mut p = Pair::new(make_pair(f1, &var16, r1p, &tail));
        p.r1[P + 100] = b'N';
        p.q1[P + 100] = Q2;
        p
    });
    // 17. F1–R3 cross-target primer-dimer (heterodimer): dropped_primer_dimer (not mismatched).
    add(2, &|| Pair::new(make_pair(f1, b"", r3p, &tail)));
    // 18. T1 pair whose 3′ quality tail collapses R1 to 30 bp (< min_len 50): dropped_short.
    add(2, &|| {
        let mut p = Pair::new(t1());
        p.q1[P + 30..].fill(Q2);
        p
    });
    assert_eq!(pairs.len(), 61);

    let r1 = dir.join("S_R1.fastq.gz");
    let r2 = dir.join("S_R2.fastq.gz");
    let m1: Vec<(&[u8], &[u8])> = pairs.iter().map(|p| (&p.r1[..], &p.q1[..])).collect();
    let m2: Vec<(&[u8], &[u8])> = pairs.iter().map(|p| (&p.r2[..], &p.q2[..])).collect();
    gzip_fastq(&r1, &m1, 1);
    gzip_fastq(&r2, &m2, 2);
    Fixture { i1, i4, var13, var16, amplicon_info, reference, r1, r2 }
}

fn twain(args: &[&str], paths: &[&Path]) -> Output {
    let mut cmd = Command::new(env!("CARGO_BIN_EXE_twain"));
    cmd.args(args);
    for p in paths {
        cmd.arg(p);
    }
    cmd.output().unwrap()
}

/// Runs fused demux into `<work>/<label>/` and returns the Level-1 partition.
fn run_demux(work: &Path, fx: &Fixture, label: &str, extra: &[&str]) -> PathBuf {
    let l1 = work.join(label);
    let mut cmd = Command::new(env!("CARGO_BIN_EXE_twain"));
    cmd.arg("demux")
        .arg("-1")
        .arg(&fx.r1)
        .arg("-2")
        .arg(&fx.r2)
        .arg("-a")
        .arg(&fx.amplicon_info)
        .arg("--reference")
        .arg(&fx.reference)
        .arg("--level1-dir")
        .arg(&l1)
        .args(["--run-name", "SYN"])
        .args(extra);
    let out = cmd.output().unwrap();
    assert!(out.status.success(), "demux {extra:?} failed: {}", String::from_utf8_lossy(&out.stderr));
    l1.join("pass1=5/run=SYN")
}

fn read_batches(path: &Path) -> Vec<RecordBatch> {
    let file = fs::File::open(path).unwrap();
    ParquetRecordBatchReaderBuilder::try_new(file).unwrap().build().unwrap().map(|b| b.unwrap()).collect()
}

fn u64s(b: &RecordBatch, name: &str) -> UInt64Array {
    b.column_by_name(name).unwrap().as_any().downcast_ref::<UInt64Array>().unwrap().clone()
}

fn strs(b: &RecordBatch, name: &str) -> StringArray {
    b.column_by_name(name).unwrap().as_any().downcast_ref::<StringArray>().unwrap().clone()
}

const DEMUX: [&str; 11] = [
    "input_pairs",
    "dropped_no_fwd_primer",
    "dropped_no_rev_primer",
    "dropped_mismatched_primers",
    "dropped_ambiguous_primer",
    "dropped_primer_dimer",
    "demuxed_pairs",
    "trimmed_readthrough",
    "dropped_short",
    "dropped_phix",
    "filtered_pairs",
];

const PASS1: [&str; 7] = [
    "pairs_in",
    "pairs_merged",
    "pairs_joined",
    "pairs_dropped_short",
    "pairs_dropped_overlap",
    "pairs_dropped_n",
    "pairs_dropped_ee",
];

/// The single sample row: demux counters (in `DEMUX` order) and Pass-1 totals (`PASS1` order),
/// after asserting both §C2 identities, `filtered_pairs == pairs_in` and the §C3 identity.
fn sample_counters(part: &Path) -> ([u64; 11], [u64; 7]) {
    let batches = read_batches(&part.join("sample.parquet"));
    assert_eq!(batches.iter().map(|b| b.num_rows()).sum::<usize>(), 1);
    let b = &batches[0];
    assert_eq!(strs(b, "sample").value(0), "S");
    let d: [u64; 11] = std::array::from_fn(|k| u64s(b, DEMUX[k]).value(0));
    let p: [u64; 7] = std::array::from_fn(|k| u64s(b, PASS1[k]).value(0));
    assert_eq!(d[0], d[1] + d[2] + d[3] + d[4] + d[5] + d[6], "demux identity: {d:?}");
    assert_eq!(d[6], d[8] + d[9] + d[10], "filter identity: {d:?}");
    assert!(d[7] <= d[6]);
    assert_eq!(d[10], p[0], "filtered_pairs == pairs_in");
    assert_eq!(p[0], p[1..].iter().sum::<u64>(), "Pass-1 identity: {p:?}");
    (d, p)
}

/// locus -> (ref_len, Pass-1 counters in `PASS1` order), asserting the per-locus identity.
fn locus_counters(part: &Path) -> BTreeMap<String, (Option<u32>, [u64; 7])> {
    let mut out = BTreeMap::new();
    for b in read_batches(&part.join("locus.parquet")) {
        let loci = strs(&b, "locus");
        let ref_len = b.column_by_name("ref_len").unwrap().as_any().downcast_ref::<UInt32Array>().unwrap().clone();
        for i in 0..b.num_rows() {
            let c: [u64; 7] = std::array::from_fn(|k| u64s(&b, PASS1[k]).value(i));
            assert_eq!(c[0], c[1..].iter().sum::<u64>(), "{} identity", loci.value(i));
            out.insert(loci.value(i).to_string(), (ref_len.is_valid(i).then(|| ref_len.value(i)), c));
        }
    }
    out
}

/// locus -> [(haplotype sequence, pairs)], most pairs first.
fn haplotypes(part: &Path) -> BTreeMap<String, Vec<(String, u64)>> {
    let mut out: BTreeMap<String, Vec<(String, u64)>> = BTreeMap::new();
    for b in read_batches(&part.join("haplotype.parquet")) {
        let (loci, seqs, pairs) = (strs(&b, "locus"), strs(&b, "seq"), u64s(&b, "pairs"));
        for i in 0..b.num_rows() {
            out.entry(loci.value(i).to_string()).or_default().push((seqs.value(i).to_string(), pairs.value(i)));
        }
    }
    out
}

fn workdir(name: &str) -> PathBuf {
    let work = std::env::temp_dir().join(format!("twain-native-demux-{name}-{}", std::process::id()));
    let _ = fs::remove_dir_all(&work);
    fs::create_dir_all(&work).unwrap();
    work
}

const MERGED_ONLY: fn(u64) -> [u64; 7] = |n| [n, n, 0, 0, 0, 0, 0];

#[test]
fn every_scenario_is_counted_exactly() {
    let work = workdir("defaults");
    let fx = build_fixture(&work);
    let part = run_demux(&work, &fx, "l1", &[]);

    let (d, p) = sample_counters(&part);
    // input 61; no fwd: 6 (3) + 10 (4); no rev: 9 (3); mismatched: 7 (2); ambiguous: 8 (2);
    // primer dimer: 11 (3) + 17 (2); read-through: 4 (6); short: 18 (2); phiX: 12 (2).
    assert_eq!(d, [61, 7, 3, 2, 2, 5, 42, 6, 2, 2, 38], "{DEMUX:?}");
    // T1: 1 (10) + 5 (4) + 13 (2) + 16 (2) merged, 15 (2) unresolved N, 14 (2) over max_ee.
    assert_eq!(p, [38, 34, 0, 0, 0, 2, 2], "{PASS1:?}");

    let loci = locus_counters(&part);
    assert_eq!(loci["T1"], (Some(180), [22, 18, 0, 0, 0, 2, 2]));
    assert_eq!(loci["T2"], (Some(180), MERGED_ONLY(5)));
    assert_eq!(loci["T3"], (Some(180), MERGED_ONLY(5)));
    assert_eq!(loci["T4"], (Some(60), MERGED_ONLY(6)));

    let s = |b: &[u8]| String::from_utf8_lossy(b).into_owned();
    let haps = haplotypes(&part);
    // Ranked by pairs, ties by sequence.
    let mut t1 = vec![(s(&fx.i1), 14), (s(&fx.var13), 2), (s(&fx.var16), 2)];
    t1.sort_by(|x, y| y.1.cmp(&x.1).then_with(|| x.0.cmp(&y.0)));
    assert_eq!(haps["T1"], t1, "scenario 16's N resolved from R2");
    assert_eq!(haps["T4"], [(s(&fx.i4), 6)], "read-through trimmed to the insert");

    let b = &read_batches(&part.join("sample.parquet"))[0];
    let nextseq = b.column_by_name("nextseq_used").unwrap().as_any().downcast_ref::<BooleanArray>().unwrap();
    assert!(nextseq.is_valid(0) && !nextseq.value(0), "MiSeq header is 4-colour");
    assert_eq!(strs(b, "chemistry_source").value(0), "header");
    assert_eq!(strs(b, "platform").value(0), "MiSeq");
    assert_eq!(strs(b, "sequencing_run").value(0), "M00123:45:000000000-ABCDE");
    let _ = fs::remove_dir_all(&work);
}

#[test]
fn flags_move_scenarios_between_counters() {
    let work = workdir("flags");
    let fx = build_fixture(&work);

    // Exact primers: scenario 5 loses its forward primer; scenario 8's R2 primer matches neither.
    let (d, _) = sample_counters(&run_demux(&work, &fx, "exact", &["--primer-errors", "0"]));
    assert_eq!(d, [61, 11, 5, 2, 0, 5, 38, 6, 2, 2, 34], "{DEMUX:?}");

    // --keep-phix: scenario 12 is kept by demux.
    let (d, _) = sample_counters(&run_demux(&work, &fx, "keep_phix", &["--keep-phix"]));
    assert_eq!(d, [61, 7, 3, 2, 2, 5, 42, 6, 2, 0, 40], "{DEMUX:?}");

    // --max-ee 100: scenario 14 is kept by Pass 1.
    let part = run_demux(&work, &fx, "max_ee", &["--max-ee", "100"]);
    let (d, p) = sample_counters(&part);
    assert_eq!(d, [61, 7, 3, 2, 2, 5, 42, 6, 2, 2, 38], "{DEMUX:?}");
    assert_eq!(p, [38, 36, 0, 0, 0, 2, 0], "{PASS1:?}");
    assert_eq!(locus_counters(&part)["T1"], (Some(180), [22, 20, 0, 0, 0, 2, 0]));
    let prov = twain::level1::read_provenance(&work.join("max_ee"), "SYN").unwrap().unwrap();
    assert_eq!(prov.pass1.unwrap().max_ee, 100.0);
    let _ = fs::remove_dir_all(&work);
}

#[test]
fn removed_flags_and_missing_outputs_fail() {
    let work = workdir("cli");
    let fx = build_fixture(&work);
    fn base<'a>(extra: &[&'a str]) -> Vec<&'a str> {
        let mut args = vec!["demux"];
        args.extend_from_slice(extra);
        args
    }
    let inputs: [&Path; 6] = [Path::new("-1"), &fx.r1, Path::new("-2"), &fx.r2, Path::new("-a"), &fx.amplicon_info];
    let derep = work.join("derep");
    for flag in [
        &["--nextseq"][..],
        &["--write-fastq"],
        &["--no-fastq"],
        &["--trim-left", "1"],
        &["--trunc-q", "5"],
        &["--filter-min-len", "75"],
        &["--summary-dir", "x"],
        &["-o", "x"],
        &["--errors", "1"],
    ] {
        let mut args = base(flag);
        args.push("--derep-dir");
        let out = twain(&args, &[&derep, inputs[0], inputs[1], inputs[2], inputs[3], inputs[4], inputs[5]]);
        assert!(!out.status.success(), "{flag:?} was accepted");
    }
    assert!(!derep.exists(), "a rejected command wrote output");

    let out = twain(&base(&[]), &inputs);
    assert!(!out.status.success());
    let err = String::from_utf8_lossy(&out.stderr);
    assert!(err.contains("twain demux needs an output: --level1-dir and/or --derep-dir"), "{err}");

    // Bad parameter values fail before any output is written.
    for bad in [&["--quality", "94"][..], &["--min-len", "0"], &["--max-ee", "0"], &["--primer-errors", "1.5"]] {
        let mut args = base(bad);
        args.push("--derep-dir");
        let out = twain(&args, &[&derep, inputs[0], inputs[1], inputs[2], inputs[3], inputs[4], inputs[5]]);
        assert!(!out.status.success(), "{bad:?} was accepted");
    }
    assert!(!derep.exists());
    let _ = fs::remove_dir_all(&work);
}

/// `demux --derep-dir` then `call --derep-dir` gives the same Level-1 evidence as fused demux, with
/// `ref_len` from amplicon_info's insert coordinates on both paths.
#[test]
fn two_step_matches_fused_with_insert_lengths() {
    let work = workdir("twostep");
    let fx = build_fixture(&work);
    let fused = run_demux(&work, &fx, "fused", &[]);

    let derep = work.join("derep");
    let out = twain(
        &["demux", "--derep-dir"],
        &[&derep, Path::new("-1"), &fx.r1, Path::new("-2"), &fx.r2, Path::new("-a"), &fx.amplicon_info],
    );
    assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
    let l1 = work.join("twostep");
    let out = twain(
        &["call", "--run-name", "SYN", "--derep-dir"],
        &[
            &derep,
            Path::new("--amplicon-info"),
            &fx.amplicon_info,
            Path::new("--level1-dir"),
            &l1,
            Path::new("-o"),
            &work.join("clusters.txt"),
        ],
    );
    assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
    let two = l1.join("pass1=5/run=SYN");
    for tbl in ["locus.parquet", "haplotype.parquet", "span.parquet", "disagreement.parquet"] {
        assert_eq!(fs::read(two.join(tbl)).unwrap(), fs::read(fused.join(tbl)).unwrap(), "{tbl}");
    }
    assert_eq!(locus_counters(&two)["T1"].0, Some(180));
    let _ = fs::remove_dir_all(&work);
}

/// End-to-end Parquet check for 3′-overlapping primer-dimers (same-target and cross-target) and
/// genuine short-insert targets (< default `--min-len 50`, e.g. AMPLseq 35 bp targets).
#[test]
fn overlapping_dimer_and_short_target_parquet_accounting() {
    let work = workdir("overlap_dimer_short");
    let r1p = b"GTTCAGCATGCAATGGACTCGCTAC"; // 25 bp; rc(r1p) starts with GTAGC
    let rc_r1p = rc(r1p);
    let f1 = [b"CCAAGGTTAACCTTGGACCA".as_slice(), &rc_r1p[..5]].concat();
    let f2 = b"TGACTGACTGACTGACTGACGTACG";
    let r2p = b"AACCGGTTAACCGGTTAACCGGTTA";
    let mut rng = Rng(0x1234_5678_9abc_def0);
    let short_ins = rng.seq(35);
    let tail = [&b"AGATCGGAAGAGCACACGTCTGAACTCCAGTCAC"[..], &rng.seq(120)].concat();

    let s = |b: &[u8]| String::from_utf8_lossy(b).into_owned();
    let amplicon_info = work.join("amplicon_info.tsv");
    fs::write(
        &amplicon_info,
        format!(
            "target_name\tfwd_primer\trev_primer\tchrom\tinsert_start\tinsert_end\n\
             LONG\t{}\t{}\tc1\t100\t280\n\
             SHORT\t{}\t{}\tc1\t500\t535\n",
            s(&f1),
            s(r1p),
            s(f2),
            s(r2p),
        ),
    )
    .unwrap();

    let clip = |v: Vec<u8>| v[..v.len().min(READ_LEN)].to_vec();
    let mut pairs = Vec::new();
    // 2× 3′-overlapping same-target dimer on LONG (F1 + rc(R1)[5..] + tail): dropped_primer_dimer
    for _ in 0..2 {
        pairs.push(Pair::new((
            clip([&f1[..], &rc_r1p[5..], &tail].concat()),
            clip([&r1p[..], &rc(&f1)[5..], &tail].concat()),
        )));
    }
    // 3× genuine 35 bp amplicon on SHORT (< default min_len 50): dropped_short + trimmed_readthrough
    for _ in 0..3 {
        pairs.push(Pair::new(make_pair(f2, &short_ins, r2p, &tail)));
    }

    let r1 = work.join("S_R1.fastq.gz");
    let r2 = work.join("S_R2.fastq.gz");
    let m1: Vec<(&[u8], &[u8])> = pairs.iter().map(|p| (&p.r1[..], &p.q1[..])).collect();
    let m2: Vec<(&[u8], &[u8])> = pairs.iter().map(|p| (&p.r2[..], &p.q2[..])).collect();
    gzip_fastq(&r1, &m1, 1);
    gzip_fastq(&r2, &m2, 2);

    let l1 = work.join("l1");
    let out = twain(
        &["demux", "--run-name", "SYN"],
        &[
            Path::new("-1"),
            &r1,
            Path::new("-2"),
            &r2,
            Path::new("-a"),
            &amplicon_info,
            Path::new("--level1-dir"),
            &l1,
        ],
    );
    assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
    let (d, p) = sample_counters(&l1.join("pass1=5/run=SYN"));
    // input=5, primer_dimer=2, demuxed=3, trimmed_readthrough=3, dropped_short=3, filtered=0
    assert_eq!(d, [5, 0, 0, 0, 0, 2, 3, 3, 3, 0, 0], "{DEMUX:?}");
    assert_eq!(p, [0; 7]);
    let _ = fs::remove_dir_all(&work);
}

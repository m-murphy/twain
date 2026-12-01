use twain::{annotate, call, contam, db, demux, filter, pass2};

use anyhow::Result;
use clap::{Parser, Subcommand};
use std::path::PathBuf;

#[derive(Parser)]
#[command(name = "twain", version, about = "Two-read Amplicon Inference: paired-end amplicon haplotype calling")]
struct Cli {
    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand)]
enum Command {
    /// Build an allele-database snapshot (prior odds per haplotype) from level-1 evidence.
    DbBuild {
        /// Level-1 directory (the one given to `call --level1-dir`).
        #[arg(long)]
        level1_dir: PathBuf,
        /// Runs to include, comma-separated.
        #[arg(long, value_delimiter = ',')]
        runs: Vec<String>,
        /// Keep only samples whose names start with one of these, comma-separated (e.g. field
        /// samples, leaving controls out). Default: all.
        #[arg(long, value_delimiter = ',')]
        include: Vec<String>,
        /// Leave out samples whose names contain one of these, case-insensitive, comma-separated
        /// (e.g. neg,neagtive,pos,water,blank).
        #[arg(long, value_delimiter = ',')]
        exclude: Vec<String>,
        #[arg(short = 'o', long)]
        out: PathBuf,
        #[arg(long, default_value_t = 0.2)]
        major_share: f64,
        #[arg(long, default_value_t = 50)]
        major_pairs: u64,
        #[arg(long, default_value_t = 0.001)]
        low_share: f64,
        /// A never-major haplotype seen at low share in this many samples is an artifact.
        #[arg(long, default_value_t = 3)]
        min_artifact_samples: u64,
        /// ... and in at least this fraction of the samples covering its locus.
        #[arg(long, default_value_t = 0.0)]
        min_artifact_fraction: f64,
        /// Cap on |log10 prior odds|.
        #[arg(long, default_value_t = 2.0)]
        max_log10: f64,
        /// Cap on the artifact penalty (negative log10 odds).
        #[arg(long, default_value_t = 2.0)]
        max_neg_log10: f64,
        /// Read pairs a low-share sighting needs to count as artifact evidence.
        #[arg(long, default_value_t = 2)]
        low_min_pairs: u64,
        #[arg(long, default_value_t = 100)]
        min_locus_pairs: u64,
    },
    /// Demultiplex, trim, filter, and (with `--level1-dir`) fuse Pass 1 straight to Level-1 Parquet.
    ///
    /// Accepts either a single pair (`-1`/`-2`) or a multi-sample TSV manifest (`--manifest`,
    /// `r1\tr2[\tsample_id]`) processed in parallel across `-t` threads with bounded memory.
    /// DADA2/cutadapt compatibility outputs (`--write-fastq` and `--derep-dir`) are opt-in when
    /// running fused `--level1-dir` or `--manifest` mode.
    Demux {
        #[arg(short = '1', long, required_unless_present = "manifest", requires = "r2", conflicts_with = "manifest")]
        r1: Option<PathBuf>,
        #[arg(short = '2', long, requires = "r1", conflicts_with = "manifest")]
        r2: Option<PathBuf>,
        /// Tab-separated manifest (`r1_path\tr2_path[\tsample_id]`) for multi-sample parallel
        /// execution with shared primer matchers and bounded memory.
        #[arg(long, conflicts_with_all = ["r1", "r2"])]
        manifest: Option<PathBuf>,
        /// Amplicon table with target_name, fwd_primer and rev_primer columns.
        #[arg(short = 'a', long)]
        amplicon_info: PathBuf,
        /// Panel reference FASTA (insert sequences per target, used by fused `--level1-dir`).
        #[arg(long)]
        reference: Option<PathBuf>,
        /// Fused Pass 1: write `pass1=4` Level-1 Parquet directly from FASTQs without writing
        /// intermediate `.derep.{bin,tsv}` stores or per-amplicon FASTQs.
        #[arg(long)]
        level1_dir: Option<PathBuf>,
        /// Run name for `--level1-dir` partition (required with `-1/-2`; defaults to manifest
        /// parent directory name in `--manifest` mode).
        #[arg(long)]
        run_name: Option<String>,
        /// Directory for `<sample>.SAMPLEsummary.txt` and `<sample>.AMPLICONsummary.txt`
        /// (defaults to current directory in `-1/-2` mode; optional in `--manifest` mode).
        #[arg(long)]
        summary_dir: Option<PathBuf>,
        /// Output directory for per-amplicon FASTQs when `--write-fastq` is enabled.
        #[arg(short = 'o', long, default_value = "demultiplexed_fastqs")]
        out_dir: PathBuf,
        /// Discard pairs where either read is shorter than this after trimming.
        #[arg(short = 'm', long, default_value_t = 100)]
        min_len: usize,
        /// Quality cutoff for 3' trimming.
        #[arg(short = 'q', long, default_value_t = 20)]
        quality: i32,
        /// Use two-colour (NextSeq/NovaSeq) quality trimming, which also trims poly-G tails.
        #[arg(short = 'g', long)]
        nextseq: bool,
        /// Maximum primer/adapter errors (cutadapt -e): a rate below 1, a count from 1 up.
        /// Mismatches only.
        #[arg(short = 'e', long, default_value_t = 0.0)]
        errors: f64,
        /// Opt-in DADA2 compatibility: also write `<sample>.derep.{bin,tsv}` stores here
        /// (for `R/dada_overlaps.R` or `twain call --derep-dir`).
        #[arg(long)]
        derep_dir: Option<PathBuf>,
        /// Opt-in cutadapt/DADA2 compatibility: write per-amplicon `.fastq.gz` files to `-o`.
        #[arg(long, conflicts_with = "no_fastq")]
        write_fastq: bool,
        /// Don't write per-amplicon FASTQs (default whenever `--level1-dir`, `--derep-dir`, or
        /// `--manifest` is set; kept for script compatibility).
        #[arg(long, conflicts_with = "write_fastq")]
        no_fastq: bool,
        /// filterAndTrim trimLeft: bases removed from the start of each read.
        #[arg(long, default_value_t = 1)]
        trim_left: usize,
        /// filterAndTrim truncQ: truncate each read at its first base with quality <= this.
        #[arg(long, default_value_t = 5)]
        trunc_q: u8,
        /// filterAndTrim minLen: discard pairs with a read shorter than this after trimming.
        #[arg(long, default_value_t = 75)]
        filter_min_len: usize,
        /// filterAndTrim maxEE: discard pairs with a read above this many expected errors.
        #[arg(long, default_value_t = 3.0)]
        max_ee: f64,
        /// Keep reads that match the phiX genome (filterAndTrim rm.phix = FALSE).
        #[arg(long)]
        keep_phix: bool,
        /// Worker threads for `--manifest` mode.
        #[arg(short = 't', long, default_value_t = 1)]
        threads: usize,
        /// Soft cap (MiB) on concurrent compressed R1+R2 FASTQ bytes in flight across `--manifest`
        /// workers (0 = unlimited; default 4096 MiB).
        #[arg(long, default_value_t = demux::DEFAULT_MAX_INFLIGHT_MB)]
        max_inflight_mb: u64,
    },
    /// Align denoised ASVs to their references, mask low-complexity regions, build
    /// pseudo-CIGARs and write the allele tables.
    ///
    /// Replaces mad4hatter v1.0's postprocessing chain (collapse concatenated reads, align,
    /// filter, homopolymer + tandem-repeat masking, pseudo-CIGARs, allele table). Writes
    /// allele_data.txt, allele_data_collapsed.txt and the aligned table the resistance marker
    /// module reads (masked.alignments.txt, or filtered.alignments.txt without masking).
    Annotate {
        /// DADA2 clusters (dada2.clusters.txt).
        #[arg(long)]
        clusters: PathBuf,
        /// Targeted reference FASTA (one record per target_name).
        #[arg(long)]
        reference: PathBuf,
        /// Amplicon table with target_name and pool columns.
        #[arg(long)]
        amplicon_info: PathBuf,
        /// Tandem-repeat mask from `trf ... -m` (a FASTA with repeats as N).
        #[arg(long)]
        trf_mask: Option<PathBuf>,
        /// Mask homopolymers longer than this many bases.
        #[arg(long, default_value_t = 5)]
        homopolymer_threshold: i64,
        #[arg(long)]
        no_homopolymer_mask: bool,
        /// Skip masking entirely (v1.0: --masked_fasta set, or both mask types disabled).
        #[arg(long)]
        no_masking: bool,
        /// Keep ASVs whose alignment score is strictly above this.
        #[arg(long, default_value_t = 60.0)]
        alignment_threshold: f64,
        /// Don't collapse concatenated (unmerged, 10 N) reads first (v1.0 --just_concatenate false).
        #[arg(long)]
        no_collapse: bool,
        #[arg(short = 'o', long, default_value = ".")]
        out_dir: PathBuf,
        /// Also write v1.0's intermediate files here (for comparison).
        #[arg(long)]
        intermediates: Option<PathBuf>,
    },
    /// Call alleles from the demultiplexed store or archived Level-1 Parquet (replaces DADA2).
    ///
    /// Pass 1 merges each read pair into one haplotype (with overlap spans and resolved
    /// disagreements) and optionally writes immutable Level-1 Parquet (`--level1-dir`). Pass 2
    /// (`--model`) tests candidates against a physical error model of PCR jackpots, DNA damage,
    /// empirical-Bayes site rates, and optional cross-run allele priors (`--db`) and pinned run
    /// calibration (`--calibration`). Writes `dada2.clusters.txt` in the v1.0 layout plus
    /// `calls.tsv` and `samples.tsv`.
    Call {
        /// Directory with <sample>.derep.{tsv,bin} from `twain demux --derep-dir`.
        #[arg(long, required_unless_present = "from_level1")]
        derep_dir: Option<PathBuf>,
        /// Skip pass 1: read this level-1 directory (the run named by --run-name) instead.
        #[arg(long, conflicts_with = "derep_dir")]
        from_level1: Option<PathBuf>,
        /// Amplicon table with a target_name column.
        #[arg(long)]
        amplicon_info: PathBuf,
        /// Insert sequences per target (annotate's reference.fasta). Sets each locus's merged
        /// length, so the read overlap comes from the panel; without it, from the sample's
        /// most common read pair.
        #[arg(long)]
        reference: Option<PathBuf>,
        #[arg(short = 'o', long, default_value = "dada2.clusters.txt")]
        out: PathBuf,
        /// Also write each sample's evidence table (<sample>.evidence.tsv) here.
        #[arg(long)]
        evidence_dir: Option<PathBuf>,
        /// Write the run's level-1 evidence as Parquet under this directory
        /// (<dir>/pass1=<version>/run=<run>/). Write-once: an existing partition is an error.
        #[arg(long)]
        level1_dir: Option<PathBuf>,
        /// Run name for the level-1 partition (default: the parent of --derep-dir).
        #[arg(long)]
        run_name: Option<String>,
        /// Pass 2 with the error model (docs/design/caller.md) instead of the placeholder read and
        /// share thresholds. Defaults are the settings chosen on the training runs and checked on
        /// the NICD and AAD1017ZANZ hold-outs (RESEARCH.md §7): PCR jackpots and two-error
        /// lineages, per-sample N from discrete NB read sampling around the qPCR prior, threshold
        /// 10^-5.
        #[arg(long)]
        model: bool,
        /// Model: a haplotype is called when its read pairs are this improbable as errors
        /// (log10 of the tail probability, negated), shifted by its database prior odds.
        #[arg(long, default_value_t = 5.0)]
        log10p: f64,
        /// Model: minimum read pairs for an allele to serve as a parent in the rate fit.
        #[arg(long, default_value_t = 50)]
        min_parent: u64,
        /// Model: pseudo read pairs at the class rate in each per-edit rate.
        #[arg(long, default_value_t = 2000.0)]
        pseudo: f64,
        /// Model: negative-binomial overdispersion of error counts.
        #[arg(long, default_value_t = 0.25)]
        phi: f64,
        /// Model: leave out PCR jackpots (stage 2) and everything built on them (N, damage).
        #[arg(long)]
        no_jackpot: bool,
        /// Jackpots: TSV with columns sample, density (qPCR parasites/µL). Samples not listed get
        /// their input genomes from their own reads.
        #[arg(long)]
        densities: Option<PathBuf>,
        /// Jackpots: input genomes per locus per parasite/µL (the qPCR prior's centre; per lab
        /// protocol: ~0.03 for ENV DBS, ~0.15 for ISGlobal culture DNA).
        #[arg(long, default_value_t = 0.03)]
        kappa: f64,
        /// Jackpots: PCR efficiency per cycle.
        #[arg(long, default_value_t = 0.9)]
        eta: f64,
        /// Jackpots: PCR cycles in total.
        #[arg(long, default_value_t = 30.0)]
        cycles: f64,
        /// Jackpots: amplification noise shape (a lineage's share varies as Gamma(alpha, 1/alpha)).
        #[arg(long, default_value_t = 8.0)]
        alpha: f64,
        /// Jackpots: a locus's templates scale with its depth over the sample median, clamped to
        /// [--min-depth-ratio, --max-depth-ratio]. The default 1 and 1 gives every locus the
        /// sample's N: deep loci amplify faster but don't hold more genomes (RESEARCH.md §7).
        #[arg(long, default_value_t = 1.0)]
        max_depth_ratio: f64,
        #[arg(long, default_value_t = 1.0)]
        min_depth_ratio: f64,
        /// Jackpots: refine N from the sample's own errors, with the qPCR density as a log-normal
        /// prior of this SD (natural log). 0 = N is kappa x density.
        #[arg(long, default_value_t = 0.7)]
        sigma_n: f64,
        /// Jackpots: estimate N with class rates only, leaving recurring hotspot sites out.
        #[arg(long)]
        no_site_rates: bool,
        /// Contamination step after calling: flags cross-talk and plate-sample matches in
        /// flags.tsv and contamination.tsv, and populates crosstalk_p and plate_match_frac in
        /// calls.tsv (NA when disabled or not applicable; calls are never removed).
        #[arg(long)]
        contamination: bool,
        /// Contamination: case-insensitive substrings marking negative controls, comma-separated.
        #[arg(long, value_delimiter = ',', default_value = "neg,blank,water,ntc")]
        negative_patterns: Vec<String>,
        /// Contamination: cross-talk rate when the run has no negative controls.
        #[arg(long, default_value_t = 1e-5)]
        crosstalk_rate: f64,
        /// Contamination: flag a sample's calls matching another sample's majors when they cover at
        /// least this fraction of the loci where the two differ.
        #[arg(long, default_value_t = 0.5)]
        match_fraction: f64,
        /// Contamination: quantile of the negatives' read fractions taken as the cross-talk rate.
        #[arg(long, default_value_t = 0.75)]
        crosstalk_quantile: f64,
        /// Contamination: negatives holding more than this fraction of the run are contaminated
        /// wells and don't set the cross-talk rate.
        #[arg(long, default_value_t = 1e-4)]
        max_negative_fraction: f64,
        /// Contamination: also flag calls that reproduce another sample's majors (for field plates;
        /// on lab-control plates mixtures share strains and real minors get flagged).
        #[arg(long)]
        plate_match: bool,
        /// Model: allele-database snapshot (`db-build`); a haplotype's log10 prior odds move its
        /// call threshold.
        #[arg(long)]
        db: Option<PathBuf>,
        /// Model: weight of the database log odds against the null tail. Leave-one-run-out on
        /// the training runs and NICD favoured 3-4 on ENV and NICD, slightly <1 on ISGlobal.
        #[arg(long, default_value_t = 1.0)]
        db_weight: f64,
        /// Jackpots: don't model two-error lineages (two-edit children) as jackpots.
        #[arg(long)]
        no_double_jackpots: bool,
        /// Jackpots: early cycles modelled explicitly.
        #[arg(long, default_value_t = 8)]
        cmax: usize,
        /// Minimum read pairs for a call (placeholder default 10; the model uses 3 unless set).
        #[arg(long)]
        min_reads: Option<u64>,
        /// Minimum share of the locus's read pairs (placeholder default 0.01; model 0.005).
        #[arg(long)]
        min_share: Option<f64>,
        /// Pinned run calibration (`twain calibrate-run`): calls each sample independently of
        /// what else is in the batch (batch-invariant, caller.md R7).
        #[arg(long)]
        calibration: Option<PathBuf>,
        /// Call only the named sample(s); repeatable.
        #[arg(long)]
        sample: Vec<String>,
        #[arg(short = 't', long, default_value_t = 1)]
        threads: usize,
    },
    /// Fit a run-level error calibration from level 1 (or a demux store) and write a pinned file.
    /// Pass it to `call --model --calibration` so each sample is called independently (R7).
    CalibrateRun {
        /// Directory with <sample>.derep.{tsv,bin} from `twain demux --derep-dir`.
        #[arg(long, required_unless_present = "from_level1")]
        derep_dir: Option<PathBuf>,
        /// Read this level-1 directory (the run named by --run-name) instead of running pass 1.
        #[arg(long, conflicts_with = "derep_dir")]
        from_level1: Option<PathBuf>,
        /// Amplicon table with a target_name column (needed with --derep-dir).
        #[arg(long)]
        amplicon_info: Option<PathBuf>,
        /// Insert sequences per target (needed with --derep-dir for panel overlaps).
        #[arg(long)]
        reference: Option<PathBuf>,
        /// Run name (required with --from-level1; defaults to parent of --derep-dir).
        #[arg(long)]
        run_name: Option<String>,
        /// Output calibration TSV file.
        #[arg(short = 'o', long, default_value = "calibration.tsv")]
        out: PathBuf,
        /// Minimum read pairs for an allele to serve as a parent in the rate fit.
        #[arg(long, default_value_t = 50)]
        min_parent: u64,
        #[arg(short = 't', long, default_value_t = 1)]
        threads: usize,
    },
}

fn main() -> Result<()> {
    match Cli::parse().command {
        Command::DbBuild {
            level1_dir,
            runs,
            include,
            exclude,
            out,
            major_share,
            major_pairs,
            low_share,
            min_artifact_samples,
            min_artifact_fraction,
            max_log10,
            max_neg_log10,
            low_min_pairs,
            min_locus_pairs,
        } => db::build(&db::BuildOptions {
            level1_dir,
            runs,
            include_prefixes: include,
            exclude_substrings: exclude,
            out,
            major_share,
            major_pairs,
            low_share,
            min_artifact_samples,
            min_artifact_fraction,
            max_log10,
            max_neg_log10,
            low_min_pairs,
            min_locus_pairs,
        }),
        Command::Call {
            derep_dir,
            from_level1,
            amplicon_info,
            reference,
            out,
            evidence_dir,
            level1_dir,
            run_name,
            model,
            log10p,
            min_parent,
            pseudo,
            phi,
            no_jackpot,
            densities,
            kappa,
            eta,
            cycles,
            alpha,
            cmax,
            max_depth_ratio,
            min_depth_ratio,
            sigma_n,
            no_site_rates,
            no_double_jackpots,
            db,
            db_weight,
            contamination,
            negative_patterns,
            crosstalk_rate,
            match_fraction,
            crosstalk_quantile,
            max_negative_fraction,
            plate_match,
            min_reads,
            min_share,
            calibration,
            sample,
            threads,
        } => {
            let min_reads = min_reads.unwrap_or(if model { 3 } else { 10 });
            let jackpot = if !no_jackpot {
                let mut dens = std::collections::HashMap::new();
                if let Some(path) = &densities {
                    for (i, line) in std::fs::read_to_string(path)?.lines().enumerate() {
                        let f: Vec<&str> = line.split('\t').collect();
                        if i == 0 && f.first() == Some(&"sample") {
                            continue;
                        }
                        if let [name, d, ..] = f.as_slice() {
                            dens.insert(name.to_string(), d.parse::<f64>()?);
                        }
                    }
                }
                Some(pass2::Jackpot {
                    kappa,
                    eta,
                    cycles,
                    alpha,
                    cmax,
                    max_depth_ratio,
                    min_depth_ratio,
                    sigma_n: (sigma_n > 0.0).then_some(sigma_n),
                    site_rates: !no_site_rates,
                    densities: dens,
                })
            } else {
                None
            };
            let min_share = min_share.unwrap_or(if model { 0.005 } else { 0.01 });
            call::run(&call::Options {
                derep_dir,
                from_level1,
                amplicon_info,
                reference,
                out,
                evidence_dir,
                level1_dir,
                run_name,
                min_reads,
                min_share,
                threads,
                calibration,
                samples: sample,
                contamination: contamination.then(|| contam::Params {
                    negative_patterns: negative_patterns.iter().map(|x| x.to_ascii_lowercase()).collect(),
                    default_rate: crosstalk_rate,
                    match_fraction,
                    rate_quantile: crosstalk_quantile,
                    max_negative_fraction,
                    plate_match,
                }),
                model: model.then_some(pass2::Params {
                    log10p,
                    min_share,
                    min_reads,
                    min_parent,
                    pseudo,
                    phi,
                    jackpot,
                    double_jackpots: !no_double_jackpots,
                    db_weight,
                    db: match &db {
                        Some(p) => db::load(p)?,
                        None => Default::default(),
                    },
                }),
            })
        }
        Command::CalibrateRun {
            derep_dir,
            from_level1,
            amplicon_info,
            reference,
            run_name,
            out,
            min_parent,
            threads,
        } => call::calibrate_run(&call::CalibrateOptions {
            derep_dir,
            from_level1,
            amplicon_info,
            reference,
            run_name,
            out,
            min_parent,
            threads,
        }),
        Command::Demux {
            r1,
            r2,
            manifest,
            amplicon_info,
            reference,
            level1_dir,
            run_name,
            summary_dir,
            out_dir,
            min_len,
            quality,
            nextseq,
            errors,
            derep_dir,
            write_fastq,
            no_fastq,
            trim_left,
            trunc_q,
            filter_min_len,
            max_ee,
            keep_phix,
            threads,
            max_inflight_mb,
        } => {
            let filter = filter::FilterParams {
                trim_left,
                trunc_q,
                min_len: filter_min_len,
                max_ee,
                rm_phix: !keep_phix,
            };
            if let Some(manifest) = manifest {
                // In batch/manifest mode, DADA2 FASTQ output is strictly opt-in via `--write-fastq`.
                demux::run_batch(&demux::BatchOptions {
                    manifest,
                    amplicon_info,
                    reference,
                    out_dir,
                    summary_dir,
                    min_len,
                    quality,
                    nextseq,
                    errors,
                    derep_dir,
                    level1_dir,
                    run_name,
                    write_fastq,
                    filter,
                    threads,
                    max_inflight_bytes: max_inflight_mb.saturating_mul(1024 * 1024),
                })
            } else {
                // Single-sample `-1/-2`: DADA2 FASTQs are opt-in whenever `--level1-dir` or
                // `--derep-dir` is given; kept on by default only for standalone cutadapt replacement.
                let emit_fastq = write_fastq || (!no_fastq && level1_dir.is_none() && derep_dir.is_none());
                demux::run(&demux::Options {
                    r1: r1.expect("clap requires -1 unless --manifest is set"),
                    r2: r2.expect("clap requires -2 with -1"),
                    amplicon_info,
                    reference,
                    out_dir,
                    summary_dir,
                    min_len,
                    quality,
                    nextseq,
                    errors,
                    derep_dir,
                    level1_dir,
                    run_name,
                    write_fastq: emit_fastq,
                    filter,
                })
            }
        }
        Command::Annotate {
            clusters,
            reference,
            amplicon_info,
            trf_mask,
            homopolymer_threshold,
            no_homopolymer_mask,
            no_masking,
            alignment_threshold,
            no_collapse,
            out_dir,
            intermediates,
        } => {
            let homopolymer_threshold = (!no_homopolymer_mask).then_some(homopolymer_threshold);
            annotate::run(&annotate::Options {
                masking: !no_masking && (trf_mask.is_some() || homopolymer_threshold.is_some()),
                clusters,
                reference,
                amplicon_info,
                trf_mask,
                homopolymer_threshold,
                alignment_threshold,
                collapse: !no_collapse,
                out_dir,
                intermediates,
            })
        }
    }
}

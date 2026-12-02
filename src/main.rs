use twain::chemistry::ChemistryMode;
use twain::primers::PrimerErrors;
use twain::{annotate, call, contam, db, demux, pass2, provenance};

use anyhow::Result;
use clap::{Parser, Subcommand};
use std::path::PathBuf;

#[derive(Parser)]
#[command(name = "twain", version, about = "Two-read Amplicon Inference: paired-end amplicon haplotype calling")]
struct Cli {
    #[command(subcommand)]
    command: Command,
}

// Parsed once per process; boxing the large `Call` variant would buy nothing.
#[allow(clippy::large_enum_variant)]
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
        /// (e.g. neg,negative,pos,water,blank).
        #[arg(long, value_delimiter = ',')]
        exclude: Vec<String>,
        /// Manifest file(s) of exact samples to exclude (`sample` or `run\tsample[\treason...]`,
        /// with `*` or empty `run` matching every run; repeatable).
        #[arg(long)]
        exclude_samples: Vec<PathBuf>,
        #[arg(short = 'o', long)]
        out: PathBuf,
        #[arg(long, default_value_t = 0.2)]
        major_share: f64,
        #[arg(long, default_value_t = 50)]
        major_pairs: u64,
        #[arg(long, default_value_t = 0.001)]
        low_share: f64,
        /// Minimum major-allele sample sightings required for positive odds.
        #[arg(long, default_value_t = 1)]
        min_major_samples: u64,
        /// Minimum distinct runs with a major sighting required for positive odds.
        #[arg(long, default_value_t = 1)]
        min_major_runs: u32,
        /// A haplotype below the major gate seen at low share in this many samples is an artifact.
        #[arg(long, default_value_t = 3)]
        min_artifact_samples: u64,
        /// ... and in at least this many distinct runs.
        #[arg(long, default_value_t = 1)]
        min_artifact_runs: u32,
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
        /// Loci count toward a sample's coverage with at least this many pairs.
        #[arg(long, default_value_t = 100)]
        min_locus_pairs: u64,
    },
    /// Extract a write-once, sample-ID-free allele evidence bundle from one or more Level-1 runs.
    ///
    /// Retains exact per-locus coverage and per-haplotype major/low summary statistics so disjoint
    /// bundles can be merged cleanly with `twain db-merge` (for LORO, regional weighting, or
    /// cross-lab sharing) without re-reading Level-1 Parquet.
    DbBundle {
        /// Level-1 directory (the one given to `call --level1-dir`).
        #[arg(long)]
        level1_dir: PathBuf,
        /// Run(s) to include, comma-separated (`--run` or `--runs`).
        #[arg(long, alias = "run", value_delimiter = ',')]
        runs: Vec<String>,
        /// Keep only samples whose names start with one of these, comma-separated. Default: all.
        #[arg(long, value_delimiter = ',')]
        include: Vec<String>,
        /// Leave out samples whose names contain one of these, case-insensitive, comma-separated.
        #[arg(long, value_delimiter = ',')]
        exclude: Vec<String>,
        /// Manifest file(s) of exact samples to exclude (`sample` or `run\tsample[\treason...]`,
        /// with `*` or empty `run` matching every run; repeatable).
        #[arg(long)]
        exclude_samples: Vec<PathBuf>,
        /// Optional geographic region tag stored in the bundle header.
        #[arg(long)]
        region: Option<String>,
        /// Optional lab tag stored in the bundle header.
        #[arg(long)]
        lab: Option<String>,
        /// Optional panel tag stored in the bundle header.
        #[arg(long)]
        panel: Option<String>,
        #[arg(short = 'o', long)]
        out: PathBuf,
        #[arg(long, default_value_t = 0.2)]
        major_share: f64,
        #[arg(long, default_value_t = 50)]
        major_pairs: u64,
        #[arg(long, default_value_t = 0.001)]
        low_share: f64,
        /// Read pairs a low-share sighting needs to count toward artifact evidence.
        #[arg(long, default_value_t = 2)]
        low_min_pairs: u64,
        /// Loci count toward a sample's coverage with at least this many pairs.
        #[arg(long, default_value_t = 100)]
        min_locus_pairs: u64,
    },
    /// Merge run-disjoint evidence bundles into a pinned prior snapshot (or a combined bundle).
    ///
    /// Pass one or more `--group <path>[,<path>...][:weight=<f>,cap=<f>,name=<s>]` specs (each path
    /// may be a bundle `.tsv` or a directory of `.tsv` bundles). Positive major-allele counts are
    /// weighted and capped per group, while artifact evidence pools unweighted across all groups.
    DbMerge {
        /// Bundle group spec: `<path>[,<path>...][:weight=<f>,cap=<f>,name=<s>]` (repeatable).
        #[arg(long = "group", required = true)]
        groups: Vec<String>,
        /// Exclude bundles for these run(s) (comma-separated, repeatable; for LORO snapshots).
        #[arg(long, value_delimiter = ',')]
        exclude_runs: Vec<String>,
        /// Emit a merged unweighted evidence bundle instead of a compiled prior snapshot.
        #[arg(long)]
        emit_bundle: bool,
        /// Optional region tag for `--emit-bundle`.
        #[arg(long)]
        region: Option<String>,
        /// Optional lab tag for `--emit-bundle`.
        #[arg(long)]
        lab: Option<String>,
        /// Optional panel tag for `--emit-bundle`.
        #[arg(long)]
        panel: Option<String>,
        #[arg(short = 'o', long)]
        out: PathBuf,
        /// Minimum unweighted major-allele sample sightings required for positive odds.
        #[arg(long, default_value_t = 1)]
        min_major_samples: u64,
        /// Minimum distinct runs with a major sighting required for positive odds.
        #[arg(long, default_value_t = 1)]
        min_major_runs: u32,
        /// Minimum low-share sample sightings (when below the major gate) for negative artifact odds.
        #[arg(long, default_value_t = 3)]
        min_artifact_samples: u64,
        /// Minimum distinct runs with a low-share sighting for negative artifact odds.
        #[arg(long, default_value_t = 1)]
        min_artifact_runs: u32,
        /// Minimum fraction of covering samples with a low-share sighting for negative artifact odds.
        #[arg(long, default_value_t = 0.0)]
        min_artifact_fraction: f64,
        /// Cap on positive log10 prior odds.
        #[arg(long, default_value_t = 2.0)]
        max_log10: f64,
        /// Cap on negative artifact penalty (|negative log10 odds|).
        #[arg(long, default_value_t = 2.0)]
        max_neg_log10: f64,
    },
    /// Demultiplex paired FASTQs by joint primer-pair matching, trim read-through and low-quality
    /// 3' ends, screen phiX, dereplicate, and (with --level1-dir) run Pass 1 straight to Level-1
    /// Parquet. Accepts one pair (-1/-2) or a TSV manifest (r1, r2[, sample]) processed in parallel.
    Demux {
        #[arg(short = '1', long, required_unless_present = "manifest", requires = "r2", conflicts_with = "manifest")]
        r1: Option<PathBuf>,
        #[arg(short = '2', long, requires = "r1", conflicts_with = "manifest")]
        r2: Option<PathBuf>,
        /// Tab-separated manifest (`r1_path\tr2_path[\tsample_id]`) for multi-sample parallel
        /// execution with a shared panel and bounded memory.
        #[arg(long, conflicts_with_all = ["r1", "r2"])]
        manifest: Option<PathBuf>,
        /// Amplicon table: target_name, fwd_primer, rev_primer (+ optional chrom, insert_start,
        /// insert_end, 0-based half-open primer-exclusive insert coordinates).
        #[arg(short = 'a', long)]
        amplicon_info: PathBuf,
        /// Panel reference FASTA; sets the expected insert length when amplicon_info lacks insert_*.
        #[arg(long)]
        reference: Option<PathBuf>,
        /// Write Level-1 Parquet (fused Pass 1) under this directory.
        #[arg(long)]
        level1_dir: Option<PathBuf>,
        /// Run name for --level1-dir (required with -1/-2; default: the manifest's parent directory).
        #[arg(long)]
        run_name: Option<String>,
        /// Also write <sample>.derep.{bin,tsv} stores here (for `twain call --derep-dir` or DADA2).
        #[arg(long)]
        derep_dir: Option<PathBuf>,
        /// Per-file chemistry: auto (detect from header / Q-bins / poly-G), 2colour, or 4colour.
        #[arg(long, default_value = "auto", value_name = "MODE")]
        chemistry: String,
        /// Primer mismatches allowed per primer: 0 = exact, an integer ≥ 1 = count, 0 < x < 1 = rate.
        #[arg(short = 'e', long, default_value_t = 1.0)]
        primer_errors: f64,
        /// Quality cutoff for the single 3' trim.
        #[arg(short = 'q', long, default_value_t = demux::DEFAULT_QUALITY)]
        quality: i32,
        /// Drop pairs where either read is shorter than this after trimming.
        #[arg(short = 'm', long, default_value_t = demux::DEFAULT_MIN_LEN)]
        min_len: usize,
        /// Pass-1 expected-error cap per merged pair (overlap-aware). Used with --level1-dir.
        #[arg(long, default_value_t = call::DEFAULT_MAX_EE)]
        max_ee: f64,
        /// Keep reads that match the phiX genome.
        #[arg(long)]
        keep_phix: bool,
        /// Worker threads for `--manifest` mode.
        #[arg(short = 't', long, default_value_t = 1)]
        threads: usize,
        /// Soft cap (MiB) on concurrent compressed R1+R2 FASTQ bytes in flight across `--manifest`
        /// workers (0 = unlimited).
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
        /// Amplicon table: target_name, fwd_primer, rev_primer (+ optional insert_start, insert_end,
        /// which set each locus's expected merged length).
        #[arg(long)]
        amplicon_info: PathBuf,
        /// Panel reference FASTA (annotate's reference.fasta). Sets a locus's expected merged
        /// length when amplicon_info has no insert_* columns; without either, the read overlap
        /// comes from the sample's most common read pair.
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
        /// Pass-1 expected-error cap per merged read pair (overlap-aware). Default 3.0.
        /// Only meaningful with --derep-dir; an error with --from-level1.
        #[arg(long)]
        max_ee: Option<f64>,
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
        /// Panel reference FASTA; sets the expected insert length when amplicon_info lacks insert_*.
        #[arg(long)]
        reference: Option<PathBuf>,
        /// Run name (required with --from-level1; defaults to parent of --derep-dir).
        #[arg(long)]
        run_name: Option<String>,
        /// Pass-1 expected-error cap per merged read pair (overlap-aware). Default 3.0.
        /// Only meaningful with --derep-dir; an error with --from-level1.
        #[arg(long)]
        max_ee: Option<f64>,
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

/// `--max-ee` on `call`/`calibrate-run`: Pass-1 only, so an error with `--from-level1`.
fn resolve_max_ee(from_level1: bool, max_ee: Option<f64>) -> Result<f64> {
    if from_level1 && max_ee.is_some() {
        anyhow::bail!("--max-ee applies to Pass 1; --from-level1 reuses stored Pass-1 evidence");
    }
    call::validate_max_ee(max_ee.unwrap_or(call::DEFAULT_MAX_EE))
}

fn main() -> Result<()> {
    match Cli::parse().command {
        Command::DbBuild {
            level1_dir,
            runs,
            include,
            exclude,
            exclude_samples,
            out,
            major_share,
            major_pairs,
            low_share,
            min_major_samples,
            min_major_runs,
            min_artifact_samples,
            min_artifact_runs,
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
            exclude_samples,
            out,
            major_share,
            major_pairs,
            low_share,
            min_major_samples,
            min_major_runs,
            min_artifact_samples,
            min_artifact_runs,
            min_artifact_fraction,
            max_log10,
            max_neg_log10,
            low_min_pairs,
            min_locus_pairs,
        }),
        Command::DbBundle {
            level1_dir,
            runs,
            include,
            exclude,
            exclude_samples,
            region,
            lab,
            panel,
            out,
            major_share,
            major_pairs,
            low_share,
            low_min_pairs,
            min_locus_pairs,
        } => db::bundle(&db::BundleOptions {
            level1_dir,
            runs,
            include_prefixes: include,
            exclude_substrings: exclude,
            exclude_samples,
            thresholds: db::BundleThresholds {
                major_share,
                major_pairs,
                low_share,
                low_min_pairs,
                min_locus_pairs,
            },
            metadata: db::BundleMetadata { region, lab, panel },
            out,
        }),
        Command::DbMerge {
            groups,
            exclude_runs,
            emit_bundle,
            region,
            lab,
            panel,
            out,
            min_major_samples,
            min_major_runs,
            min_artifact_samples,
            min_artifact_runs,
            min_artifact_fraction,
            max_log10,
            max_neg_log10,
        } => {
            let parsed_groups = groups
                .iter()
                .map(|s| db::GroupSpec::parse(s))
                .collect::<Result<Vec<_>>>()?;
            db::merge(&db::MergeOptions {
                groups: parsed_groups,
                exclude_runs,
                compile: db::CompileOptions {
                    min_major_samples,
                    min_major_runs,
                    min_artifact_samples,
                    min_artifact_runs,
                    min_artifact_fraction,
                    max_log10,
                    max_neg_log10,
                },
                emit_bundle,
                metadata: db::BundleMetadata { region, lab, panel },
                out,
            })
        }
        Command::Call {
            derep_dir,
            from_level1,
            amplicon_info,
            reference,
            out,
            evidence_dir,
            level1_dir,
            run_name,
            max_ee,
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
            let max_ee = resolve_max_ee(from_level1.is_some(), max_ee)?;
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
            let (db_map, db_ref) = if model {
                match &db {
                    Some(p) => {
                        let loaded = db::load_with_meta(p)?;
                        let name = p
                            .file_name()
                            .map(|n| n.to_string_lossy().into_owned())
                            .unwrap_or_else(|| p.display().to_string());
                        (
                            loaded.odds,
                            Some(provenance::DbRef { name, content_hash: loaded.content_hash }),
                        )
                    }
                    None => (Default::default(), None),
                }
            } else {
                (Default::default(), None)
            };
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
                densities_path: if model && !no_jackpot { densities } else { None },
                db_ref,
                max_ee,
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
                    db: db_map,
                }),
            })
        }
        Command::CalibrateRun {
            derep_dir,
            from_level1,
            amplicon_info,
            reference,
            run_name,
            max_ee,
            out,
            min_parent,
            threads,
        } => {
            let max_ee = resolve_max_ee(from_level1.is_some(), max_ee)?;
            call::calibrate_run(&call::CalibrateOptions {
                derep_dir,
                from_level1,
                amplicon_info,
                reference,
                run_name,
                out,
                min_parent,
                threads,
                max_ee,
            })
        }
        Command::Demux {
            r1,
            r2,
            manifest,
            amplicon_info,
            reference,
            level1_dir,
            run_name,
            derep_dir,
            chemistry,
            primer_errors,
            quality,
            min_len,
            max_ee,
            keep_phix,
            threads,
            max_inflight_mb,
        } => {
            let params = demux::PreprocessParams {
                chemistry: ChemistryMode::parse_str(&chemistry)?,
                primer_errors: PrimerErrors::from_f64(primer_errors)?,
                quality,
                min_len,
                rm_phix: !keep_phix,
                max_ee: call::validate_max_ee(max_ee)?,
            };
            params.validate()?;
            if let Some(manifest) = manifest {
                demux::run_batch(&demux::BatchOptions {
                    manifest,
                    amplicon_info,
                    reference,
                    derep_dir,
                    level1_dir,
                    run_name,
                    params,
                    threads,
                    max_inflight_bytes: max_inflight_mb.saturating_mul(1024 * 1024),
                })
            } else {
                demux::run(&demux::Options {
                    r1: r1.expect("clap requires -1 unless --manifest is set"),
                    r2: r2.expect("clap requires -2 with -1"),
                    amplicon_info,
                    reference,
                    derep_dir,
                    level1_dir,
                    run_name,
                    params,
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn max_ee_resolution() {
        assert_eq!(resolve_max_ee(false, None).unwrap(), call::DEFAULT_MAX_EE);
        assert_eq!(resolve_max_ee(false, Some(2.5)).unwrap(), 2.5);
        assert_eq!(resolve_max_ee(true, None).unwrap(), call::DEFAULT_MAX_EE);
        let e = resolve_max_ee(true, Some(3.0)).unwrap_err().to_string();
        assert_eq!(e, "--max-ee applies to Pass 1; --from-level1 reuses stored Pass-1 evidence");
        let e = resolve_max_ee(false, Some(0.0)).unwrap_err().to_string();
        assert_eq!(e, "--max-ee must be a finite number > 0");
    }

    #[test]
    fn max_ee_flag_parses_on_call_and_calibrate_run() {
        let cli = Cli::try_parse_from(["twain", "call", "--derep-dir", "d", "--amplicon-info", "a", "--max-ee", "1.5"]).unwrap();
        assert!(matches!(cli.command, Command::Call { max_ee: Some(x), .. } if x == 1.5));
        let cli = Cli::try_parse_from(["twain", "calibrate-run", "--derep-dir", "d", "--max-ee", "2"]).unwrap();
        assert!(matches!(cli.command, Command::CalibrateRun { max_ee: Some(x), .. } if x == 2.0));
    }

    fn demux_args(extra: &[&str]) -> Vec<String> {
        let mut v: Vec<String> = ["twain", "demux", "-1", "a_R1.fq", "-2", "a_R2.fq", "-a", "amp.tsv", "--derep-dir", "d"]
            .iter()
            .map(|s| s.to_string())
            .collect();
        v.extend(extra.iter().map(|s| s.to_string()));
        v
    }

    #[test]
    fn demux_flags_and_defaults() {
        let cli = Cli::try_parse_from(demux_args(&[])).unwrap();
        let Command::Demux { chemistry, primer_errors, quality, min_len, max_ee, keep_phix, threads, .. } = cli.command
        else {
            panic!("not demux")
        };
        assert_eq!(chemistry, "auto");
        assert_eq!(primer_errors, 1.0);
        assert_eq!((quality, min_len, threads), (20, 50, 1));
        assert_eq!(max_ee, 3.0);
        assert!(!keep_phix);
        let cli = Cli::try_parse_from(demux_args(&["-e", "0", "--chemistry", "2colour", "-q", "15", "-m", "30", "--keep-phix"]))
            .unwrap();
        assert!(matches!(cli.command, Command::Demux { primer_errors, keep_phix: true, .. } if primer_errors == 0.0));
    }

    #[test]
    fn removed_demux_flags_are_rejected() {
        for flag in [
            &["--nextseq"][..],
            &["-g"],
            &["--write-fastq"],
            &["--no-fastq"],
            &["-o", "x"],
            &["--out-dir", "x"],
            &["--summary-dir", "x"],
            &["--trim-left", "1"],
            &["--trunc-q", "5"],
            &["--filter-min-len", "75"],
            &["--errors", "1"],
        ] {
            assert!(Cli::try_parse_from(demux_args(flag)).is_err(), "{flag:?} should be rejected");
        }
    }
}

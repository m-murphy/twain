#!/usr/bin/env node
/**
 * End-to-end streaming WASM parity & benchmark test against native `twain`.
 *
 * Streams paired-end `.fastq.gz` files in chunks via `fs.readSync` (never loading raw FASTQs
 * into memory), runs the full pipeline in WASM:
 *   demux_and_merge_stream -> WasmCalibrationBuilder (2-pass streaming) -> WasmCaller -> annotate_clusters
 * and verifies byte-for-byte identity against the native `twain` CLI on every output table.
 *
 * `node wasm/test_node.mjs --sra [FIXTURE_DIR]` runs the `.sra` mode instead (see `test_node_sra.mjs`).
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { performance } from 'node:perf_hooks';

if (process.argv[2] === '--sra') {
  const { runSraMode } = await import('./test_node_sra.mjs');
  runSraMode(process.argv[3]);
  process.exit(0);
}

const require = createRequire(import.meta.url);
const wasm = require('./pkg-node/twain_wasm.js');

const REPO = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
function resolveNativeBin() {
  try {
    const meta = JSON.parse(
      execFileSync('cargo', ['metadata', '--format-version', '1', '--no-deps'], { cwd: REPO, encoding: 'utf8' })
    );
    if (meta.target_directory) {
      const p = path.join(meta.target_directory, 'release/twain');
      if (fs.existsSync(p)) return p;
    }
  } catch {
    // fallback below
  }
  return path.join(process.env.CARGO_TARGET_DIR || path.join(REPO, 'target'), 'release/twain');
}
const NATIVE_BIN = resolveNativeBin();
const AMPLICON_INFO_SRC = path.join(REPO, 'panel/D1.1/D1.1_amplicon_info.tsv');
const REFERENCE_FASTA = path.join(REPO, 'panel/D1.1/D1.1_reference.fasta');

const DEFAULT_DATA_DIR =
  process.env.TWAIN_BENCH_DIR || path.join(os.homedir(), 'data/mad4hatter_bench/pipeline_test_dataset');

function discoverPairedSamples(dir, maxSamples = 4) {
  if (!fs.existsSync(dir)) return [];
  const entries = fs.readdirSync(dir).sort();
  const candidates = [];
  for (const name of entries) {
    if (!name.endsWith('_R1.fastq.gz')) continue;
    const sample = name.slice(0, -'_R1.fastq.gz'.length);
    if (/neg|blank|water|ntc|undetermined/i.test(sample)) continue;
    if (fs.existsSync(path.join(dir, `${sample}_R2.fastq.gz`))) {
      const size = fs.statSync(path.join(dir, name)).size;
      candidates.push({ sample, size });
    }
  }
  const d1 = candidates.filter((c) => c.sample.endsWith('_1A'));
  const byPool = d1.length >= maxSamples ? d1 : candidates;
  const sized = byPool.filter((c) => c.size >= 500_000);
  const pool = sized.length >= maxSamples ? sized : byPool;
  return pool
    .sort((a, b) => a.size - b.size || a.sample.localeCompare(b.sample))
    .slice(0, maxSamples)
    .map((c) => c.sample)
    .sort();
}

function makeFileChunkReader(filePath, stats) {
  const fd = fs.openSync(filePath, 'r');
  const readFn = (offset, len) => {
    const buf = Buffer.allocUnsafe(len);
    const n = fs.readSync(fd, buf, 0, len, offset);
    if (n > 0) {
      stats.chunks += 1;
      stats.bytes += n;
    }
    return n === 0 ? new Uint8Array(0) : new Uint8Array(buf.buffer, buf.byteOffset, n);
  };
  return { readFn, close: () => fs.closeSync(fd) };
}

function assertEqualText(label, expected, actual) {
  if (expected === actual) {
    console.log(`  PASS [byte-identical] ${label} (${actual.split('\n').length - 1} lines)`);
    return;
  }
  const eLines = expected.split('\n');
  const aLines = actual.split('\n');
  const max = Math.max(eLines.length, aLines.length);
  for (let i = 0; i < max; i++) {
    if (eLines[i] !== aLines[i]) {
      console.error(`FAIL ${label} differs at line ${i + 1}:`);
      console.error(`  native: ${JSON.stringify(eLines[i])}`);
      console.error(`  wasm  : ${JSON.stringify(aLines[i])}`);
      process.exit(1);
    }
  }
}

// §C9 summary keys, in order.
const SUMMARY_KEYS = [
  'input_pairs', 'dropped_no_fwd_primer', 'dropped_no_rev_primer', 'dropped_mismatched_primers',
  'dropped_ambiguous_primer', 'dropped_primer_dimer', 'demuxed_pairs', 'trimmed_readthrough',
  'dropped_short', 'dropped_phix',
  'filtered_pairs', 'loci_with_reads', 'haplotypes', 'pairs_in', 'pairs_merged', 'pairs_joined',
  'pairs_dropped_short', 'pairs_dropped_overlap', 'pairs_dropped_n', 'pairs_dropped_ee', 'evidence_bytes',
  'nextseq_used', 'chemistry_source', 'instrument_id', 'platform', 'flowcell_id', 'sequencing_run',
  'multiple_runs_in_file',
];

function assertSummary(sample, sum) {
  const keys = Object.keys(sum);
  if (JSON.stringify(keys) !== JSON.stringify(SUMMARY_KEYS)) {
    console.error(`FAIL ${sample}: summary keys ${JSON.stringify(keys)}`);
    process.exit(1);
  }
  const demuxIn =
    sum.dropped_no_fwd_primer + sum.dropped_no_rev_primer + sum.dropped_mismatched_primers +
    sum.dropped_ambiguous_primer + sum.dropped_primer_dimer + sum.demuxed_pairs;
  const pass1In =
    sum.pairs_merged + sum.pairs_joined + sum.pairs_dropped_short + sum.pairs_dropped_overlap +
    sum.pairs_dropped_n + sum.pairs_dropped_ee;
  const ok =
    sum.input_pairs === demuxIn &&
    sum.demuxed_pairs === sum.dropped_short + sum.dropped_phix + sum.filtered_pairs &&
    sum.trimmed_readthrough <= sum.demuxed_pairs &&
    sum.filtered_pairs === sum.pairs_in &&
    sum.pairs_in === pass1In;
  if (!ok) {
    console.error(`FAIL ${sample}: read-loss identities do not hold: ${JSON.stringify(sum)}`);
    process.exit(1);
  }
}

const dataDir = process.argv[2] || DEFAULT_DATA_DIR;
const samples = discoverPairedSamples(dataDir, 4);
if (samples.length === 0) {
  console.error(`No paired FASTQs found in ${dataDir}`);
  process.exit(1);
}

const rawAmpliconInfo = fs.readFileSync(AMPLICON_INFO_SRC, 'utf8').trimEnd().split('\n');
const ampliconInfoText =
  rawAmpliconInfo
    .map((line, idx) => (idx === 0 ? `${line}\tpool` : `${line}\tD1.1`))
    .join('\n') + '\n';
const referenceFastaText = fs.readFileSync(REFERENCE_FASTA, 'utf8');

console.log(`Testing ${samples.length} real MAD4HatTeR paired-end samples from ${dataDir}:`);
let totalGzBytes = 0;
for (const s of samples) {
  const s1 = fs.statSync(path.join(dataDir, `${s}_R1.fastq.gz`)).size;
  const s2 = fs.statSync(path.join(dataDir, `${s}_R2.fastq.gz`)).size;
  totalGzBytes += s1 + s2;
  console.log(`  - ${s}: R1 ${(s1 / 1e6).toFixed(2)} MB + R2 ${(s2 / 1e6).toFixed(2)} MB`);
}
console.log(`Total compressed FASTQ input: ${(totalGzBytes / 1e6).toFixed(2)} MB\n`);

// ---------------------------------------------------------------------------
// 1. Native CLI reference run (single-threaded for fair timing comparison)
// ---------------------------------------------------------------------------
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'twain-wasm-parity-'));
const AMPLICON_INFO = path.join(tmp, 'amplicon_info.tsv');
fs.writeFileSync(AMPLICON_INFO, ampliconInfoText);
const nativeDerep = path.join(tmp, 'derep');
const nativeOut = path.join(tmp, 'native_out');
const nativeAnnot = path.join(tmp, 'native_annot');
fs.mkdirSync(nativeOut, { recursive: true });
fs.mkdirSync(nativeAnnot, { recursive: true });

const tNative0 = performance.now();
for (const s of samples) {
  execFileSync(
    NATIVE_BIN,
    [
      'demux',
      '-1', path.join(dataDir, `${s}_R1.fastq.gz`),
      '-2', path.join(dataDir, `${s}_R2.fastq.gz`),
      '-a', AMPLICON_INFO,
      '--chemistry', 'auto',
      '--derep-dir', nativeDerep,
    ],
    { cwd: tmp, stdio: 'pipe' }
  );
}
const tNativeDemux = performance.now() - tNative0;

const tNativeCal0 = performance.now();
const nativeCalPath = path.join(nativeOut, 'calibration.tsv');
execFileSync(
  NATIVE_BIN,
  [
    'calibrate-run',
    '--derep-dir', nativeDerep,
    '--amplicon-info', AMPLICON_INFO,
    '--reference', REFERENCE_FASTA,
    '--run-name', 'POC_RUN',
    '-t', '1',
    '-o', nativeCalPath,
  ],
  { stdio: 'pipe' }
);
const tNativeCal = performance.now() - tNativeCal0;

const tNativeCall0 = performance.now();
const nativeClustersPath = path.join(nativeOut, 'dada2.clusters.txt');
execFileSync(
  NATIVE_BIN,
  [
    'call',
    '--derep-dir', nativeDerep,
    '--amplicon-info', AMPLICON_INFO,
    '--reference', REFERENCE_FASTA,
    '--run-name', 'POC_RUN',
    '--model',
    '--calibration', nativeCalPath,
    '-t', '1',
    '-o', nativeClustersPath,
  ],
  { stdio: 'pipe' }
);
const tNativeCall = performance.now() - tNativeCall0;

const tNativeAnnot0 = performance.now();
execFileSync(
  NATIVE_BIN,
  [
    'annotate',
    '--clusters', nativeClustersPath,
    '--reference', REFERENCE_FASTA,
    '--amplicon-info', AMPLICON_INFO,
    '-o', nativeAnnot,
  ],
  { stdio: 'pipe' }
);
const tNativeAnnot = performance.now() - tNativeAnnot0;

// ---------------------------------------------------------------------------
// 2. Streaming WASM run (evidence blobs stored on disk like OPFS)
// ---------------------------------------------------------------------------
const opfsDir = path.join(tmp, 'opfs_scratch');
fs.mkdirSync(opfsDir, { recursive: true });
const streamStats = { chunks: 0, bytes: 0 };
let totalEvidenceBytes = 0;

// Unknown demux option keys are rejected (stale callers fail loudly).
for (const stale of [{ nextseq: true }, { errors: 1 }, { trim_left: 1 }]) {
  let threw = false;
  try {
    wasm.demux_and_merge_stream(() => new Uint8Array(0), () => new Uint8Array(0), 'x', ampliconInfoText, null,
      JSON.stringify(stale));
  } catch {
    threw = true;
  }
  if (!threw) {
    console.error(`FAIL demux options ${JSON.stringify(stale)} were accepted`);
    process.exit(1);
  }
}
console.log('  PASS stale demux option keys rejected');

const tWasmDemux0 = performance.now();
for (const s of samples) {
  const r1 = makeFileChunkReader(path.join(dataDir, `${s}_R1.fastq.gz`), streamStats);
  const r2 = makeFileChunkReader(path.join(dataDir, `${s}_R2.fastq.gz`), streamStats);
  try {
    const out = wasm.demux_and_merge_stream(
      r1.readFn,
      r2.readFn,
      s,
      ampliconInfoText,
      referenceFastaText,
      JSON.stringify({ chemistry: 'auto' })
    );
    const bytes = out.evidence_bytes;
    const sum = JSON.parse(out.summary_json);
    assertSummary(s, sum);
    totalEvidenceBytes += bytes.length;
    fs.writeFileSync(path.join(opfsDir, `${s}.tpe2`), bytes);
    out.free();
    console.log(
      `  [WASM demux+P1] ${s}: ${sum.input_pairs.toLocaleString()} pairs -> ` +
      `${sum.loci_with_reads} loci, ${(bytes.length / 1024).toFixed(1)} KB OPFS blob`
    );
  } finally {
    r1.close();
    r2.close();
  }
}
const tWasmDemux = performance.now() - tWasmDemux0;

// Two-pass streaming calibration (only one sample blob in memory at a time)
const tWasmCal0 = performance.now();
const calBuilder = new wasm.WasmCalibrationBuilder('POC_RUN', 50);
for (const s of samples) {
  calBuilder.observe_majors(fs.readFileSync(path.join(opfsDir, `${s}.tpe2`)));
}
calBuilder.begin_counts();
for (const s of samples) {
  calBuilder.observe_counts(fs.readFileSync(path.join(opfsDir, `${s}.tpe2`)));
}
const wasmCalTsv = calBuilder.finish();
const tWasmCal = performance.now() - tWasmCal0;

// Independent per-sample calling (exact R7)
const tWasmCall0 = performance.now();
const caller = new wasm.WasmCaller(wasmCalTsv, null, null);
let wasmClusters = wasm.clusters_header();
let wasmCalls = wasm.calls_header();
let wasmSamples = wasm.samples_header();
for (const s of samples) {
  const evBytes = fs.readFileSync(path.join(opfsDir, `${s}.tpe2`));
  const res = caller.call_sample(s, evBytes, undefined);
  wasmClusters += res.clusters_rows;
  wasmCalls += res.calls_rows;
  wasmSamples += res.sample_row;
  res.free();
}
caller.free();
const tWasmCall = performance.now() - tWasmCall0;

// Annotate
const tWasmAnnot0 = performance.now();
const annot = wasm.annotate_clusters(wasmClusters, referenceFastaText, ampliconInfoText, null, null);
const wasmAlleleData = annot.allele_data;
const wasmAlleleCollapsed = annot.allele_data_collapsed;
const wasmAlignments = annot.alignments;
const wasmAlignmentsFile = annot.alignments_filename;
annot.free();
const tWasmAnnot = performance.now() - tWasmAnnot0;

// ---------------------------------------------------------------------------
// 3. Bit-for-bit parity checks
// ---------------------------------------------------------------------------
console.log('\nParity checks (Native CLI vs Streaming WASM):');
assertEqualText('calibration.tsv', fs.readFileSync(nativeCalPath, 'utf8'), wasmCalTsv);
assertEqualText('samples.tsv', fs.readFileSync(path.join(nativeOut, 'samples.tsv'), 'utf8'), wasmSamples);
assertEqualText('calls.tsv', fs.readFileSync(path.join(nativeOut, 'calls.tsv'), 'utf8'), wasmCalls);
assertEqualText('allele_data.txt', fs.readFileSync(path.join(nativeAnnot, 'allele_data.txt'), 'utf8'), wasmAlleleData);
assertEqualText(
  'allele_data_collapsed.txt',
  fs.readFileSync(path.join(nativeAnnot, 'allele_data_collapsed.txt'), 'utf8'),
  wasmAlleleCollapsed
);
assertEqualText(
  wasmAlignmentsFile,
  fs.readFileSync(path.join(nativeAnnot, wasmAlignmentsFile), 'utf8'),
  wasmAlignments
);

// ---------------------------------------------------------------------------
// 4. Streaming & performance summary
// ---------------------------------------------------------------------------
const fmt = (ms) => `${(ms / 1000).toFixed(2)}s`;
const ratio = (w, n) => `${(w / n).toFixed(2)}x`;
console.log('\nPerformance (1 thread native vs 1 thread WASM):');
console.log(`  demux + Pass 1 : native ${fmt(tNativeDemux)}  | wasm ${fmt(tWasmDemux)} (${ratio(tWasmDemux, tNativeDemux)})`);
console.log(`  calibrate-run  : native ${fmt(tNativeCal)}  | wasm ${fmt(tWasmCal)} (${ratio(tWasmCal, tNativeCal)})`);
console.log(`  call --model   : native ${fmt(tNativeCall)}  | wasm ${fmt(tWasmCall)} (${ratio(tWasmCall, tNativeCall)})`);
console.log(`  annotate       : native ${fmt(tNativeAnnot)}  | wasm ${fmt(tWasmAnnot)} (${ratio(tWasmAnnot, tNativeAnnot)})`);
const tN = tNativeDemux + tNativeCal + tNativeCall + tNativeAnnot;
const tW = tWasmDemux + tWasmCal + tWasmCall + tWasmAnnot;
console.log(`  TOTAL          : native ${fmt(tN)}  | wasm ${fmt(tW)} (${ratio(tW, tN)})`);
console.log(`\nStreaming stats:`);
console.log(`  FASTQ chunks streamed : ${streamStats.chunks} chunks (${(streamStats.bytes / 1e6).toFixed(2)} MB compressed)`);
console.log(`  OPFS Pass-1 blobs     : ${(totalEvidenceBytes / 1024).toFixed(1)} KB total (${(totalEvidenceBytes / samples.length / 1024).toFixed(1)} KB/sample)`);
console.log(`  Node peak RSS         : ${(process.memoryUsage().rss / 1e6).toFixed(1)} MB`);

fs.rmSync(tmp, { recursive: true, force: true });
console.log('\nALL PARITY CHECKS PASSED!');

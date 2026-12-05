#!/usr/bin/env node
/**
 * `.sra` mode of the WASM-vs-native identity script (`node wasm/test_node.mjs --sra [FIXTURE_DIR]`).
 *
 * For each gated fixture run (`$TWAIN_SRA_FIXTURE_DIR/<ACC>.sra` + ENA's `<ACC>_{1,2}.fastq.gz`, from
 * `scripts/fetch-sra-fixtures.sh`), with the MAD4HatTeR D1.1 + R1.2 + R2.1 panel (SRR11867614: the
 * 4-target panel of `tests/sra_demux.rs`, as its primer-trimmed reads match no bundled panel), each
 * accession on its own (its own work directory, a one-sample native run and WASM run):
 *   1. WASM `demux_sra_stream` over a positional `fs.readSync` callback gives evidence bytes equal to
 *      WASM `demux_and_merge_stream` on the ENA FASTQs (the FASTQ path), with equal read-loss counters;
 *   2. native `twain demux --sra` and `twain demux -1/-2` write identical derep stores;
 *   3. native `calibrate-run` + `call` on the `--sra` derep stores equal WASM calibration + calling on
 *      the `demux_sra_stream` evidence, byte for byte (the CLI has no evidence-bytes output; its calls
 *      are computed from the same evidence).
 * It also measures WASM linear-memory growth of `demux_sra_stream` against the FASTQ path, each in a
 * fresh instance, and fails when the `.sra` path grows more than 10 MB beyond the FASTQ path.
 *
 * Accessions: `TWAIN_SRA_ACCESSIONS` (comma-separated), default `SRR33216516,SRR11867614,SRR33216370`.
 * Build first: `wasm-pack build --release --target nodejs --out-dir pkg-node` in `wasm/`, and
 * `cargo build --release`.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { performance } from 'node:perf_hooks';

const require = createRequire(import.meta.url);
const HERE = path.dirname(new URL(import.meta.url).pathname);
const REPO = path.resolve(HERE, '..');
const MEMORY_SLACK = 10 * 1024 * 1024;

function nativeBin() {
  const meta = JSON.parse(
    execFileSync('cargo', ['metadata', '--format-version', '1', '--no-deps'], { cwd: REPO, encoding: 'utf8' })
  );
  const p = path.join(meta.target_directory || path.join(REPO, 'target'), 'release/twain');
  if (!fs.existsSync(p)) fail(`native binary not found at ${p} (run cargo build --release)`);
  return p;
}

function fail(msg) {
  console.error(`FAIL ${msg}`);
  process.exit(1);
}

/** A fresh WASM instance (its own linear memory) and that memory, captured at instantiation. */
function freshWasm() {
  const file = require.resolve('./pkg-node/twain_wasm.js');
  delete require.cache[file];
  const Instance = WebAssembly.Instance;
  let instance = null;
  WebAssembly.Instance = function (module, imports) {
    instance = new Instance(module, imports);
    return instance;
  };
  try {
    const mod = require(file);
    return { wasm: mod, memory: instance.exports.memory };
  } finally {
    WebAssembly.Instance = Instance;
  }
}

/** `(offset, len) => Uint8Array` over a file with positional reads; counts calls and bytes. */
function fileReader(filePath) {
  const fd = fs.openSync(filePath, 'r');
  const stats = { calls: 0, bytes: 0 };
  const read = (offset, len) => {
    const buf = Buffer.allocUnsafe(len);
    const n = fs.readSync(fd, buf, 0, len, offset);
    stats.calls += 1;
    stats.bytes += n;
    return new Uint8Array(buf.buffer, buf.byteOffset, n);
  };
  return { read, stats, size: fs.fstatSync(fd).size, close: () => fs.closeSync(fd) };
}

/**
 * SRR11867614's reads are primer-trimmed, so its "primers" are the run's most common R1/R2 20-mer
 * starts. Keep in step with `srr11867614_panel` in `tests/sra_demux.rs` (the canonical copy).
 */
function srr11867614Panel(work) {
  const pairs = [
    ['TATATGTATTTACCATTATC', 'CAGTATATCCTCCACATATC'],
    ['TGTTGTAACTGCACGAAAAT', 'GAACAAGTCTGCGACGTTTT'],
    ['GTTCTAGACAATATAACATT', 'GTTACAACATATGTGAATGA'],
    ['ATATATATGTTTAATCACAT', 'GTATTTATGTATTTCTTTTC'],
  ];
  const amp = 'target_name\tfwd_primer\trev_primer\n' + pairs.map(([f, r], i) => `T${i + 1}\t${f}\t${r}\n`).join('');
  const ampPath = path.join(work, 'amplicon_info.tsv');
  fs.writeFileSync(ampPath, amp);
  return { amp, ref: undefined, ampPath, refPath: undefined };
}

function panelFor(acc, work) {
  return acc === 'SRR11867614' ? srr11867614Panel(work) : mad4hatterPanel(work);
}

function mad4hatterPanel(work) {
  const pools = ['D1.1', 'R1.2', 'R2.1'];
  const amp = pools
    .map((pool, i) => {
      const lines = fs.readFileSync(path.join(REPO, 'panel', pool, `${pool}_amplicon_info.tsv`), 'utf8').trimEnd();
      return lines.split('\n').slice(i > 0 ? 1 : 0).join('\n') + '\n';
    })
    .join('');
  const ref = pools.map((pool) => fs.readFileSync(path.join(REPO, 'panel', pool, `${pool}_reference.fasta`), 'utf8')).join('');
  const ampPath = path.join(work, 'amplicon_info.tsv');
  const refPath = path.join(work, 'reference.fasta');
  fs.writeFileSync(ampPath, amp);
  fs.writeFileSync(refPath, ref);
  return { amp, ref, ampPath, refPath };
}

function sameText(label, expected, actual) {
  if (expected === actual) {
    console.log(`  PASS [byte-identical] ${label} (${actual.split('\n').length - 1} lines)`);
    return;
  }
  const e = expected.split('\n');
  const a = actual.split('\n');
  for (let i = 0; i < Math.max(e.length, a.length); i++) {
    if (e[i] !== a[i]) {
      fail(`${label} differs at line ${i + 1}:\n  native: ${JSON.stringify(e[i])}\n  wasm  : ${JSON.stringify(a[i])}`);
    }
  }
}

// Read-loss counters both paths must agree on (the header-derived metadata differs by design:
// `.sra` reads are named `ACC.spot spot/1`, ENA's carry the original Illumina names).
const COUNTERS = [
  'input_pairs', 'dropped_no_fwd_primer', 'dropped_no_rev_primer', 'dropped_mismatched_primers',
  'dropped_ambiguous_primer', 'dropped_primer_dimer', 'demuxed_pairs', 'trimmed_readthrough', 'dropped_short',
  'dropped_phix', 'filtered_pairs', 'loci_with_reads', 'haplotypes', 'pairs_in', 'pairs_merged', 'pairs_joined',
  'pairs_dropped_short', 'pairs_dropped_overlap', 'pairs_dropped_n', 'pairs_dropped_ee', 'evidence_bytes',
  'nextseq_used',
];

const mb = (n) => `${(n / 1e6).toFixed(2)} MB`;

/** Native `calibrate-run` + `call` on one accession's `--sra` derep store vs WASM on its evidence. */
function nativeVsWasmCalls(bin, work, panel, acc, evidence) {
  const derep = path.join(work, 'derep_sra');
  const out = path.join(work, 'native');
  fs.mkdirSync(out);
  const cal = path.join(out, 'calibration.tsv');
  const common = ['--derep-dir', derep, '--amplicon-info', panel.ampPath, '--run-name', 'SRA_RUN', '-t', '1'];
  if (panel.refPath) common.push('--reference', panel.refPath);
  execFileSync(bin, ['calibrate-run', ...common, '-o', cal], { stdio: 'pipe' });
  const clustersPath = path.join(out, 'dada2.clusters.txt');
  execFileSync(bin, ['call', ...common, '--model', '--calibration', cal, '-o', clustersPath], { stdio: 'pipe' });

  const { wasm } = freshWasm();
  const builder = new wasm.WasmCalibrationBuilder('SRA_RUN', 50);
  builder.observe_majors(evidence);
  builder.begin_counts();
  builder.observe_counts(evidence);
  const calTsv = builder.finish();
  const caller = new wasm.WasmCaller(calTsv, null, null);
  const res = caller.call_sample(acc, evidence, undefined);
  const clusters = wasm.clusters_header() + res.clusters_rows;
  const calls = wasm.calls_header() + res.calls_rows;
  const samples = wasm.samples_header() + res.sample_row;
  res.free();
  caller.free();
  console.log(`  Native --sra (derep -> calibrate-run -> call) vs WASM demux_sra_stream evidence:`);
  sameText('calibration.tsv', fs.readFileSync(cal, 'utf8'), calTsv);
  sameText('dada2.clusters.txt', fs.readFileSync(clustersPath, 'utf8'), clusters);
  sameText('calls.tsv', fs.readFileSync(path.join(out, 'calls.tsv'), 'utf8'), calls);
  sameText('samples.tsv', fs.readFileSync(path.join(out, 'samples.tsv'), 'utf8'), samples);
}

export function runSraMode(dirArg) {
  const fixtures = dirArg || process.env.TWAIN_SRA_FIXTURE_DIR;
  if (!fixtures) fail('pass the fixture directory or set TWAIN_SRA_FIXTURE_DIR (scripts/fetch-sra-fixtures.sh)');
  const accessions = (process.env.TWAIN_SRA_ACCESSIONS || 'SRR33216516,SRR11867614,SRR33216370').split(',').filter(Boolean);
  const bin = nativeBin();
  const opts = JSON.stringify({ chemistry: 'auto' });
  const report = [];

  for (const acc of accessions) {
    const work = fs.mkdtempSync(path.join(os.tmpdir(), `twain-wasm-sra-${acc}-`));
    const panel = panelFor(acc, work);
    const sraPath = path.join(fixtures, `${acc}.sra`);
    const fq = [1, 2].map((m) => path.join(fixtures, `${acc}_${m}.fastq.gz`));
    for (const f of [sraPath, ...fq]) if (!fs.existsSync(f)) fail(`${acc}: missing fixture ${f}`);
    console.log(`\n${acc}: .sra ${mb(fs.statSync(sraPath).size)}, ENA FASTQ ${mb(fs.statSync(fq[0]).size + fs.statSync(fq[1]).size)}`);

    // 1a. FASTQ path in a fresh instance.
    const a = freshWasm();
    const fqBase = a.memory.buffer.byteLength;
    const [r1, r2] = fq.map(fileReader);
    let t0 = performance.now();
    const fqOut = a.wasm.demux_and_merge_stream(r1.read, r2.read, acc, panel.amp, panel.ref, opts);
    const fqMs = performance.now() - t0;
    r1.close();
    r2.close();
    const fqGrowth = a.memory.buffer.byteLength - fqBase;
    const fqBytes = Buffer.from(fqOut.evidence_bytes);
    const fqSum = JSON.parse(fqOut.summary_json);
    fqOut.free();

    // 1b. `.sra` path in a fresh instance: probe, then demux.
    const b = freshWasm();
    const srBase = b.memory.buffer.byteLength;
    const probeReader = fileReader(sraPath);
    let meta;
    try {
      meta = JSON.parse(b.wasm.probe_sra_meta(probeReader.read, probeReader.size));
    } catch (e) {
      fail(`${acc}: probe_sra_meta threw ${e.name}: ${e.message}`);
    }
    probeReader.close();
    const reader = fileReader(sraPath);
    let srOut;
    t0 = performance.now();
    try {
      srOut = b.wasm.demux_sra_stream(reader.read, reader.size, acc, acc, panel.amp, panel.ref, opts);
    } catch (e) {
      fail(`${acc}: demux_sra_stream threw ${e.name}: ${e.message}`);
    }
    const srMs = performance.now() - t0;
    reader.close();
    const srGrowth = b.memory.buffer.byteLength - srBase;
    const srBytes = Buffer.from(srOut.evidence_bytes);
    const srSum = JSON.parse(srOut.summary_json);
    srOut.free();

    if (!srBytes.equals(fqBytes)) fail(`${acc}: demux_sra_stream evidence (${srBytes.length} B) != FASTQ-path evidence (${fqBytes.length} B)`);
    console.log(`  PASS [byte-identical] WASM .sra evidence == WASM FASTQ evidence (${srBytes.length} B)`);
    for (const k of COUNTERS) if (srSum[k] !== fqSum[k]) fail(`${acc}: summary ${k}: .sra ${srSum[k]} vs FASTQ ${fqSum[k]}`);
    if ('sra' in fqSum) fail(`${acc}: FASTQ summary has an sra object`);
    const s = srSum.sra;
    if (!s || s.spots !== meta.spot_count || s.spots !== srSum.input_pairs || s.schema !== meta.schema ||
        s.quality_column !== meta.quality_column || s.blob_checksum !== meta.blob_checksum ||
        (s.blob_checksum === 'none') !== (s.blobs_verified === 0)) {
      fail(`${acc}: sra summary ${JSON.stringify(s)} disagrees with probe ${JSON.stringify(meta)}`);
    }
    console.log(`  PASS summary counters equal; sra ${JSON.stringify(s)}`);
    if (srGrowth > fqGrowth + MEMORY_SLACK) fail(`${acc}: .sra memory growth ${mb(srGrowth)} > FASTQ ${mb(fqGrowth)} + 10 MB`);
    console.log(`  PASS memory: linear-memory growth .sra ${mb(srGrowth)} vs FASTQ ${mb(fqGrowth)} (limit FASTQ + 10 MB)`);
    report.push({
      acc, spots: s.spots, fqGrowth, srGrowth, fqMs, srMs, probe: probeReader.stats, stream: reader.stats,
      sraBytes: reader.size, evidenceBytes: srBytes.length,
    });

    // 2. Native `--sra` vs `-1/-2` derep stores (`-1/-2` names the sample from `<sample>_R1`).
    const links = [1, 2].map((m) => {
      const l = path.join(work, `${acc}_R${m}.fastq.gz`);
      fs.symlinkSync(fq[m - 1], l);
      return l;
    });
    const demux = (input, derep) =>
      execFileSync(bin, ['demux', ...input, '-a', panel.ampPath, '--chemistry', 'auto', '--derep-dir', derep], { stdio: 'pipe' });
    demux(['--sra', sraPath], path.join(work, 'derep_sra'));
    demux(['-1', links[0], '-2', links[1]], path.join(work, 'derep_fastq'));
    for (const ext of ['derep.tsv', 'derep.bin']) {
      const x = fs.readFileSync(path.join(work, 'derep_sra', `${acc}.${ext}`));
      const y = fs.readFileSync(path.join(work, 'derep_fastq', `${acc}.${ext}`));
      if (!x.equals(y)) fail(`${acc}: native --sra ${ext} != -1/-2 ${ext}`);
    }
    console.log('  PASS [byte-identical] native --sra derep store == native -1/-2 derep store');

    // 3. Native calibrate + call on the `--sra` derep store vs WASM on the `.sra` evidence.
    nativeVsWasmCalls(bin, work, panel, acc, srBytes);
    fs.rmSync(work, { recursive: true, force: true });
  }

  console.log('\nMemory and I/O (fresh WASM instance per path):');
  for (const r of report) {
    console.log(
      `  ${r.acc}: ${r.spots.toLocaleString()} spots | linear-memory growth .sra ${mb(r.srGrowth)} vs FASTQ ${mb(r.fqGrowth)}` +
      ` | demux .sra ${(r.srMs / 1000).toFixed(2)}s vs FASTQ ${(r.fqMs / 1000).toFixed(2)}s` +
      ` | probe read ${r.probe.calls} calls / ${(r.probe.bytes / 1024).toFixed(1)} KB` +
      ` | stream read ${r.stream.calls} calls / ${mb(r.stream.bytes)} of ${mb(r.sraBytes)}` +
      ` | evidence ${r.evidenceBytes.toLocaleString()} B`
    );
  }
  console.log('\nALL .sra PARITY CHECKS PASSED!');
}

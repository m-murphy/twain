import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildReadCountsByStage,
  ensurePoolColumn,
  parseAlleleDataTsv,
  parseCallsTsv,
  parseSamplesTsv,
  type PlateProgressEvent,
} from "../src/index.js";
import { createNodeRunner, openFastqChunkSource } from "../src/node.js";

const REPO = path.resolve(import.meta.dirname, "../..");
function resolveNativeBin(): string {
  try {
    const meta = JSON.parse(
      execFileSync("cargo", ["metadata", "--format-version", "1", "--no-deps"], { cwd: REPO, encoding: "utf8" })
    ) as { target_directory?: string };
    if (meta.target_directory) {
      const p = path.join(meta.target_directory, "release/twain");
      if (fs.existsSync(p)) return p;
    }
  } catch {
    // fallback below
  }
  return path.join(process.env["CARGO_TARGET_DIR"] || path.join(REPO, "target"), "release/twain");
}
const NATIVE_BIN = resolveNativeBin();
const DATA_DIR =
  process.env["TWAIN_BENCH_DIR"] || path.join(os.homedir(), "data/mad4hatter_bench/pipeline_test_dataset");

function discoverBenchSamples(dir: string, maxSamples = 4): string[] {
  if (!fs.existsSync(dir)) return [];
  const entries = fs.readdirSync(dir).sort();
  const candidates: Array<{ sample: string; size: number }> = [];
  for (const name of entries) {
    if (!name.endsWith("_R1.fastq.gz")) continue;
    const sample = name.slice(0, -"_R1.fastq.gz".length);
    if (/neg|blank|water|ntc|undetermined/i.test(sample)) continue;
    const r2Path = path.join(dir, `${sample}_R2.fastq.gz`);
    if (fs.existsSync(r2Path)) {
      const size = fs.statSync(path.join(dir, name)).size;
      candidates.push({ sample, size });
    }
  }
  const d1 = candidates.filter((c) => c.sample.endsWith("_1A"));
  const byPool = d1.length >= maxSamples ? d1 : candidates;
  const sized = byPool.filter((c) => c.size >= 500_000);
  const pool = sized.length >= maxSamples ? sized : byPool;
  return pool
    .sort((a, b) => a.size - b.size || a.sample.localeCompare(b.sample))
    .slice(0, maxSamples)
    .map((c) => c.sample)
    .sort();
}

const BENCH_SAMPLES = discoverBenchSamples(DATA_DIR, 4);

const hasBench = fs.existsSync(NATIVE_BIN) && BENCH_SAMPLES.length === 4;

describe("twain-ts streaming end-to-end", () => {
  it.runIf(hasBench)(
    "matches native twain CLI byte-for-byte across all 8 outputs (including --contamination) and supports instant recall()",
    async () => {
      const ampliconInfoTsv = ensurePoolColumn(
        fs.readFileSync(path.join(REPO, "panel/D1.1/D1.1_amplicon_info.tsv"), "utf8"),
        "D1.1"
      );
      const referenceFasta = fs.readFileSync(path.join(REPO, "panel/D1.1/D1.1_reference.fasta"), "utf8");

      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "twain-ts-parity-"));
      try {
        // 1. Native CLI reference run (with --contamination)
        const ampPath = path.join(tmp, "amplicon_info.tsv");
        fs.writeFileSync(ampPath, ampliconInfoTsv);
        const derepDir = path.join(tmp, "derep");
        const outDir = path.join(tmp, "native_out");
        const annotDir = path.join(tmp, "native_annot");
        fs.mkdirSync(outDir, { recursive: true });
        fs.mkdirSync(annotDir, { recursive: true });

        for (const s of BENCH_SAMPLES) {
          execFileSync(
            NATIVE_BIN,
            [
              "demux",
              "-1",
              path.join(DATA_DIR, `${s}_R1.fastq.gz`),
              "-2",
              path.join(DATA_DIR, `${s}_R2.fastq.gz`),
              "-a",
              ampPath,
              "--reference",
              path.join(REPO, "panel/D1.1/D1.1_reference.fasta"),
              "--chemistry",
              "auto",
              "--derep-dir",
              derepDir,
            ],
            { cwd: tmp, stdio: "pipe" }
          );
        }
        const calPath = path.join(outDir, "calibration.tsv");
        execFileSync(
          NATIVE_BIN,
          [
            "calibrate-run",
            "--derep-dir",
            derepDir,
            "--amplicon-info",
            ampPath,
            "--reference",
            path.join(REPO, "panel/D1.1/D1.1_reference.fasta"),
            "--run-name",
            "TS_PARITY",
            "-t",
            "1",
            "-o",
            calPath,
          ],
          { stdio: "pipe" }
        );
        const clustersPath = path.join(outDir, "dada2.clusters.txt");
        execFileSync(
          NATIVE_BIN,
          [
            "call",
            "--derep-dir",
            derepDir,
            "--amplicon-info",
            ampPath,
            "--reference",
            path.join(REPO, "panel/D1.1/D1.1_reference.fasta"),
            "--run-name",
            "TS_PARITY",
            "--model",
            "--calibration",
            calPath,
            "--contamination",
            "-t",
            "1",
            "-o",
            clustersPath,
          ],
          { stdio: "pipe" }
        );
        execFileSync(
          NATIVE_BIN,
          [
            "annotate",
            "--clusters",
            clustersPath,
            "--reference",
            path.join(REPO, "panel/D1.1/D1.1_reference.fasta"),
            "--amplicon-info",
            ampPath,
            "-o",
            annotDir,
          ],
          { stdio: "pipe" }
        );

        // 2. Streaming twain-ts run
        const streamStats = { chunks: 0, bytes: 0 };
        const progress: PlateProgressEvent[] = [];
        const runner = await createNodeRunner();
        const session = await runner.runPlate({
          runName: "TS_PARITY",
          samples: BENCH_SAMPLES.map((sample) => ({
            sample,
            r1: openFastqChunkSource(path.join(DATA_DIR, `${sample}_R1.fastq.gz`), streamStats),
            r2: openFastqChunkSource(path.join(DATA_DIR, `${sample}_R2.fastq.gz`), streamStats),
          })),
          panel: { ampliconInfoTsv, referenceFasta },
          demux: { chemistry: "auto" },
          contamination: true,
          onProgress: (ev) => progress.push(ev),
        });

        try {
          const r = session.result;
          expect(streamStats.chunks).toBeGreaterThan(50);
          expect(progress.map((p) => p.stage)).toEqual([
            "demux",
            "demux",
            "demux",
            "demux",
            "calibrate",
            "call",
            "call",
            "call",
            "call",
            "contamination",
            "annotate",
          ]);

          // Byte-for-byte parity across all 8 outputs!
          expect(r.calibrationTsv).toBe(fs.readFileSync(calPath, "utf8"));
          expect(r.samplesTsv).toBe(fs.readFileSync(path.join(outDir, "samples.tsv"), "utf8"));
          expect(r.callsTsv).toBe(fs.readFileSync(path.join(outDir, "calls.tsv"), "utf8"));
          expect(r.flagsTsv).toBe(fs.readFileSync(path.join(outDir, "flags.tsv"), "utf8"));
          expect(r.contaminationTsv).toBe(fs.readFileSync(path.join(outDir, "contamination.tsv"), "utf8"));
          expect(r.annotate).not.toBeNull();
          expect(r.annotate!.alleleDataTsv).toBe(fs.readFileSync(path.join(annotDir, "allele_data.txt"), "utf8"));
          expect(r.annotate!.alleleDataCollapsedTsv).toBe(
            fs.readFileSync(path.join(annotDir, "allele_data_collapsed.txt"), "utf8")
          );
          expect(r.annotate!.alignmentsTsv).toBe(
            fs.readFileSync(path.join(annotDir, r.annotate!.alignmentsFilename), "utf8")
          );

          // Typed parsers & PMO stage read-count bridge
          const calls = parseCallsTsv(r.callsTsv);
          const samples = parseSamplesTsv(r.samplesTsv);
          const alleles = parseAlleleDataTsv(r.annotate!.alleleDataTsv);
          const stages = buildReadCountsByStage(r.demuxSummaries, r.callsTsv);
          expect(samples).toHaveLength(4);
          expect(calls.length).toBeGreaterThan(100);
          expect(alleles.length).toBeGreaterThan(0);
          expect(alleles.length).toBeLessThanOrEqual(calls.length);
          expect(stages).toHaveLength(4);
          for (const st of stages) {
            expect(st.inputPairs).toBeGreaterThan(0);
            expect(st.calledPairs).toBeGreaterThan(0);
            expect(st.keptPairs).toBeGreaterThanOrEqual(st.calledPairs);
          }
          for (const d of r.demuxSummaries) {
            expect(d.inputPairs).toBe(
              d.droppedNoFwdPrimer +
                d.droppedNoRevPrimer +
                d.droppedMismatchedPrimers +
                d.droppedAmbiguousPrimer +
                d.droppedPrimerDimer +
                d.demuxedPairs
            );
            expect(d.demuxedPairs).toBe(d.droppedShort + d.droppedPhix + d.filteredPairs);
            expect(d.pairsIn).toBe(
              d.pairsMerged +
                d.pairsJoined +
                d.pairsDroppedShort +
                d.pairsDroppedOverlap +
                d.pairsDroppedN +
                d.pairsDroppedEe
            );
          }

          // Instant recall() from stored Pass-1 scratch blobs (no FASTQ re-streaming)
          const recalled = await session.recall({ call: { log10p: 4.0 } });
          expect(recalled.timingsMs.demux).toBe(0);
          expect(recalled.timingsMs.calibrate).toBe(0);
          expect(parseCallsTsv(recalled.callsTsv).length).toBeGreaterThanOrEqual(calls.length);
        } finally {
          await session.dispose();
          runner.terminate();
        }
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    },
    60_000
  );
});

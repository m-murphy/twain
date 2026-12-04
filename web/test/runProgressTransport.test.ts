/**
 * The run progress view during a mixed ENA run: each in-flight sample's transport chip and live
 * download rate, the fallback reason, the run's download rate next to the demux rate, the ENA cap
 * note only while ENA FASTQ samples are in flight, and the notice when the breaker turns the fast path off.
 */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { RunProgressView } from "../src/components/RunProgressView";
import type { ActiveRunProgress, LiveSampleTelemetry, LiveWorkerSlot } from "../src/types";

const MiB = 1024 * 1024;

function sample(name: string, over: Partial<LiveSampleTelemetry> = {}): LiveSampleTelemetry {
  return { sample: name, role: "sample", totalBytes: 28 * MiB, bytesRead: 0, stage: "queued", workerIdx: null, ...over };
}
const lane = (workerIdx: number, sampleName: string | null): LiveWorkerSlot => ({
  workerIdx,
  sample: sampleName,
  phase: sampleName ? "demux" : "idle",
  progress: sampleName ? 0.3 : 0,
  wasmBytes: 0,
});

function progress(samples: LiveSampleTelemetry[], over: { downloadRate?: number; fastPathOff?: boolean } = {}): ActiveRunProgress {
  const inFlight = samples.filter((s) => s.stage === "demuxing");
  return {
    runId: "run_1",
    runName: "R",
    panelLabel: "Panel",
    priorLabel: "No prior",
    phase: "demux",
    completed: 0,
    total: samples.length,
    percent: 20,
    message: "Streaming & merging",
    startedAt: Date.now() - 10_000,
    etaSeconds: 60,
    demuxRateMBps: 4.2,
    activeWorkers: 4,
    peakWasmBytes: 0,
    telemetry: {
      targetCount: 10,
      poolNames: [],
      samples,
      workers: [0, 1, 2, 3].map((i) => lane(i, inFlight[i]?.sample ?? null)),
      funnel: { input: 0, kept: 0, noPrimer: 0, primerDimers: 0, primerMismatch: 0, shortOrPhix: 0, lowQuality: 0, unmerged: 0 },
      trace: [],
      poolStats: [],
      demuxDone: 0,
      callDone: 0,
      detectedChemistry: null,
      detectedPlatform: null,
      lastCompletedSample: null,
      isRecall: false,
      ...over,
    },
  };
}

const render = (p: ActiveRunProgress) =>
  renderToStaticMarkup(
    createElement(RunProgressView, { progress: p, queuedRuns: [], onCancel: () => {}, onRemoveQueued: () => {}, onClearQueue: () => {} })
  )
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;/g, "'")
    .replace(/\s+/g, " ");

const odpSample = (name: string, rate: number) =>
  sample(name, { stage: "demuxing", workerIdx: 0, transport: "aws-odp-sra", downloadBytes: 5 * MiB, downloadRate: rate });

describe("run progress transports", () => {
  it("shows ODP samples at MB/s, an ENA fallback at KB/s with its reason, and the ENA cap note while it runs", () => {
    const t = render(
      progress(
        [
          odpSample("SRR1", 12.3 * MiB),
          odpSample("SRR2", 9.8 * MiB),
          sample("SRR3", { stage: "demuxing", workerIdx: 2, transport: "ena-fastq", fallbackReason: "not-in-odp", downloadBytes: MiB, downloadRate: 850 * 1024 }),
          sample("SRR4"),
        ],
        { downloadRate: 23 * MiB }
      )
    );
    expect(t).toMatch(/SRR1 .*AWS Open Data · \.sra 12\.3 MB\/s/);
    expect(t).toMatch(/SRR2 .*AWS Open Data · \.sra 9\.8 MB\/s/);
    expect(t).toMatch(/SRR3 .*ENA · \.fastq\.gz 850 KB\/s .*not in AWS Open Data/);
    expect(t).toMatch(/4\.2 MB\/s .*23\.0 MB\/s download/);
    expect(t).toMatch(/ENA \.fastq\.gz downloads run 1 sample at a time/);
    expect(t).not.toMatch(/fast downloads are off/i);
  });

  it("drops the ENA cap note once no ENA FASTQ sample is in flight", () => {
    const t = render(progress([odpSample("SRR1", 12 * MiB), sample("SRR3", { stage: "demuxed", transport: "ena-fastq", fallbackReason: "not-in-odp" })]));
    expect(t).toContain("AWS Open Data · .sra");
    expect(t).not.toMatch(/sample at a time/);
  });

  it("shows no rate once a sample has finished downloading and is demuxing from disk", () => {
    const t = render(progress([sample("SRR1", { stage: "demuxing", workerIdx: 0, transport: "aws-odp-sra", downloadBytes: 20 * MiB })]));
    expect(t).toMatch(/AWS Open Data · \.sra/);
    expect(t).not.toMatch(/\.sra \d/);
  });

  it("says in one line when the breaker turned the fast path off for the rest of the run", () => {
    const t = render(progress([sample("SRR5", { stage: "demuxing", workerIdx: 0, transport: "ena-fastq", downloadRate: 600 * 1024 })], { fastPathOff: true }));
    expect(t).toMatch(/Fast downloads are off for the rest of this run: the SRA proxy didn't respond, so the remaining samples download from ENA\./);
  });
});

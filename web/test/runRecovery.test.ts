import { describe, expect, it } from "vitest";
import { newRunCheckpoint, type CheckpointEntry, type CheckpointStatus } from "../src/lib/runCheckpoint";
import { checkpointStatusLabel, classifyCheckpoints, planResume, resumedChip } from "../src/lib/runRecovery";
import type { NewRunCheckpoint } from "../src/lib/runCheckpoint";
import type { RemoteFastqFile } from "../src/types";
import { DEFAULT_RUN_OPTIONS } from "../src/types";

const NOW = 1_000_000;

function entry(runId: string, status: CheckpointStatus = "active", updatedAt = NOW - 60_000): CheckpointEntry {
  const checkpoint = {
    ...newRunCheckpoint({
      runId,
      runName: runId,
      status,
      queueOrder: 1,
      now: updatedAt,
      pairs: [],
      panel: { id: "p", label: "P", pools: [], targetCount: 1, isCustom: false },
      prior: null,
      options: DEFAULT_RUN_OPTIONS,
      sampleMeta: {},
    }),
  };
  return { ok: true, runId, checkpoint };
}

const state = (entries: CheckpointEntry[], env: Partial<Parameters<typeof classifyCheckpoints>[1]> = {}) =>
  Object.fromEntries(
    classifyCheckpoints(entries, {
      heldHere: new Set(),
      heldAnywhere: new Set(),
      savedRunIds: new Set(),
      now: NOW,
      ...env,
    }).map((c) => [c.runId, c.state])
  );

describe("classifyCheckpoints", () => {
  it("tells runs held here, held by another tab and held by nobody apart", () => {
    const entries = [entry("here"), entry("there"), entry("dead")];
    expect(state(entries, { heldHere: new Set(["here"]), heldAnywhere: new Set(["here", "there"]) })).toEqual({
      here: "running-here",
      there: "running-elsewhere",
      dead: "interrupted",
    });
  });

  it("keeps paused and queued checkpoints as they are", () => {
    expect(state([entry("p", "paused"), entry("q", "queued")])).toEqual({ p: "paused", q: "queued" });
  });

  it("without Web Locks, a heartbeat older than 45 s is interrupted and a fresh one is running elsewhere", () => {
    const entries = [entry("stale", "active", NOW - 46_000), entry("fresh", "active", NOW - 5_000)];
    expect(state(entries, { heldAnywhere: null })).toEqual({ stale: "interrupted", fresh: "running-elsewhere" });
  });

  it("treats a checkpoint next to a saved run record as a post-save leftover, unless a tab still holds it", () => {
    const entries = [entry("leftover"), entry("finishing")];
    expect(
      state(entries, { savedRunIds: new Set(["leftover", "finishing"]), heldAnywhere: new Set(["finishing"]) })
    ).toEqual({ leftover: "saved", finishing: "running-elsewhere" });
  });

  it("lists unreadable records as can't-resume", () => {
    expect(state([{ ok: false, runId: "bad", error: "unknown job" }])).toEqual({ bad: "unreadable" });
  });
});

describe("checkpointStatusLabel", () => {
  it("names each state the way the sidebar shows it, with N/M done", () => {
    const e = entry("r");
    if (!e.ok || e.checkpoint.job !== "new-run") throw new Error("fixture");
    const cp = {
      ...e.checkpoint,
      pairs: ["S1", "S2", "S3"].map((sample) => ({ sample, r1: local, r2: local, totalBytes: 2, detectedRole: "sample" as const })),
      completed: { S1: { demux: {} as never, evidenceByteLength: 1 } },
    };
    expect(checkpointStatusLabel({ runId: "r", state: "interrupted", checkpoint: cp })).toEqual({ chip: "Interrupted", progress: "1/3 done" });
    expect(checkpointStatusLabel({ runId: "r", state: "running-elsewhere", checkpoint: cp }).chip).toBe("Running in another tab");
    expect(checkpointStatusLabel({ runId: "r", state: "paused", checkpoint: cp }).chip).toBe("Paused");
    expect(checkpointStatusLabel({ runId: "r", state: "queued", checkpoint: cp }).chip).toBe("Queued");
    expect(checkpointStatusLabel({ runId: "r", state: "unreadable", error: "x" })).toEqual({ chip: "Can't resume", progress: null });
  });
});

const local = { kind: "local" as const, name: "x", size: 1, lastModified: 1 };

describe("planResume", () => {
  const remote = (kind: RemoteFastqFile["kind"], name: string): RemoteFastqFile =>
    ({
      basespace: { kind: "basespace", fileId: name, apiBase: "https://api.basespace.illumina.com", projectId: "P" },
      gdrive: { kind: "gdrive", fileId: name },
      s3: { kind: "s3", connectionId: "c", endpointHost: "h", bucket: "b", key: name, region: "r", addressing: "path" },
      presigned: { kind: "presigned", linkId: "link_x", displayUrl: `https://x.example/${name}` },
      ena: { kind: "ena", url: `https://ftp.sra.ebi.ac.uk/${name}`, runAccession: "SRR1", mate: 1 },
    })[kind] as RemoteFastqFile & { name: string; size: number };

  /** A checkpoint with one sample per source; `done` samples completed, `failed` ones failed. */
  function cp(stage: "demux" | "pass2", done: string[], failed: string[] = []): NewRunCheckpoint {
    const e = entry("r");
    if (!e.ok || e.checkpoint.job !== "new-run") throw new Error("fixture");
    const kinds = ["local", "basespace", "gdrive", "s3", "presigned"] as const;
    return {
      ...e.checkpoint,
      stage,
      pairs: kinds.map((k) => {
        const mate = (m: number) =>
          k === "local" ? { ...local, name: `${k}_${m}` } : { ...remote(k, `${k}_${m}`), name: `${k}_${m}`, size: 1 };
        return { sample: k, r1: mate(1), r2: mate(2), totalBytes: 2, detectedRole: "sample" as const };
      }),
      completed: Object.fromEntries(done.map((s) => [s, { demux: {} as never, evidenceByteLength: 1 }])),
      failedSamples: failed.map((sample) => ({ sample, error: "x" })),
    };
  }

  it("an interrupted Pass 2 checkpoint needs nothing, whatever its sources, and resumes on its own", () => {
    const c = cp("pass2", ["local", "basespace", "gdrive", "s3"], ["presigned"]);
    for (const online of [true, false]) {
      expect(planResume({ runId: "r", state: "interrupted", checkpoint: c }, { online })).toEqual({
        completedCount: 4,
        totalCount: 5,
        remaining: [],
        requirements: [],
        auto: true,
      });
    }
  });

  it("never resumes a paused Pass 2 checkpoint on its own", () => {
    const c = cp("pass2", ["local", "basespace", "gdrive", "s3", "presigned"]);
    expect(planResume({ runId: "r", state: "paused", checkpoint: c }, { online: true }).auto).toBe(false);
  });

  it("a Pass 1 checkpoint lists its remaining samples in staging order and isn't resumed automatically", () => {
    const plan = planResume({ runId: "r", state: "interrupted", checkpoint: cp("demux", ["gdrive"], ["s3"]) }, { online: true });
    expect(plan).toMatchObject({ completedCount: 1, totalCount: 5, remaining: ["local", "basespace", "presigned"], auto: false });
  });
});

describe("resumedChip", () => {
  it("labels a resumed run's progress with what was already done", () => {
    expect(resumedChip({ completed: 3, total: 4 })).toBe("Resumed (3/4 done)");
    expect(resumedChip(undefined)).toBeNull();
  });
});

import { describe, expect, it } from "vitest";
import { newRunCheckpoint, type CheckpointEntry, type CheckpointStatus } from "../src/lib/runCheckpoint";
import { classifyCheckpoints } from "../src/lib/runRecovery";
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

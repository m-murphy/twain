import { describe, expect, it } from "vitest";
import { newRunCheckpoint, type CheckpointEntry, type CheckpointStatus } from "../src/lib/runCheckpoint";
import {
  blockedMessage,
  checkpointStatusLabel,
  classifyCheckpoints,
  planResume,
  presignedRebindSummary,
  rebindLocal,
  rebindPresigned,
  rebindSummary,
  reconnectActionLabel,
  reconnectDescriptors,
  requirementMessage,
  resumedChip,
  type ReconnectRequirement,
  type ResumeEnv,
} from "../src/lib/runRecovery";
import { withPresignedLinks, type NewRunCheckpoint } from "../src/lib/runCheckpoint";
import { createPresignedLinkStore } from "../src/lib/remote/presignedLinkStore";
import type { PresignedRemoteFastq, RemoteFastqFile } from "../src/types";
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
    expect(checkpointStatusLabel({ runId: "r", state: "paused", checkpoint: { ...cp, lastError: "boom" } })).toEqual({ chip: "Failed", progress: "1/3 done" });
    expect(checkpointStatusLabel({ runId: "r", state: "unreadable", error: "x" })).toEqual({ chip: "Can't resume", progress: null });
  });
});

const local = { kind: "local" as const, name: "x", size: 1, lastModified: 1 };

/** A browser with every capability (folder handles, every reconnect), online or not. */
const env = (online: boolean, caps: Partial<Omit<ResumeEnv, "online">> = {}): ResumeEnv => ({
  online,
  directoryHandles: true,
  reconnectable: new Set(["basespace", "gdrive", "s3"]),
  ...caps,
});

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
    const kinds = ["local", "basespace", "gdrive", "s3", "presigned", "ena"] as const;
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
    const c = cp("pass2", ["local", "basespace", "gdrive", "s3", "ena"], ["presigned"]);
    for (const online of [true, false]) {
      expect(planResume({ runId: "r", state: "interrupted", checkpoint: c }, env(online))).toEqual({
        completedCount: 5,
        totalCount: 6,
        remaining: [],
        requirements: [],
        auto: true,
      });
    }
  });

  it("never resumes a checkpoint on its own when nothing is left and nothing finished (every sample failed)", () => {
    const c = cp("demux", [], ["local", "basespace", "gdrive", "s3", "presigned", "ena"]);
    expect(planResume({ runId: "r", state: "interrupted", checkpoint: c }, env(true))).toMatchObject({
      remaining: [],
      requirements: [],
      auto: false,
    });
  });

  it("never resumes a paused Pass 2 checkpoint on its own", () => {
    const c = cp("pass2", ["local", "basespace", "gdrive", "s3", "presigned", "ena"]);
    expect(planResume({ runId: "r", state: "paused", checkpoint: c }, env(true)).auto).toBe(false);
  });

  it("a Pass 1 checkpoint lists one requirement per unmet source, covering only remaining samples", () => {
    const plan = planResume({ runId: "r", state: "interrupted", checkpoint: cp("demux", ["gdrive"], ["s3"]) }, env(true));
    expect(plan).toEqual({
      completedCount: 1,
      totalCount: 6,
      remaining: ["local", "basespace", "presigned", "ena"],
      requirements: [
        { kind: "local-reselect", samples: ["local"] },
        { kind: "reconnect", provider: "basespace", samples: ["basespace"] },
        { kind: "presigned-repaste", samples: ["presigned"] },
      ],
      auto: false,
    });
  });

  it("asks for folder permission instead of re-selecting when the folder's handle is stored", () => {
    const c = { ...cp("demux", ["basespace", "gdrive", "s3", "presigned", "ena"]), localSource: "directory-handle" as const };
    expect(planResume({ runId: "r", state: "interrupted", checkpoint: c }, env(true)).requirements).toEqual([
      { kind: "local-permission", samples: ["local"] },
    ]);
  });

  it("asks to re-select instead when this browser has no folder-handle API, even with a stored handle", () => {
    const c = { ...cp("demux", ["basespace", "gdrive", "s3", "presigned", "ena"]), localSource: "directory-handle" as const };
    expect(planResume({ runId: "r", state: "interrupted", checkpoint: c }, env(true, { directoryHandles: false })).requirements).toEqual([
      { kind: "local-reselect", samples: ["local"] },
    ]);
  });

  it("a provider this browser can't reconnect blocks the resume instead of offering a dead button", () => {
    const c = cp("demux", ["local", "basespace", "presigned", "ena"]);
    const plan = planResume({ runId: "r", state: "interrupted", checkpoint: c }, env(true, { reconnectable: new Set(["gdrive"]) }));
    expect(plan.requirements).toEqual([
      { kind: "reconnect", provider: "gdrive", samples: ["gdrive"] },
      { kind: "blocked", reason: "reconnect-unavailable", provider: "s3" },
    ]);
    expect(plan.auto).toBe(false);
    expect(blockedMessage({ kind: "blocked", reason: "reconnect-unavailable", provider: "s3" }, c)).toBe(
      "this browser can't reconnect to S3, which the remaining samples download from"
    );
  });

  it("an interrupted ENA run in Pass 1 resumes on its own, and while offline it waits for the network", () => {
    const c = cp("demux", ["local", "basespace", "gdrive", "s3", "presigned"]);
    const online = planResume({ runId: "r", state: "interrupted", checkpoint: c }, env(true));
    expect(online).toMatchObject({ remaining: ["ena"], requirements: [], auto: true });
    const offline = planResume({ runId: "r", state: "interrupted", checkpoint: c }, env(false));
    expect(offline).toMatchObject({ remaining: ["ena"], requirements: [{ kind: "online" }], auto: true });
    expect(planResume({ runId: "r", state: "paused", checkpoint: c }, env(true)).auto).toBe(false);
  });

  it("S3 remaining samples need a reconnect before dispatch (the S3 resolver would fail them, not pause)", () => {
    const c = cp("demux", ["local", "basespace", "gdrive", "presigned", "ena"]);
    const plan = planResume({ runId: "r", state: "interrupted", checkpoint: c }, env(true));
    expect(plan.requirements).toEqual([{ kind: "reconnect", provider: "s3", samples: ["s3"] }]);
    expect(plan.auto).toBe(false);
  });

  it("names the remaining samples' descriptors a provider must reconnect for, and labels the button", () => {
    const c = cp("demux", ["local", "gdrive", "presigned", "ena"]);
    const plan = planResume({ runId: "r", state: "paused", checkpoint: c }, env(true));
    const [bs, s3] = plan.requirements.filter((r): r is ReconnectRequirement => r.kind === "reconnect");
    expect(bs).toEqual({ kind: "reconnect", provider: "basespace", samples: ["basespace"] });
    expect(reconnectDescriptors(c, bs!).map((d) => d.name)).toEqual(["basespace_1", "basespace_2"]);
    expect(reconnectDescriptors(c, s3!).map((d) => d.kind)).toEqual(["s3", "s3"]);
    expect(reconnectActionLabel(bs!, plan)).toBe("Reconnect BaseSpace & Resume (4/6 done)");
    expect(reconnectActionLabel({ kind: "reconnect", provider: "gdrive", samples: ["x"] }, plan)).toBe(
      "Reconnect Google Drive & Resume (4/6 done)"
    );
  });

  it("a deleted custom panel or prior blocks the resume", () => {
    const c = cp("pass2", ["local", "basespace", "gdrive", "s3", "presigned", "ena"]);
    for (const reason of ["panel-missing", "prior-missing"] as const) {
      expect(planResume({ runId: "r", state: "interrupted", checkpoint: c }, env(true), { blocked: reason })).toMatchObject({
        requirements: [{ kind: "blocked", reason }],
        auto: false,
      });
    }
  });
});

describe("resumedChip", () => {
  it("labels a resumed run's progress with what was already done", () => {
    expect(resumedChip({ completed: 3, total: 4 })).toBe("Resumed (3/4 done)");
    expect(resumedChip(undefined)).toBeNull();
  });
});

describe("resume card copy", () => {
  it("says why a blocked run can't resume and what each requirement needs", () => {
    const e = entry("r");
    if (!e.ok || e.checkpoint.job !== "new-run") throw new Error("fixture");
    const cp = { ...e.checkpoint, panel: { ...e.checkpoint.panel, label: "My panel", isCustom: true }, prior: { id: "p1", name: "Lab prior", contentHash: "h" } };
    expect(blockedMessage({ kind: "blocked", reason: "panel-missing" }, cp)).toBe("the custom panel 'My panel' was deleted");
    expect(blockedMessage({ kind: "blocked", reason: "prior-missing" }, cp)).toBe("the prior 'Lab prior' was deleted");
    expect(requirementMessage({ kind: "reconnect", provider: "basespace", samples: ["a", "b"] })).toBe(
      "Reconnect BaseSpace to download the 2 remaining samples."
    );
    expect(requirementMessage({ kind: "local-reselect", samples: ["a"] })).toBe("Re-select the folder to resume the 1 remaining sample.");
  });
});

describe("rebindLocal", () => {
  const fp = (name: string, size: number, relativePath?: string) => ({
    kind: "local" as const,
    name,
    size,
    lastModified: 1,
    ...(relativePath ? { relativePath } : {}),
  });
  const file = (name: string, size: number) => new File([new Uint8Array(size)], name);

  /** Samples A and B, each with R1/R2 fingerprints under `run1/<sample>/`. */
  function localCp(opts: { done?: string[]; failed?: string[]; paths?: boolean } = {}): NewRunCheckpoint {
    const e = entry("r");
    if (!e.ok || e.checkpoint.job !== "new-run") throw new Error("fixture");
    const withPath = opts.paths ?? true;
    const pair = (sample: string, size: number) => ({
      sample,
      r1: fp(`${sample}_R1.fastq.gz`, size, withPath ? `run1/${sample}/${sample}_R1.fastq.gz` : undefined),
      r2: fp(`${sample}_R2.fastq.gz`, size + 1, withPath ? `run1/${sample}/${sample}_R2.fastq.gz` : undefined),
      totalBytes: 2 * size + 1,
      detectedRole: "sample" as const,
    });
    return {
      ...e.checkpoint,
      localSource: "directory-handle",
      pairs: [pair("A", 10), pair("B", 20)],
      completed: Object.fromEntries((opts.done ?? []).map((s) => [s, { demux: {} as never, evidenceByteLength: 1 }])),
      failedSamples: (opts.failed ?? []).map((sample) => ({ sample, error: "x" })),
    };
  }

  it("binds each remaining sample's mates by relative path and size", () => {
    // Two files share a name: only the relative path tells them apart.
    const a1 = file("A_R1.fastq.gz", 10);
    const a1Elsewhere = file("A_R1.fastq.gz", 10);
    const a2 = file("A_R2.fastq.gz", 11);
    const b1 = file("B_R1.fastq.gz", 20);
    const b2 = file("B_R2.fastq.gz", 21);
    const paths = new Map<File, string>([
      [a1Elsewhere, "run1/old/A_R1.fastq.gz"],
      [a1, "run1/A/A_R1.fastq.gz"],
      [a2, "run1/A/A_R2.fastq.gz"],
      [b1, "run1/B/B_R1.fastq.gz"],
      [b2, "run1/B/B_R2.fastq.gz"],
    ]);
    const result = rebindLocal(localCp(), [...paths.keys()], (f) => paths.get(f));
    expect(result.bound.get("A")?.r1).toBe(a1);
    expect(result.bound.get("A")?.r2).toBe(a2);
    expect(result.bound.get("B")).toEqual({ r1: b1, r2: b2 });
    expect(result.missing).toEqual([]);
    expect(result.sizeMismatch).toEqual([]);
  });

  it("falls back to name and size when a side has no path (a file input, or a moved folder)", () => {
    const files = ["A_R1.fastq.gz:10", "A_R2.fastq.gz:11", "B_R1.fastq.gz:20", "B_R2.fastq.gz:21"].map((s) => {
      const [name, size] = s.split(":");
      return file(name!, Number(size));
    });
    // No paths on the files: matched by name and size.
    expect([...rebindLocal(localCp(), files, () => undefined).bound.keys()]).toEqual(["A", "B"]);
    // No paths in the checkpoint.
    expect([...rebindLocal(localCp({ paths: false }), files, (f) => `run1/${f.name}`).bound.keys()]).toEqual(["A", "B"]);
  });

  it("when both sides have paths, matches by path only: no other same-named file is bound", () => {
    const a1 = file("A_R1.fastq.gz", 10);
    const a2 = file("A_R2.fastq.gz", 11);
    const b1 = file("B_R1.fastq.gz", 20);
    const b2 = file("B_R2.fastq.gz", 21);
    const paths = new Map<File, string>([
      [a1, "renamed/A/A_R1.fastq.gz"],
      [a2, "renamed/A/A_R2.fastq.gz"],
      [b1, "run1/B/B_R1.fastq.gz"],
      [b2, "run1/B/B_R2.fastq.gz"],
    ]);
    const result = rebindLocal(localCp(), [...paths.keys()], (f) => paths.get(f));
    // A's files sit at other paths (same names and sizes): missing, never bound by name.
    expect([...result.bound.keys()]).toEqual(["B"]);
    expect(result.missing).toEqual([
      { sample: "A", mate: "r1", name: "A_R1.fastq.gz", size: 10 },
      { sample: "A", mate: "r2", name: "A_R2.fastq.gz", size: 11 },
    ]);
    expect(result.sizeMismatch).toEqual([]);
  });

  it("a file at the stored path with another size is a size mismatch, even when a same-named file elsewhere has the right size", () => {
    const atPath = file("A_R1.fastq.gz", 99);
    const elsewhere = file("A_R1.fastq.gz", 10);
    const a2 = file("A_R2.fastq.gz", 11);
    const paths = new Map<File, string>([
      [atPath, "run1/A/A_R1.fastq.gz"],
      [elsewhere, "run1/old/A_R1.fastq.gz"],
      [a2, "run1/A/A_R2.fastq.gz"],
    ]);
    const result = rebindLocal(localCp(), [...paths.keys()], (f) => paths.get(f));
    expect(result.bound.has("A")).toBe(false);
    expect(result.sizeMismatch).toEqual([{ sample: "A", mate: "r1", name: "A_R1.fastq.gz", size: 10, actualSize: 99 }]);
  });

  it("never binds a file whose size differs, and reports it apart from missing files", () => {
    const files = [file("A_R1.fastq.gz", 10), file("A_R2.fastq.gz", 99), file("B_R1.fastq.gz", 20)];
    const result = rebindLocal(localCp(), files, () => undefined);
    expect([...result.bound.keys()]).toEqual([]);
    expect(result.sizeMismatch).toEqual([{ sample: "A", mate: "r2", name: "A_R2.fastq.gz", size: 11, actualSize: 99 }]);
    expect(result.missing).toEqual([{ sample: "B", mate: "r2", name: "B_R2.fastq.gz", size: 21 }]);
  });

  it("ignores completed and failed samples", () => {
    const result = rebindLocal(localCp({ done: ["A"] }), [], () => undefined);
    expect(result.missing.map((m) => m.sample)).toEqual(["B", "B"]);
    const none = rebindLocal(localCp({ done: ["A"], failed: ["B"] }), [], () => undefined);
    expect(none).toEqual({ kind: "local", bound: new Map(), missing: [], sizeMismatch: [] });
  });
});

describe("rebindSummary", () => {
  it("says how many samples were found and lists each missing or wrong-sized file", () => {
    const result = {
      kind: "local" as const,
      bound: new Map([["A", { r1: new File([], "a"), r2: new File([], "b") }]]),
      missing: [{ sample: "B", mate: "r2" as const, name: "B_R2.fastq.gz", size: 21 }],
      sizeMismatch: [{ sample: "C", mate: "r1" as const, name: "C_R1.fastq.gz", size: 10, actualSize: 99 }],
    };
    expect(rebindSummary(result)).toEqual({
      found: "Found files for 1 sample.",
      missing: ["B_R2.fastq.gz (sample B) wasn't found."],
      sizeMismatch: ["C_R1.fastq.gz (sample C) is 99 B, expected 10 B."],
      complete: false,
    });
    expect(rebindSummary({ kind: "local", bound: new Map(), missing: [], sizeMismatch: [] }).complete).toBe(true);
  });
});

describe("rebindPresigned", () => {
  const HOST = "https://bucket.s3.amazonaws.com/run1";
  const signed = (name: string, sig = "abc") => `${HOST}/${name}?X-Amz-Signature=${sig}&X-Amz-Expires=3600`;
  const desc = (name: string): PresignedRemoteFastq => ({
    kind: "presigned",
    name,
    size: 100,
    linkId: `link_old_${name}`,
    displayUrl: `${HOST}/${name}`,
    sourceAttributes: { host: "bucket.s3.amazonaws.com" },
  });

  /** Samples A, B and C from presigned links; `done`/`failed` as in a real checkpoint. */
  function presignedCp(opts: { done?: string[]; failed?: string[] } = {}): NewRunCheckpoint {
    const e = entry("r");
    if (!e.ok || e.checkpoint.job !== "new-run") throw new Error("fixture");
    const pair = (sample: string) => ({
      sample,
      r1: desc(`${sample}_R1.fastq.gz`),
      r2: desc(`${sample}_R2.fastq.gz`),
      totalBytes: 200,
      detectedRole: "sample" as const,
    });
    return {
      ...e.checkpoint,
      pairs: [pair("A"), pair("B"), pair("C")],
      completed: Object.fromEntries((opts.done ?? []).map((s) => [s, { demux: {} as never, evidenceByteLength: 1 }])),
      failedSamples: (opts.failed ?? []).map((sample) => ({ sample, error: "x" })),
    };
  }

  it("matches pasted links to remaining samples by file name and gives them fresh link ids", () => {
    const store = createPresignedLinkStore();
    // Pasted in a different order, with a fresh signature; A is already done.
    const urls = [signed("C_R2.fastq.gz", "new"), signed("B_R1.fastq.gz", "new"), signed("C_R1.fastq.gz", "new"), signed("B_R2.fastq.gz", "new")];
    const result = rebindPresigned(presignedCp({ done: ["A"] }), urls, store);
    expect([...result.bound.keys()]).toEqual(["B", "C"]);
    const b1 = result.bound.get("B")!.r1 as PresignedRemoteFastq;
    expect(b1).toMatchObject({ kind: "presigned", name: "B_R1.fastq.gz", size: 100, displayUrl: `${HOST}/B_R1.fastq.gz` });
    expect(b1.linkId).not.toBe("link_old_B_R1.fastq.gz");
    expect(store.get(b1.linkId)).toBe(signed("B_R1.fastq.gz", "new"));
    expect(result.missing).toEqual([]);
    expect(result.duplicates).toEqual([]);
    expect(result.extra).toEqual([]);
  });

  it("matches on the file name even when the link's host or folder changed", () => {
    const store = createPresignedLinkStore();
    const urls = ["https://other.example/x/C_R1.fastq.gz?sig=1", "https://other.example/y/C_R2.fastq.gz?sig=2"];
    const result = rebindPresigned(presignedCp({ done: ["A", "B"] }), urls, store);
    expect((result.bound.get("C")!.r2 as PresignedRemoteFastq).displayUrl).toBe("https://other.example/y/C_R2.fastq.gz");
  });

  it("lists remaining files with no link, and binds a sample only when both mates have one", () => {
    const store = createPresignedLinkStore();
    const result = rebindPresigned(presignedCp({ failed: ["C"] }), [signed("A_R1.fastq.gz"), signed("A_R2.fastq.gz"), signed("B_R1.fastq.gz")], store);
    expect([...result.bound.keys()]).toEqual(["A"]);
    expect(result.missing).toEqual([{ sample: "B", mate: "r2", name: "B_R2.fastq.gz" }]);
    // B's R1 link isn't kept anywhere: B doesn't resume from it.
    const kept = ["A_R1.fastq.gz", "A_R2.fastq.gz"].map((n) => (result.bound.get("A")![n.includes("R1") ? "r1" : "r2"] as PresignedRemoteFastq).linkId);
    expect(kept.map((id) => store.get(id))).toEqual([signed("A_R1.fastq.gz"), signed("A_R2.fastq.gz")]);
  });

  it("flags a file name pasted twice with different links and binds neither", () => {
    const store = createPresignedLinkStore();
    const urls = [signed("A_R1.fastq.gz", "one"), signed("A_R1.fastq.gz", "two"), signed("A_R2.fastq.gz"), signed("A_R2.fastq.gz")];
    const result = rebindPresigned(presignedCp({ done: ["B", "C"] }), urls, store);
    expect(result.bound.size).toBe(0);
    // The exact same link pasted twice isn't a conflict.
    expect(result.duplicates).toEqual([{ sample: "A", mate: "r1", name: "A_R1.fastq.gz", count: 2 }]);
    expect(result.missing).toEqual([]);
  });

  it("ignores extra links (completed samples, other files) and reports them redacted", () => {
    const store = createPresignedLinkStore();
    const urls = [signed("A_R1.fastq.gz"), signed("A_R2.fastq.gz"), signed("B_R1.fastq.gz"), signed("B_R2.fastq.gz"), signed("Z_R1.fastq.gz")];
    const result = rebindPresigned(presignedCp({ done: ["A"], failed: ["C"] }), urls, store);
    expect([...result.bound.keys()]).toEqual(["B"]);
    expect(result.extra).toEqual([`${HOST}/A_R1.fastq.gz`, `${HOST}/A_R2.fastq.gz`, `${HOST}/Z_R1.fastq.gz`]);
  });

  it("puts no signed URL or query string in the result or the checkpoint patch", () => {
    const store = createPresignedLinkStore();
    const cp = presignedCp({ done: ["A"] });
    const urls = ["B_R1", "B_R2", "C_R1", "C_R2", "A_R1"].map((s) => signed(`${s}.fastq.gz`, "SECRET"));
    const result = rebindPresigned(cp, urls, store);
    const patched = withPresignedLinks(cp, result.bound, NOW);
    for (const text of [JSON.stringify({ ...result, bound: [...result.bound] }), JSON.stringify(patched)]) {
      expect(text).not.toContain("SECRET");
      expect(text).not.toContain("?");
      expect(text).not.toContain("X-Amz");
    }
    // The patch swaps only remaining samples' presigned mates for the fresh link ids.
    expect(patched.pairs[0]).toEqual(cp.pairs[0]);
    expect((patched.pairs[1]!.r1 as PresignedRemoteFastq).linkId).toBe((result.bound.get("B")!.r1 as PresignedRemoteFastq).linkId);
    expect(patched.updatedAt).toBe(NOW);
  });
});

describe("presignedRebindSummary", () => {
  it("says how many samples were found and lists missing, duplicated and extra links", () => {
    const d = { kind: "presigned" as const, name: "a", size: 1, linkId: "l", displayUrl: "https://x/a" };
    expect(
      presignedRebindSummary({
        kind: "presigned",
        bound: new Map([["A", { r1: d, r2: d }]]),
        missing: [{ sample: "B", mate: "r2", name: "B_R2.fastq.gz" }],
        duplicates: [{ sample: "C", mate: "r1", name: "C_R1.fastq.gz", count: 2 }],
        extra: ["https://x/Z_R1.fastq.gz"],
      })
    ).toEqual({
      found: "Found links for 1 sample.",
      missing: ["B_R2.fastq.gz (sample B) has no link."],
      sizeMismatch: [],
      duplicates: ["C_R1.fastq.gz (sample C) was pasted 2 times with different links. Paste one."],
      extra: ["https://x/Z_R1.fastq.gz"],
      complete: false,
    });
  });
});

describe("the checkpoint card's Discard", () => {
  it("is hidden while the run executes in any tab, this one included", async () => {
    const { canDiscardCheckpoint } = await import("../src/lib/runRecovery");
    expect(canDiscardCheckpoint("running-here")).toBe(false);
    expect(canDiscardCheckpoint("running-elsewhere")).toBe(false);
    for (const s of ["paused", "interrupted", "queued"] as const) expect(canDiscardCheckpoint(s)).toBe(true);
  });
});

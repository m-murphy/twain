/**
 * Run recovery planner: pure decisions about stored run checkpoints. `classifyCheckpoints` says
 * what each one is right now; `planResume`, `rebindLocal` and `rebindPresigned` (tickets 03–10)
 * say what resuming one needs.
 */
import { checkpointProgress, type CheckpointEntry, type RunCheckpoint } from "./runCheckpoint";
import { HEARTBEAT_STALE_MS } from "./runLease";

export type CheckpointState =
  | "queued"
  | "running-here"
  | "running-elsewhere"
  | "paused"
  | "interrupted"
  | "unreadable"
  /** Its run record is already saved: a crash between saving and cleaning up. Never shown. */
  | "saved";

export type ClassifiedCheckpoint =
  | { runId: string; state: Exclude<CheckpointState, "unreadable">; checkpoint: RunCheckpoint }
  | { runId: string; state: "unreadable" | "saved"; checkpoint?: undefined; error: string };

export interface LeaseSnapshot {
  /** Run IDs this tab is executing. */
  heldHere: ReadonlySet<string>;
  /** Run IDs whose Web Lock any tab holds; `null` without Web Locks (heartbeats decide). */
  heldAnywhere: ReadonlySet<string> | null;
  /** Run IDs with a saved run record. */
  savedRunIds: ReadonlySet<string>;
  now: number;
}

export function classifyCheckpoints(entries: readonly CheckpointEntry[], env: LeaseSnapshot): ClassifiedCheckpoint[] {
  return entries.map((e): ClassifiedCheckpoint => {
    const runId = e.runId;
    const here = env.heldHere.has(runId);
    const lockedElsewhere = !here && (env.heldAnywhere?.has(runId) ?? false);
    if (!e.ok) {
      if (env.savedRunIds.has(runId) && !here && !lockedElsewhere) return { runId, state: "saved", error: e.error };
      return { runId, state: "unreadable", error: e.error };
    }
    const checkpoint = e.checkpoint;
    if (here) return { runId, state: "running-here", checkpoint };
    if (lockedElsewhere) return { runId, state: "running-elsewhere", checkpoint };
    if (env.savedRunIds.has(runId)) return { runId, state: "saved", checkpoint };
    if (checkpoint.status === "queued") return { runId, state: "queued", checkpoint };
    if (checkpoint.status === "paused") return { runId, state: "paused", checkpoint };
    if (env.heldAnywhere === null && env.now - checkpoint.updatedAt < HEARTBEAT_STALE_MS) {
      return { runId, state: "running-elsewhere", checkpoint };
    }
    return { runId, state: "interrupted", checkpoint };
  });
}

const CHIPS: Record<CheckpointState, string> = {
  queued: "Queued",
  "running-here": "Running",
  "running-elsewhere": "Running in another tab",
  paused: "Paused",
  interrupted: "Interrupted",
  unreadable: "Can't resume",
  saved: "Saved",
};

/** The sidebar status chip and "N/M done" for a classified checkpoint. */
export function checkpointStatusLabel(c: ClassifiedCheckpoint): { chip: string; progress: string | null } {
  if (!c.checkpoint || c.checkpoint.job !== "new-run") return { chip: CHIPS[c.state], progress: null };
  const { completed, total } = checkpointProgress(c.checkpoint);
  return { chip: CHIPS[c.state], progress: `${completed}/${total} done` };
}

/** Something the user must do before a checkpoint can continue. */
export type ResumeRequirement =
  /** ENA while offline: wait, don't fail. */
  | { kind: "online" }
  | { kind: "reconnect"; provider: "basespace" | "gdrive" | "s3"; samples: string[] }
  /** Local folder handle stored: re-grant read permission. */
  | { kind: "local-permission"; samples: string[] }
  /** No handle: re-select the files. */
  | { kind: "local-reselect"; samples: string[] }
  | { kind: "presigned-repaste"; samples: string[] }
  | { kind: "blocked"; reason: "panel-missing" | "prior-missing" | "target-run-missing" };

/** What the planner knows about this tab. Later tickets add capability flags here. */
export interface ResumeEnv {
  online: boolean;
}

export interface ResumePlan {
  completedCount: number;
  totalCount: number;
  /** Samples neither completed nor failed, in staging order. */
  remaining: string[];
  /** Unmet requirements; they only ever cover remaining samples. */
  requirements: ResumeRequirement[];
  /** Resume without a click (interrupted, and nothing needed but possibly the network). */
  auto: boolean;
}

/** A readable checkpoint with its classified state. */
export type PlannableCheckpoint = Extract<ClassifiedCheckpoint, { checkpoint: RunCheckpoint }>;

/**
 * What resuming a checkpoint needs. A Pass 2 checkpoint has every sample's evidence on disk, so it
 * needs nothing whatever its sources. Pass 1 requirements (and Pass 1 auto-resume) arrive in 04.
 */
export function planResume(c: PlannableCheckpoint, _env: ResumeEnv): ResumePlan {
  const cp = c.checkpoint;
  if (cp.job !== "new-run") {
    return { completedCount: 0, totalCount: 0, remaining: [], requirements: [], auto: false };
  }
  const { completed, total } = checkpointProgress(cp);
  const failed = new Set(cp.failedSamples.map((f) => f.sample));
  const remaining = cp.pairs.map((p) => p.sample).filter((s) => !cp.completed[s] && !failed.has(s));
  const requirements: ResumeRequirement[] = [];
  const pass2 = cp.stage === "pass2";
  return {
    completedCount: completed,
    totalCount: total,
    remaining,
    requirements,
    auto: c.state === "interrupted" && pass2 && remaining.length === 0 && requirements.every((r) => r.kind === "online"),
  };
}

/** The run progress chip for a run resumed from a checkpoint ("Resumed (N/M done)"), else `null`. */
export function resumedChip(resumed: { completed: number; total: number } | undefined): string | null {
  return resumed ? `Resumed (${resumed.completed}/${resumed.total} done)` : null;
}

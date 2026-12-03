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

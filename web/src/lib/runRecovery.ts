/**
 * Run recovery planner: pure decisions about stored run checkpoints. `classifyCheckpoints` says
 * what each one is right now; `planResume`, `rebindLocal` and `rebindPresigned` (tickets 03–10)
 * say what resuming one needs.
 */
import {
  checkpointProgress,
  type CheckpointEntry,
  type CheckpointInput,
  type NewRunCheckpoint,
  type RunCheckpoint,
} from "./runCheckpoint";
import { HEARTBEAT_STALE_MS } from "./runLease";
import type { RemoteFastqFile } from "../types";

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

export type BlockedReason = Extract<ResumeRequirement, { kind: "blocked" }>["reason"];

/** What the caller found out about one checkpoint outside the planner (its panel and prior still exist). */
export interface CheckpointFacts {
  blocked?: BlockedReason | null;
}

export interface ResumePlan {
  completedCount: number;
  totalCount: number;
  /** Samples neither completed nor failed, in staging order. */
  remaining: string[];
  /** Unmet requirements; they only ever cover remaining samples. */
  requirements: ResumeRequirement[];
  /**
   * Resume without a click: interrupted, and nothing needed but possibly the network (it then
   * waits for the browser to come online).
   */
  auto: boolean;
}

/** A readable checkpoint with its classified state. */
export type PlannableCheckpoint = Extract<ClassifiedCheckpoint, { checkpoint: RunCheckpoint }>;

type SourceRequirement = Exclude<ResumeRequirement, { kind: "online" } | { kind: "blocked" }>;
type SourceNeed = SourceRequirement extends infer R ? (R extends { samples: string[] } ? Omit<R, "samples"> : never) : never;

/** The requirement a remaining sample's source adds, or `null` when the checkpoint holds all it needs. */
function sourceRequirement(input: CheckpointInput, cp: NewRunCheckpoint): SourceNeed | "online" | null {
  switch (input.kind) {
    case "local":
      return { kind: cp.localSource === "directory-handle" ? "local-permission" : "local-reselect" };
    case "basespace":
    case "gdrive":
    case "s3":
      return { kind: "reconnect", provider: input.kind };
    case "presigned":
      return { kind: "presigned-repaste" };
    case "ena":
      return "online";
    default:
      return null;
  }
}

const requirementKey = (r: SourceNeed) => (r.kind === "reconnect" ? `reconnect:${r.provider}` : r.kind);

/**
 * What resuming a checkpoint needs. Requirements cover only remaining samples: completed samples
 * have their evidence on disk, so a Pass 2 checkpoint needs nothing whatever its sources. ENA URLs
 * are public, so an ENA sample only needs the network; every other source needs the user (local
 * files are gone, credentials and signed URLs died with the tab). One requirement per unmet source,
 * in order of first appearance.
 */
export function planResume(c: PlannableCheckpoint, env: ResumeEnv, facts: CheckpointFacts = {}): ResumePlan {
  const cp = c.checkpoint;
  if (cp.job !== "new-run") {
    return { completedCount: 0, totalCount: 0, remaining: [], requirements: [], auto: false };
  }
  const { completed, total } = checkpointProgress(cp);
  const failed = new Set(cp.failedSamples.map((f) => f.sample));
  const remainingPairs = cp.pairs.filter((p) => !cp.completed[p.sample] && !failed.has(p.sample));
  const requirements: ResumeRequirement[] = [];
  if (facts.blocked) requirements.push({ kind: "blocked", reason: facts.blocked });
  const bySource = new Map<string, SourceRequirement>();
  let needsNetwork = false;
  for (const pair of remainingPairs) {
    for (const input of [pair.r1, pair.r2]) {
      const need = sourceRequirement(input, cp);
      if (need === "online") {
        needsNetwork = true;
        continue;
      }
      if (!need) continue;
      const key = requirementKey(need);
      const existing = bySource.get(key);
      if (!existing) {
        const req = { ...need, samples: [pair.sample] } as SourceRequirement;
        bySource.set(key, req);
        requirements.push(req);
      } else if (!existing.samples.includes(pair.sample)) {
        existing.samples.push(pair.sample);
      }
    }
  }
  if (needsNetwork && !env.online) requirements.push({ kind: "online" });
  return {
    completedCount: completed,
    totalCount: total,
    remaining: remainingPairs.map((p) => p.sample),
    requirements,
    auto: c.state === "interrupted" && requirements.every((r) => r.kind === "online"),
  };
}

/** The run progress chip for a run resumed from a checkpoint ("Resumed (N/M done)"), else `null`. */
export function resumedChip(resumed: { completed: number; total: number } | undefined): string | null {
  return resumed ? `Resumed (${resumed.completed}/${resumed.total} done)` : null;
}

const PROVIDER_LABELS: Record<Extract<ResumeRequirement, { kind: "reconnect" }>["provider"], string> = {
  basespace: "BaseSpace",
  gdrive: "Google Drive",
  s3: "S3",
};

/** A reconnect provider's name on the resume card ("BaseSpace", "Google Drive", "S3"). */
export const providerLabel = (provider: ReconnectRequirement["provider"]): string => PROVIDER_LABELS[provider];

export type ReconnectRequirement = Extract<ResumeRequirement, { kind: "reconnect" }>;

/** The descriptors of a reconnect requirement's samples from that provider (what reconnecting must make readable). */
export function reconnectDescriptors(cp: RunCheckpoint, r: ReconnectRequirement): RemoteFastqFile[] {
  if (cp.job !== "new-run") return [];
  const samples = new Set(r.samples);
  return cp.pairs
    .filter((p) => samples.has(p.sample))
    .flatMap((p) => [p.r1, p.r2])
    .filter((d): d is RemoteFastqFile => d.kind === r.provider);
}

/** The resume card's button for a reconnect requirement: "Reconnect BaseSpace & Resume (N/M done)". */
export function reconnectActionLabel(r: ReconnectRequirement, plan: Pick<ResumePlan, "completedCount" | "totalCount">): string {
  return `Reconnect ${PROVIDER_LABELS[r.provider]} & Resume (${plan.completedCount}/${plan.totalCount} done)`;
}

const samplesPhrase = (n: number) => `${n} remaining sample${n === 1 ? "" : "s"}`;

/** What the resume card says a requirement needs from the user. */
export function requirementMessage(r: ResumeRequirement): string {
  switch (r.kind) {
    case "online":
      return "Waiting for network";
    case "reconnect":
      return `Reconnect ${PROVIDER_LABELS[r.provider]} to download the ${samplesPhrase(r.samples.length)}.`;
    case "local-permission":
      return `Allow access to the staged folder to read the ${samplesPhrase(r.samples.length)}.`;
    case "local-reselect":
      return `Re-select the folder to resume the ${samplesPhrase(r.samples.length)}.`;
    case "presigned-repaste":
      return `Re-paste links to resume the ${samplesPhrase(r.samples.length)}.`;
    case "blocked":
      return "Can't resume.";
  }
}

/** Why a blocked checkpoint can't resume ("Can't resume: …"). */
export function blockedMessage(reason: BlockedReason, cp: RunCheckpoint): string {
  switch (reason) {
    case "panel-missing":
      return cp.job === "new-run" ? `the custom panel '${cp.panel.label}' was deleted` : "its custom panel was deleted";
    case "prior-missing":
      return cp.job === "new-run" && cp.prior ? `the prior '${cp.prior.name}' was deleted` : "its prior was deleted";
    case "target-run-missing":
      return "the run it re-calls was deleted";
  }
}

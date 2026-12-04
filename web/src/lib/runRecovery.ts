/**
 * Run recovery planner: pure decisions about stored run checkpoints. `classifyCheckpoints` says
 * what each one is right now; `planResume`, `rebindLocal` and `rebindPresigned` (tickets 03–10)
 * say what resuming one needs.
 */
import {
  checkpointProgress,
  finalFailures,
  type CheckpointEntry,
  type CheckpointInput,
  type LocalFileFingerprint,
  type NewRunCheckpoint,
  type RunCheckpoint,
  webkitRelativePathOf,
} from "./runCheckpoint";
import { HEARTBEAT_STALE_MS } from "./runLease";
import type { FastqInput, PresignedRemoteFastq, RemoteFastqFile } from "../types";
import { formatBytes } from "./format";
import { inspectPresignedUrl } from "./cloud/presignedUrl";
import { redactUrlForDisplay, type PresignedLinkStore } from "./remote/presignedLinkStore";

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
/**
 * Whether the card offers Discard (and its resume steps): never for a run executing in a tab
 * (Discard would fail; Cancel stops a run running here).
 */
export function canDiscardCheckpoint(state: ClassifiedCheckpoint["state"]): boolean {
  return state !== "running-elsewhere" && state !== "running-here";
}

export function checkpointStatusLabel(c: ClassifiedCheckpoint): { chip: string; progress: string | null } {
  if (!c.checkpoint || c.checkpoint.job !== "new-run") return { chip: CHIPS[c.state], progress: null };
  const { completed, total } = checkpointProgress(c.checkpoint);
  // A run that failed here is paused with its error: it waits for a retry.
  const chip = c.state === "paused" && c.checkpoint.lastError ? "Failed" : CHIPS[c.state];
  return { chip, progress: `${completed}/${total} done` };
}

/** Something the user must do before a checkpoint can continue. */
export type ResumeRequirement =
  /** ENA while offline: wait, don't fail. */
  | { kind: "online" }
  | { kind: "reconnect"; provider: RemoteProvider; samples: string[] }
  /** Local folder handle stored: re-grant read permission. */
  | { kind: "local-permission"; samples: string[] }
  /** No handle: re-select the files. */
  | { kind: "local-reselect"; samples: string[] }
  | { kind: "presigned-repaste"; samples: string[] }
  | BlockedRequirement;

/** Why a checkpoint can't resume at all (it can only be discarded). */
export type BlockedRequirement =
  | { kind: "blocked"; reason: "panel-missing" | "prior-missing" | "target-run-missing" }
  /** This browser has no reconnect for a provider the remaining samples come from. */
  | { kind: "blocked"; reason: "reconnect-unavailable"; provider: RemoteProvider };

/** A remote source whose credentials died with the tab, so resuming it needs a reconnect. */
export type RemoteProvider = "basespace" | "gdrive" | "s3";

/** What the planner knows about this tab: the network and what this browser can do. */
export interface ResumeEnv {
  online: boolean;
  /** The File System Access directory API is present (a stored folder handle can be re-permitted). */
  directoryHandles: boolean;
  /** Providers with a registered reconnect action. */
  reconnectable: ReadonlySet<RemoteProvider>;
}

export type BlockedReason = BlockedRequirement["reason"];

/** A blocked reason the caller finds outside the planner (its panel, prior or re-call target is gone). */
export type MissingInputReason = Exclude<BlockedReason, "reconnect-unavailable">;

/** What the caller found out about one checkpoint outside the planner (its panel and prior still exist). */
export interface CheckpointFacts {
  blocked?: MissingInputReason | null;
  /** Whether the run's local-folder handle is still stored (unknown: assume it is). */
  hasDirHandle?: boolean;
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

/** What a remaining sample's source needs, before samples are grouped per requirement. */
type SourceNeed =
  | { kind: "local-permission" | "local-reselect" | "presigned-repaste" }
  | { kind: "reconnect"; provider: RemoteProvider }
  | { kind: "reconnect-unavailable"; provider: RemoteProvider }
  | { kind: "online" };

/** The requirement a remaining sample's source adds, or `null` when the checkpoint holds all it needs. */
function sourceRequirement(input: CheckpointInput, cp: NewRunCheckpoint, env: ResumeEnv, facts: CheckpointFacts): SourceNeed | null {
  switch (input.kind) {
    case "local": {
      const permission = cp.localSource === "directory-handle" && facts.hasDirHandle !== false && env.directoryHandles;
      return { kind: permission ? "local-permission" : "local-reselect" };
    }
    case "basespace":
    case "gdrive":
    case "s3":
      return env.reconnectable.has(input.kind)
        ? { kind: "reconnect", provider: input.kind }
        : { kind: "reconnect-unavailable", provider: input.kind };
    case "presigned":
      return { kind: "presigned-repaste" };
    case "ena":
      return { kind: "online" };
    default:
      return null;
  }
}

const needKey = (n: SourceNeed) => ("provider" in n ? `${n.kind}:${n.provider}` : n.kind);

/** The first requirement for `need`, holding `sample`. */
function requirementFor(need: SourceNeed, sample: string): ResumeRequirement {
  switch (need.kind) {
    case "reconnect":
      return { kind: "reconnect", provider: need.provider, samples: [sample] };
    case "reconnect-unavailable":
      return { kind: "blocked", reason: "reconnect-unavailable", provider: need.provider };
    case "online":
      return { kind: "online" };
    default:
      return { kind: need.kind, samples: [sample] };
  }
}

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
  const failed = finalFailures(cp);
  const remainingPairs = cp.pairs.filter((p) => !cp.completed[p.sample] && !failed.has(p.sample));
  const requirements: ResumeRequirement[] = [];
  if (facts.blocked) requirements.push({ kind: "blocked", reason: facts.blocked });
  const bySource = new Map<string, ResumeRequirement>();
  let needsNetwork = false;
  for (const pair of remainingPairs) {
    for (const input of [pair.r1, pair.r2]) {
      const need = sourceRequirement(input, cp, env, facts);
      if (!need) continue;
      if (need.kind === "online") {
        needsNetwork = true;
        continue;
      }
      const key = needKey(need);
      const existing = bySource.get(key);
      if (!existing) {
        const req = requirementFor(need, pair.sample);
        bySource.set(key, req);
        requirements.push(req);
      } else if ("samples" in existing && !existing.samples.includes(pair.sample)) {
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
    // With nothing left and nothing finished (every sample failed) there's nothing to continue.
    auto:
      c.state === "interrupted" &&
      (remainingPairs.length > 0 || completed > 0) &&
      requirements.every((r) => r.kind === "online"),
  };
}

/** The run progress chip for a run resumed from a checkpoint ("Resumed (N/M done)"), else `null`. */
export function resumedChip(resumed: { completed: number; total: number } | undefined): string | null {
  return resumed ? `Resumed (${resumed.completed}/${resumed.total} done)` : null;
}

const PROVIDER_LABELS: Record<RemoteProvider, string> = {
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
export function blockedMessage(r: BlockedRequirement, cp: RunCheckpoint): string {
  switch (r.reason) {
    case "panel-missing":
      return cp.job === "new-run" ? `the custom panel '${cp.panel.label}' was deleted` : "its custom panel was deleted";
    case "prior-missing":
      return cp.job === "new-run" && cp.prior ? `the prior '${cp.prior.name}' was deleted` : "its prior was deleted";
    case "target-run-missing":
      return "the run it re-calls was deleted";
    case "reconnect-unavailable":
      return `this browser can't reconnect to ${PROVIDER_LABELS[r.provider]}, which the remaining samples download from`;
  }
}

/** A local FASTQ a resume couldn't find among the files it was given. */
export interface UnboundLocalFile {
  sample: string;
  mate: "r1" | "r2";
  name: string;
  size: number;
}

/** A file with the expected name (or path) but a different size: never bound. */
export interface SizeMismatchedLocalFile extends UnboundLocalFile {
  actualSize: number;
}

/** What `rebindLocal` matched: live inputs for remaining samples, and what it couldn't. */
export interface LocalRebindResult {
  kind: "local";
  /** Remaining samples whose local mates were all found (non-local mates keep their descriptor). */
  bound: Map<string, { r1: FastqInput; r2: FastqInput }>;
  missing: UnboundLocalFile[];
  sizeMismatch: SizeMismatchedLocalFile[];
}

/**
 * Matches the files the user gave back (a folder walk or a re-selection) to a checkpoint's remaining
 * local mates. A mate matches by relative path and size when both sides know a path, otherwise by
 * name and size. A file with the right name or path but a different size is never bound. Completed
 * and failed samples are ignored; each file binds at most once.
 */
export function rebindLocal(
  cp: NewRunCheckpoint,
  files: readonly File[],
  relativePathOf: (file: File) => string | undefined = webkitRelativePathOf
): LocalRebindResult {
  const failed = finalFailures(cp);
  const used = new Set<File>();
  const result: LocalRebindResult = { kind: "local", bound: new Map(), missing: [], sizeMismatch: [] };
  const unused = (f: File) => !used.has(f);

  const find = (fp: LocalFileFingerprint): File | { mismatch: number } | null => {
    // Where both sides know a path, only the path counts; name + size is for files without one
    // (or for every file when the checkpoint recorded no path).
    const candidates = files.filter(unused);
    const byPath = fp.relativePath ? candidates.filter((f) => relativePathOf(f) === fp.relativePath) : [];
    const byName = candidates.filter((f) => f.name === fp.name && !(fp.relativePath && relativePathOf(f)));
    for (const candidates of [byPath, byName]) {
      const hit = candidates.find((f) => f.size === fp.size);
      if (hit) return hit;
    }
    const wrongSize = byPath[0] ?? byName[0];
    return wrongSize ? { mismatch: wrongSize.size } : null;
  };

  for (const pair of cp.pairs) {
    if (cp.completed[pair.sample] || failed.has(pair.sample)) continue;
    const live: Partial<Record<"r1" | "r2", FastqInput>> = {};
    const claimed: File[] = [];
    for (const mate of ["r1", "r2"] as const) {
      const input = pair[mate];
      if (input.kind !== "local") {
        live[mate] = input;
        continue;
      }
      const found = find(input);
      const unbound = { sample: pair.sample, mate, name: input.name, size: input.size };
      if (found instanceof File) {
        live[mate] = found;
        used.add(found);
        claimed.push(found);
      } else if (found) {
        result.sizeMismatch.push({ ...unbound, actualSize: found.mismatch });
      } else {
        result.missing.push(unbound);
      }
    }
    if (live.r1 && live.r2) result.bound.set(pair.sample, { r1: live.r1, r2: live.r2 });
    else for (const f of claimed) used.delete(f);
  }
  return result;
}

/** The rebind result as the resume card shows it, before the user confirms. */
/** A rebind result as the resume card lists it. */
export interface RebindSummary {
  found: string;
  missing: string[];
  sizeMismatch: string[];
  /** Presigned only: file names pasted with more than one link. */
  duplicates?: string[];
  /** Presigned only: redacted links nothing remaining needs (ignored). */
  extra?: string[];
  /** Every remaining sample of the source is bound. */
  complete: boolean;
}

export function rebindSummary(result: LocalRebindResult): RebindSummary {
  const n = result.bound.size;
  return {
    found: `Found files for ${n} sample${n === 1 ? "" : "s"}.`,
    missing: result.missing.map((m) => `${m.name} (sample ${m.sample}) wasn't found.`),
    sizeMismatch: result.sizeMismatch.map(
      (m) => `${m.name} (sample ${m.sample}) is ${formatBytes(m.actualSize)}, expected ${formatBytes(m.size)}.`
    ),
    complete: result.missing.length === 0 && result.sizeMismatch.length === 0,
  };
}

/** A remaining presigned file no pasted link matched. */
export interface UnboundPresignedLink {
  sample: string;
  mate: "r1" | "r2";
  name: string;
}

/** A remaining file whose name was pasted with `count` different links: none of them is used. */
export interface DuplicatePresignedLink extends UnboundPresignedLink {
  count: number;
}

/** What `rebindPresigned` matched. Holds descriptors and redacted URLs only, never a signed URL. */
export interface PresignedRebindResult {
  kind: "presigned";
  /** Remaining samples whose presigned mates all got a link (fresh `linkId`s; other mates as stored). */
  bound: Map<string, { r1: FastqInput; r2: FastqInput }>;
  missing: UnboundPresignedLink[];
  duplicates: DuplicatePresignedLink[];
  /** Redacted URLs of pasted links no remaining file needs (finished samples, other files). */
  extra: string[];
}

/** The last path segment, percent-decoded, of a URL with its query string removed. */
function urlFileName(url: string): string {
  return inspectPresignedUrl(url).fileName;
}

/**
 * Matches re-pasted presigned links to a checkpoint's remaining presigned mates by file name (the
 * last path segment of the redacted URL, against the descriptor's name and stored display URL).
 * A sample binds only when every presigned mate has exactly one link; its links then go into
 * `store` and its descriptors get fresh `linkId`s and the new redacted `displayUrl`. Completed and
 * failed samples are ignored; their links count as extra.
 */
export function rebindPresigned(
  cp: NewRunCheckpoint,
  pastedUrls: readonly string[],
  store: PresignedLinkStore
): PresignedRebindResult {
  const byName = new Map<string, string[]>();
  for (const url of new Set(pastedUrls)) {
    const name = urlFileName(url);
    if (!name) continue;
    byName.set(name, [...(byName.get(name) ?? []), url]);
  }
  const failed = finalFailures(cp);
  const result: PresignedRebindResult = { kind: "presigned", bound: new Map(), missing: [], duplicates: [], extra: [] };
  const wanted = new Set<string>();

  for (const pair of cp.pairs) {
    if (cp.completed[pair.sample] || failed.has(pair.sample)) continue;
    const links: Partial<Record<"r1" | "r2", string>> = {};
    let ok = true;
    for (const mate of ["r1", "r2"] as const) {
      const input = pair[mate];
      if (input.kind !== "presigned") continue;
      const names = [input.name, urlFileName(input.displayUrl)];
      const name = names.find((n) => byName.has(n));
      for (const n of names) wanted.add(n);
      const urls = name ? byName.get(name)! : [];
      const unbound = { sample: pair.sample, mate, name: input.name };
      if (urls.length === 1) links[mate] = urls[0];
      else {
        ok = false;
        if (urls.length === 0) result.missing.push(unbound);
        else result.duplicates.push({ ...unbound, count: urls.length });
      }
    }
    // A local mate needs its file back (a local re-select), which a pasted link can't give.
    if (!ok || pair.r1.kind === "local" || pair.r2.kind === "local") continue;
    const live = (input: RemoteFastqFile, url: string | undefined): FastqInput => {
      if (input.kind !== "presigned" || url === undefined) return input;
      const { linkId, displayUrl } = store.put(url);
      return { ...input, linkId, displayUrl } satisfies PresignedRemoteFastq;
    };
    result.bound.set(pair.sample, { r1: live(pair.r1, links.r1), r2: live(pair.r2, links.r2) });
  }
  for (const [name, urls] of byName) {
    if (!wanted.has(name)) result.extra.push(...urls.map(redactUrlForDisplay));
  }
  return result;
}

/** The presigned rebind result as the resume card shows it, before the user confirms. */
export function presignedRebindSummary(result: PresignedRebindResult): RebindSummary {
  const n = result.bound.size;
  return {
    found: `Found links for ${n} sample${n === 1 ? "" : "s"}.`,
    missing: result.missing.map((m) => `${m.name} (sample ${m.sample}) has no link.`),
    sizeMismatch: [],
    duplicates: result.duplicates.map(
      (d) => `${d.name} (sample ${d.sample}) was pasted ${d.count} times with different links. Paste one.`
    ),
    extra: result.extra,
    complete: result.missing.length === 0 && result.duplicates.length === 0,
  };
}

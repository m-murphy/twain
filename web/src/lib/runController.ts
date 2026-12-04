/**
 * App run controller: owns the lifecycle of runs this tab executes, so it can be tested without
 * React. A new run goes lease -> checkpoint (`active`) -> run -> record saved -> checkpoint removed
 * (by the runner, before evidence is dropped) -> lease released. A queued run's checkpoint is written
 * as `queued` first and only becomes `active` once its lease is held.
 *
 * On startup `recover()` finishes post-save leftovers silently, deletes temp FASTQs for runs no tab
 * holds, and classifies the rest. `autoResumable()` names the interrupted checkpoints that can
 * continue without the user, oldest first, and `resume()` continues one: lease, verify evidence,
 * plan, then run the remaining samples with the checkpoint's progress. Source-specific flows meet
 * a plan's requirements by passing `ResumeBindings` (live inputs, reconnected providers) to
 * `resume()`. This tab runs one job at a time.
 * Pause: the caller's `hooks.stopSignal` reaches the runner as a soft stop; when the runner returns
 * `paused` the checkpoint is saved as `paused` before the lease is released, so no tab ever sees it
 * as interrupted. A paused run never auto-resumes; `resume()` continues it like an interrupted one.
 * Cancel: an abort with completed samples keeps the checkpoint as `paused` (lease released) for the
 * user's choice: `callCompleted()` runs Pass 2 over the finished samples under the same run ID, and
 * `discard()` frees everything. An abort with none discards at once.
 * Queue: `submit()` writes a `queued` checkpoint per job, in order (`queueOrder`); the jobs' live
 * inputs (local `File`s, the merged panel) stay in a memory-only map keyed by run ID. `next()` takes
 * the first job that can start, under the `twain-queue-owner` lock so only one tab drains. Requests
 * this session made (auto-resumes of interrupted runs, Call completed samples now) go ahead of the
 * queued checkpoints. A queued job that needs the user (after a reload its local files are gone,
 * credentials died with the tab) waits with its resume card while the jobs behind it continue;
 * `requestResume()` supplies what its card collected.
 */
import type { ExecuteNewRunArgs, NewRunOutcome } from "../engine/runner";
import type { MergedPanelPayload } from "../panels/catalog";
import { checkpointSink, type CheckpointStore } from "../storage/checkpointStore";
import type {
  FastqInput,
  MatchedFastqPair,
  PriorDbRecord,
  RunOptions,
  RunRecord,
  SampleMeta,
  SampleSheetSourceRef,
} from "../types";
import { abortError, isAbortError } from "./abort";
import { directoryPicker, type LocalFolderSelection } from "./localFolder";
import { getReconnect } from "./remote/reconnect";
import {
  checkpointProgress,
  everyLocalMateHasPath,
  newRunCheckpoint,
  newRunId,
  resumeOf,
  withEvidenceMissing,
  withFailed,
  withFailure,
  withPresignedLinks,
  type NewRunCheckpoint,
  type RecallCheckpoint,
  type ResumablePair,
  type RunCheckpoint,
} from "./runCheckpoint";
import { LeaseHeldError, type RunLeases } from "./runLease";
import {
  classifyCheckpoints,
  planResume,
  type ClassifiedCheckpoint,
  type MissingInputReason,
  type PlannableCheckpoint,
  type RemoteProvider,
  type ResumeEnv,
  type ResumePlan,
  type ResumeRequirement,
} from "./runRecovery";

/** A new run as submitted from New Run (the run ID is minted at submit). */
export interface NewRunJob {
  runId: string;
  runName: string;
  pairs: MatchedFastqPair[];
  panel: MergedPanelPayload;
  prior: PriorDbRecord | null;
  sampleMeta: Record<string, SampleMeta>;
  sampleSheetSources?: SampleSheetSourceRef[];
  options: RunOptions;
  /** The ENA tab's fast-path switch at submit time (absent: on). Stored on the checkpoint for resumes. */
  sraFastPath?: boolean;
  /**
   * The folder the local pairs were staged from through a directory handle. When every local mate
   * is under it, the handle is stored so the run resumes with one permission click.
   */
  localFolder?: Pick<LocalFolderSelection, "handle" | "relativePaths">;
}

/** A new run as submitted to the queue; `submit()` mints the run ID when it has none. */
export type SubmittedRun = Omit<NewRunJob, "runId"> & { runId?: string };

/** A re-call as submitted to the queue (it runs under its own run ID; the record keeps the target's). */
export interface SubmittedRecall {
  targetRunId: string;
  runName: string;
  priorId: string | null;
  options: RunOptions;
}

/** What the caller wires to the UI for one run. */
export type RunHooks = Pick<ExecuteNewRunArgs, "signal" | "stopSignal" | "onProgress" | "onPause" | "resolvers"> & {
  /** A resume is waiting for something outside the app (`"network"`), or no longer (`null`). */
  onWaiting?: (waiting: "network" | null) => void;
  /** Fires right after the run's checkpoint transitions to `"active"` under its lease. */
  onStart?: () => void;
};

/**
 * What the user supplied for a resume's requirements. Source-specific resume flows (reconnect,
 * folder permission, re-select, re-paste) build one of these and pass it to `resume()`.
 */
export interface ResumeBindings {
  /** Live inputs for remaining samples (re-selected `File`s, re-pasted presigned descriptors). */
  inputs?: ReadonlyMap<string, { r1: FastqInput; r2: FastqInput }>;
  /** Providers the caller reconnected (inside the click) before calling `resume()`. */
  reconnected?: ReadonlyArray<Extract<ResumeRequirement, { kind: "reconnect" }>["provider"]>;
  /**
   * Remaining samples the user chose to resume without (their FASTQs weren't found). They're
   * recorded as failed with `FASTQ_NOT_FOUND_ON_RESUME` when the run starts; a bound or already
   * finished sample is never skipped.
   */
  skip?: readonly string[];
}

/** The failure recorded for a remaining sample the user resumed without. */
export const FASTQ_NOT_FOUND_ON_RESUME = "FASTQ not found when resuming";

/** Thrown by `resolveRun` when the checkpoint's custom panel or prior no longer exists. */
export class RunInputsMissingError extends Error {
  readonly reason: MissingInputReason;
  constructor(reason: MissingInputReason, message: string) {
    super(message);
    this.name = "RunInputsMissingError";
    this.reason = reason;
  }
}

/** The requirements `bindings` leave unmet (sample lists shrink to the unbound samples). */
export function unmetRequirements(requirements: ResumeRequirement[], bindings: ResumeBindings = {}): ResumeRequirement[] {
  return requirements.flatMap((r): ResumeRequirement[] => {
    if (r.kind === "online" || r.kind === "blocked") return [r];
    if (r.kind === "reconnect" && bindings.reconnected?.includes(r.provider)) return [];
    const samples = r.samples.filter((s) => !bindings.inputs?.has(s) && !bindings.skip?.includes(s));
    return samples.length === 0 ? [] : [{ ...r, samples }];
  });
}

/** The OPFS operations the controller needs (`storage/opfs.ts` in the app). */
export interface RunFiles {
  deleteRunFiles(runId: string): Promise<void>;
  deleteRunEvidence(runId: string): Promise<void>;
  deleteRunTempDownloads(runId: string): Promise<void>;
  listRunDirIds(): Promise<string[]>;
  /** Samples whose `.tpe1` is missing or not the expected byte length. */
  verifyRunEvidence(runId: string, expected: Record<string, number>): Promise<string[]>;
}

/** The merged panel and prior a checkpoint's run needs (resolved, not stored). */
export interface ResolvedRunInputs {
  panel: MergedPanelPayload;
  prior: PriorDbRecord | null;
}

/** How a `resume()` call ended. */
export type ResumeOutcome =
  | { status: "completed"; record: RunRecord }
  /** Paused again (`hooks.stopSignal`); the checkpoint is `paused`. */
  | { status: "paused" }
  /** It can't continue without the user; it stays where it is. `unmet` is what `bindings` left open. */
  | { status: "needs-input"; plan: ResumePlan; unmet: ResumeRequirement[] };

/** How a `callCompleted()` call ended. */
export type CallCompletedOutcome =
  | { status: "completed"; record: RunRecord }
  /** No finished sample's evidence was left, so the run was discarded instead. */
  | { status: "discarded" };

/** A job waiting its turn, in the order `next()` would consider it. */
export interface QueueEntry {
  runId: string;
  checkpoint: RunCheckpoint;
  /** A request this session made for a stopped checkpoint (not itself a queued checkpoint). */
  request?: "resume" | "call-completed";
  /** How it runs when it starts (see `QueuedRun.kind`). */
  kind: QueuedRun["kind"];
  /** It can't start until the user meets `unmet` on its card; the jobs behind it go first. */
  needsInput: boolean;
  unmet: ResumeRequirement[];
}

/** The job `next()` took; `run()` executes it in this tab (one at a time). */
export interface QueuedRun {
  runId: string;
  runName: string;
  /**
   * `new-run`: a queued run with no progress yet; `resume`: one that continues earlier progress;
   * `call-completed`: Pass 2 over a stopped run's finished samples; `recall`: a re-call of a saved run.
   */
  kind: "new-run" | "resume" | "call-completed" | "recall";
  run(hooks: RunHooks): Promise<QueueOutcome>;
}

/** How a queued job ended. */
export type QueueOutcome =
  | ResumeOutcome
  | CallCompletedOutcome
  /** Dropped without running: its re-call target was deleted, or it was gone by the time it started. */
  | { status: "skipped"; reason: "target-run-missing" | "gone" };

export interface RunControllerDeps {
  store: CheckpointStore;
  leases: RunLeases;
  runNewRun(args: ExecuteNewRunArgs): Promise<NewRunOutcome>;
  files: RunFiles;
  /** IDs of saved run records. */
  savedRunIds(): Promise<ReadonlySet<string>>;
  /**
   * Resolves a checkpoint's panel selection and prior reference for a resume. Throws
   * `RunInputsMissingError` when the custom panel or prior is gone (the resume is blocked).
   */
  resolveRun(checkpoint: NewRunCheckpoint): Promise<ResolvedRunInputs>;
  /** Defaults to `navigator.onLine` (true when unknown). */
  online?: () => boolean;
  /**
   * What this browser can do for a resume: the folder-handle API and the providers with a
   * registered reconnect. Defaults to detecting both (`showDirectoryPicker`, the reconnect registry).
   */
  capabilities?: () => Omit<ResumeEnv, "online">;
  /** Resolves when the browser comes back online. Defaults to the window `online` event. */
  whenOnline?: (signal?: AbortSignal) => Promise<void>;
  /**
   * Runs a queued re-call (the app's `executeRecallRun`) and returns the updated record. Throws
   * `RunInputsMissingError("target-run-missing")` when the run it re-calls was deleted.
   */
  runRecall?: (checkpoint: RecallCheckpoint, hooks: Pick<RunHooks, "signal" | "onProgress">) => Promise<RunRecord>;
  /** Mints run IDs for submissions without one (defaults to `newRunId`). */
  mintRunId?: () => string;
  now?: () => number;
}

export interface RunController {
  /**
   * Checkpoints, leases and runs a new job in this tab; resolves with the saved record, or `paused`
   * when `hooks.stopSignal` stopped it (checkpoint `paused`, lease released).
   */
  startNewRun(job: NewRunJob, hooks: RunHooks): Promise<NewRunOutcome>;
  /** Startup pass: cleans up, then returns the checkpoints to show (never post-save leftovers). */
  recover(): Promise<ClassifiedCheckpoint[]>;
  /** Classifies the stored checkpoints without side effects (rechecks), leftovers omitted. */
  list(): Promise<ClassifiedCheckpoint[]>;
  /**
   * Deletes the run's checkpoint and directory handle, then its OPFS directory, under the run's
   * lease (it throws `LeaseHeldError` when another tab holds the run).
   */
  discard(runId: string): Promise<void>;
  /** Every checkpoint's run ID (unreadable ones included), for the orphan sweep and storage figure. */
  checkpointRunIds(): Promise<string[]>;
  /**
   * Runs whose OPFS directory must survive an orphan sweep although they may have no saved record
   * yet: every checkpoint, plus every run a tab holds the lease of (Web Locks, when available).
   */
  inUseRunIds(): Promise<string[]>;
  /** Interrupted checkpoints that can continue without the user, oldest first. */
  autoResumable(): Promise<string[]>;
  /** What resuming a stored new-run checkpoint needs now (`null` for unreadable or re-call ones). */
  plan(runId: string): Promise<ResumePlan | null>;
  /** The run's stored local-folder handle (Allow access & Resume), if any. */
  dirHandle(runId: string): Promise<FileSystemDirectoryHandle | undefined>;
  /**
   * Continues a paused or interrupted checkpoint in this tab. It verifies the completed samples'
   * evidence first: a missing or damaged `.tpe1` puts that sample back to remaining (and the run
   * back into Pass 1). Only remaining samples are dispatched; `bindings` supply their live inputs
   * where the checkpoint's descriptors aren't enough. While the only thing missing is the network
   * it holds the lease and waits (`hooks.onWaiting`). Returns `needs-input` without running when
   * other requirements are left.
   */
  resume(runId: string, hooks: RunHooks, bindings?: ResumeBindings): Promise<ResumeOutcome>;
  /** Completed samples in the run's checkpoint (0 when there's none): whether Cancel offers a choice. */
  completedCount(runId: string): Promise<number>;
  /**
   * Cancel -> Call completed samples now, for a paused or interrupted checkpoint (a cancelled run is
   * paused). Under the run's lease it verifies the evidence, then runs Pass 2 over the completed
   * samples only (`subset: "completed-only"`); the rest are recorded as not processed and the
   * checkpoint is removed once the record is saved. With no usable evidence it discards the run.
   */
  callCompleted(runId: string, hooks: Omit<RunHooks, "stopSignal" | "onWaiting">): Promise<CallCompletedOutcome>;
  /** Writes a `queued` checkpoint per job, in order, and keeps their live inputs in memory. Returns the run IDs. */
  submit(jobs: SubmittedRun[]): Promise<string[]>;
  /** Queues a re-call as a `queued` checkpoint; returns its run ID. */
  submitRecall(job: SubmittedRecall): Promise<string>;
  /** The jobs waiting their turn, in order (running and stopped checkpoints left out). */
  queue(): Promise<QueueEntry[]>;
  /**
   * Takes the first job that can start, or `null` when none can (or another tab owns the queue).
   * The `twain-queue-owner` lock is held from the first job taken until `next()` finds nothing.
   */
  next(): Promise<QueuedRun | null>;
  /**
   * The resume card's action: a queued checkpoint remembers `bindings` (it keeps its place); a
   * paused or interrupted one runs next in this tab (ahead of the queued checkpoints, behind only
   * the run executing now) with them, and keeps its status until it starts. Releases a held queue.
   */
  requestResume(runId: string, bindings?: ResumeBindings): Promise<void>;
  /** Cancel -> Call completed samples now for a stopped checkpoint, ahead of the queue. Releases a held queue. */
  requestCallCompleted(runId: string): void;
  /**
   * Whether a user Pause is holding this tab's queue: `next()` starts nothing until the user's next
   * run action (a resume, a submission, Call completed samples now, or `releaseQueue()`). Memory only.
   */
  queueHeld(): boolean;
  /** Holds the queue (a Pause does this itself). */
  holdQueue(): void;
  /** "Start queue": lets `next()` drain again. */
  releaseQueue(): void;
  /**
   * Where startup sends the user: the oldest interrupted run that needs their input (network
   * aside), else the first queued run that does; `null` when none does.
   */
  firstNeedingInput(): Promise<string | null>;
  /** Startup: interrupted runs that need nothing from the user go ahead of the queue (oldest first). */
  queueAutoResumes(): Promise<string[]>;
  /** Remove: drops a request, or discards a queued checkpoint. */
  removeQueued(runId: string): Promise<void>;
  /** Clear: drops every request and discards every queued checkpoint. */
  clearQueue(): Promise<void>;
  /** Discards queued re-calls of a run (it was deleted). */
  dropRecallsOf(targetRunId: string): Promise<void>;
  /** Renames queued re-calls of a run. */
  renameRecallsOf(targetRunId: string, runName: string): Promise<void>;
}

export function createRunController(deps: RunControllerDeps): RunController {
  const { store, leases, files } = deps;
  const now = deps.now ?? Date.now;
  const isOnline = () => (deps.online ? deps.online() : typeof navigator === "undefined" || navigator.onLine !== false);
  const capabilities = deps.capabilities ?? browserCapabilities;
  const env = (): ResumeEnv => ({ online: isOnline(), ...capabilities() });
  const whenOnline = deps.whenOnline ?? windowOnline;

  /** Why the checkpoint's panel or prior can't be resolved, or `null` when both are there. */
  const blockedReason = async (cp: NewRunCheckpoint): Promise<MissingInputReason | null> => {
    try {
      await deps.resolveRun(cp);
      return null;
    } catch (err) {
      if (err instanceof RunInputsMissingError) return err.reason;
      throw err;
    }
  };
  const planFor = async (c: PlannableCheckpoint): Promise<ResumePlan> => {
    const cp = c.checkpoint;
    if (cp.job !== "new-run") return planResume(c, env());
    const hasDirHandle = cp.localSource === "directory-handle" ? Boolean(await store.getDirHandle(c.runId)) : undefined;
    return planResume(c, env(), { blocked: await blockedReason(cp), hasDirHandle });
  };

  // One worker pool at a time: jobs started through this controller run one after another.
  let tail: Promise<unknown> = Promise.resolve();
  const exclusive = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = tail.then(fn, fn);
    tail = next.catch(() => {});
    return next;
  };

  /** Runs with the checkpoint sink while the caller holds the lease (a pause is saved before it's released). */
  const runWithCheckpoint = async (runId: string, args: Omit<ExecuteNewRunArgs, "checkpoint">) => {
    try {
      const outcome = await deps.runNewRun({ ...args, checkpoint: checkpointSink(store, runId) });
      if (outcome.status === "paused") {
        await store.setStatus(runId, "paused");
        held = true;
      }
      return outcome;
    } catch (err) {
      // Cancel: finished samples wait (paused, so nothing auto-resumes them) for the user's choice;
      // with none there's nothing to choose. Any other failure keeps the checkpoint as failed
      // (paused with the error), so it never auto-resumes into the same failure.
      if (isAbortError(err)) {
        if ((await completedCount(runId)) > 0) await store.setStatus(runId, "paused");
        else await discardFiles(runId);
      } else {
        await recordFailure(runId, err);
      }
      throw err;
    }
  };

  /** Saves a failure on the run's checkpoint (paused + `lastError`); the caller rethrows `err`. */
  const recordFailure = async (runId: string, err: unknown) => {
    const entry = await store.get(runId);
    if (entry?.ok) await store.put(withFailure(entry.checkpoint, err, now()));
  };

  const classify = async (): Promise<ClassifiedCheckpoint[]> => {
    const [entries, heldAnywhere, savedRunIds] = await Promise.all([
      store.list(),
      leases.heldAnywhere(),
      deps.savedRunIds(),
    ]);
    return classifyCheckpoints(entries, { heldHere: leases.heldHere(), heldAnywhere, savedRunIds, now: now() });
  };

  /**
   * Deletes `temp-fastq/` and `temp-sra/` under every run directory no tab holds (partial downloads are never
   * reused), plus `own`: the run this tab is about to resume under its own lease.
   */
  const cleanTempDownloads = async (classified: readonly ClassifiedCheckpoint[], own?: string) => {
    const inUse = new Set(classified.filter((c) => c.state === "running-elsewhere").map((c) => c.runId));
    for (const runId of await files.listRunDirIds()) {
      if (runId !== own && inUse.has(runId)) continue;
      // Asked again per directory: a tab may have started one of these runs since the sweep began.
      const heldNow = runId !== own && ((await leases.heldAnywhere())?.has(runId) || leases.heldHere().has(runId));
      if (!heldNow) await files.deleteRunTempDownloads(runId);
    }
  };

  const completedCount = async (runId: string): Promise<number> => {
    const entry = await store.get(runId);
    return entry?.ok ? checkpointProgress(entry.checkpoint).completed : 0;
  };

  /** A paused or interrupted new-run checkpoint, under this tab's lease, with damaged evidence dropped. */
  const leaseStopped = async (runId: string) => {
    const current = (await classify()).find((c) => c.runId === runId);
    if (!current) throw new Error(`There's no saved progress for run ${runId}.`);
    if (current.state === "running-elsewhere") throw new LeaseHeldError(runId);
    if (current.state !== "interrupted" && current.state !== "paused" && current.state !== "queued") {
      throw new Error(`Run ${runId} can't be resumed (${current.state}).`);
    }
    const lease = await leases.acquire(runId);
    try {
      const entry = await store.get(runId);
      if (!entry?.ok || entry.checkpoint.job !== "new-run") throw new Error(`Run ${runId} can't be resumed.`);
      let cp: NewRunCheckpoint = entry.checkpoint;
      const expected = Object.fromEntries(Object.entries(cp.completed).map(([s, d]) => [s, d.evidenceByteLength]));
      const damaged = await files.verifyRunEvidence(runId, expected);
      if (damaged.length > 0) {
        cp = withEvidenceMissing(cp, damaged, now());
        await store.put(cp);
      }
      return { state: current.state, cp, lease };
    } catch (err) {
      await lease.release();
      throw err;
    }
  };

  const autoResumable = async (): Promise<string[]> => {
    const interrupted = (await classify()).filter(
      (c): c is PlannableCheckpoint => c.state === "interrupted" && Boolean(c.checkpoint)
    );
    const eligible: PlannableCheckpoint[] = [];
    for (const c of interrupted) if ((await planFor(c)).auto) eligible.push(c);
    return eligible
      .sort((a, b) => a.checkpoint.createdAt - b.checkpoint.createdAt || a.checkpoint.queueOrder - b.checkpoint.queueOrder)
      .map((c) => c.runId);
  };

  /** The checkpoint (and its directory handle) goes first, then the run's OPFS files. */
  const discardFiles = async (runId: string) => {
    await store.delete(runId);
    forget(runId);
    await files.deleteRunFiles(runId);
  };

  /** Discards a stopped run under its lease, so no tab starts it meanwhile (`LeaseHeldError` if one has). */
  const discardLeased = async (runId: string) => {
    const lease = await leases.acquire(runId);
    try {
      await discardFiles(runId);
    } finally {
      await lease.release();
    }
  };

  /** Discards each run no tab holds; one another tab has just started is left to it. */
  const discardEach = async (runIds: readonly string[]) => {
    for (const runId of runIds) {
      try {
        await discardLeased(runId);
      } catch (err) {
        if (!(err instanceof LeaseHeldError)) throw err;
      }
    }
  };

  // Memory only: live inputs of jobs submitted in this tab, what resume cards supplied, and this
  // session's requests that go ahead of the queued checkpoints.
  const live = new Map<string, NewRunJob>();
  const supplied = new Map<string, ResumeBindings>();
  // `user` requests (a card's Resume, Call completed samples now) run in this tab whoever owns the
  // queue; startup auto-resumes are queue work and need the `twain-queue-owner` lock.
  const front: Array<{ runId: string; request: "resume" | "call-completed"; by: "user" | "startup" }> = [];
  let releaseOwner: (() => void) | null = null;
  // A user Pause holds this tab's queue (memory only) until the user's next run action.
  let held = false;
  const mintRunId = deps.mintRunId ?? newRunId;

  const forget = (runId: string) => {
    live.delete(runId);
    supplied.delete(runId);
    removeRequest(runId);
  };
  const removeRequest = (runId: string): boolean => {
    const at = front.findIndex((f) => f.runId === runId);
    if (at < 0) return false;
    front.splice(at, 1);
    return true;
  };

  /** What this tab can supply for a run: its live staged inputs, plus what its resume card collected. */
  const bindingsFor = (runId: string): ResumeBindings => {
    const job = live.get(runId);
    const fromJob: ResumeBindings = job ? { inputs: new Map(job.pairs.map((p) => [p.sample, { r1: p.r1, r2: p.r2 }])) } : {};
    return mergeBindings(fromJob, supplied.get(runId) ?? {});
  };

  /** After every stored checkpoint, so a new submission goes to the back. */
  const nextQueueOrder = async (): Promise<number> => {
    const orders = (await store.list()).flatMap((e) => (e.ok ? [e.checkpoint.queueOrder] : []));
    return Math.max(now(), ...orders.map((o) => o + 1));
  };

  /** Writes a new job's checkpoint (its folder handle first, so "directory-handle" always has one). */
  const storeJob = async (job: NewRunJob, status: "queued" | "active", queueOrder: number) => {
    const relativePathOf = job.localFolder ? (f: File) => job.localFolder!.relativePaths.get(f) : undefined;
    const dirHandleStored = Boolean(relativePathOf && everyLocalMateHasPath(job.pairs, relativePathOf));
    if (dirHandleStored) await store.putDirHandle(job.runId, job.localFolder!.handle);
    await store.put(
      newRunCheckpoint({
        runId: job.runId,
        runName: job.runName,
        status,
        queueOrder,
        now: now(),
        pairs: job.pairs,
        panel: job.panel.selection,
        prior: job.prior,
        options: job.options,
        sampleMeta: job.sampleMeta,
        sampleSheetSources: job.sampleSheetSources,
        relativePathOf,
        dirHandleStored,
        sraFastPath: job.sraFastPath,
      })
    );
  };

  /** Runs a job with its live inputs under its lease (its checkpoint is already stored). */
  const runLive = async (job: NewRunJob, hooks: RunHooks): Promise<NewRunOutcome> => {
    const lease = await leases.acquire(job.runId);
    try {
      return await runLeased(job, hooks);
    } finally {
      await lease.release();
    }
  };

  /** `runLive` for a caller that already holds the run's lease. */
  const runLeased = async (job: NewRunJob, hooks: RunHooks): Promise<NewRunOutcome> => {
    const entry = await store.get(job.runId);
    if (entry?.ok && entry.checkpoint.status !== "active") await store.setStatus(job.runId, "active");
    const { onWaiting: _onWaiting, onStart, ...runHooks } = hooks;
    onStart?.();
    const outcome = await runWithCheckpoint(job.runId, {
      ...runHooks,
      runId: job.runId,
      runName: job.runName,
      pairs: job.pairs,
      panel: job.panel,
      prior: job.prior,
      sampleMeta: job.sampleMeta,
      sampleSheetSources: job.sampleSheetSources,
      options: job.options,
      ...(job.sraFastPath !== undefined ? { sraFastPath: job.sraFastPath } : {}),
    });
    if (outcome.status === "completed") forget(job.runId);
    return outcome;
  };

  const resumeRun = async (
    runId: string,
    { onWaiting, onStart, ...hooks }: RunHooks,
    bindings: ResumeBindings = {}
  ): Promise<ResumeOutcome> => {
    const { state, cp: leased, lease } = await leaseStopped(runId);
    let cp = leased;
    try {
      const c: PlannableCheckpoint = { runId, state, checkpoint: cp };
      let plan = await planFor(c);
      let unmet = unmetRequirements(plan.requirements, bindings);
      if (unmet.some((r) => r.kind !== "online")) return { status: "needs-input", plan, unmet };
      // Only the network is missing: hold the lease and wait, never fail samples for it. Pause
      // (the soft stop) ends the wait too: the run is saved as paused and the lease released.
      while (unmet.length > 0) {
        onWaiting?.("network");
        try {
          await whenOnline(anySignal(hooks.signal, hooks.stopSignal));
        } catch (err) {
          if (!(isAbortError(err) && hooks.stopSignal?.aborted && !hooks.signal?.aborted)) throw err;
        } finally {
          onWaiting?.(null);
        }
        if (hooks.signal?.aborted) throw abortError();
        if (hooks.stopSignal?.aborted) {
          await store.setStatus(runId, "paused");
          held = true;
          return { status: "paused" };
        }
        plan = await planFor(c);
        unmet = unmetRequirements(plan.requirements, bindings);
        if (unmet.some((r) => r.kind !== "online")) return { status: "needs-input", plan, unmet };
      }
      const { panel, prior } = await deps.resolveRun(cp);
      // Leftover partial downloads from the interrupted session are never reused.
      await cleanTempDownloads(await classify(), runId);
      const skipped = plan.remaining.filter((s) => bindings.skip?.includes(s) && !bindings.inputs?.has(s));
      const repasted = plan.requirements.some((r) => r.kind === "presigned-repaste") && (bindings.inputs?.size ?? 0) > 0;
      if (skipped.length > 0 || repasted) {
        for (const s of skipped) cp = withFailed(cp, s, FASTQ_NOT_FOUND_ON_RESUME, now());
        // Re-pasted links: only the fresh (secret-free) link ids and redacted URLs are stored.
        if (repasted && bindings.inputs) cp = withPresignedLinks(cp, bindings.inputs, now());
        await store.put(cp);
      }
      // A queued run that never started has no progress to carry (and no "Resumed" chip).
      const fresh = isFresh(leased);
      if (cp.status !== "active") await store.setStatus(runId, "active");
      onStart?.();
      const pairs: ResumablePair[] = cp.pairs.map((p) => {
        const live = bindings.inputs?.get(p.sample);
        return live && plan.remaining.includes(p.sample) ? { ...p, r1: live.r1, r2: live.r2 } : p;
      });
      const outcome = await runWithCheckpoint(runId, {
        ...hooks,
        runId,
        runName: cp.runName,
        pairs,
        panel,
        prior,
        sampleMeta: cp.sampleMeta,
        sampleSheetSources: cp.sampleSheetSources,
        options: cp.options,
        ...(cp.sraFastPath !== undefined ? { sraFastPath: cp.sraFastPath } : {}),
        ...(fresh && skipped.length === 0 ? {} : { resume: resumeOf(cp) }),
      });
      if (outcome.status === "completed") forget(runId);
      return outcome;
    } finally {
      await lease.release();
    }
  };

  const callCompletedRun = async (
    runId: string,
    { onStart, ...hooks }: Omit<RunHooks, "stopSignal" | "onWaiting">
  ): Promise<CallCompletedOutcome> => {
    const { cp, lease } = await leaseStopped(runId);
    try {
      if (Object.keys(cp.completed).length === 0) {
        await discardFiles(runId);
        return { status: "discarded" };
      }
      const { panel, prior } = await deps.resolveRun(cp);
      await cleanTempDownloads(await classify(), runId);
      if (cp.status !== "active") await store.setStatus(runId, "active");
      onStart?.();
      const outcome = await runWithCheckpoint(runId, {
        ...hooks,
        runId,
        runName: cp.runName,
        pairs: cp.pairs,
        panel,
        prior,
        sampleMeta: cp.sampleMeta,
        sampleSheetSources: cp.sampleSheetSources,
        options: cp.options,
        ...(cp.sraFastPath !== undefined ? { sraFastPath: cp.sraFastPath } : {}),
        resume: resumeOf(cp),
        subset: "completed-only",
      });
      if (outcome.status !== "completed") throw new Error(`Run ${runId} stopped before its record was saved.`);
      forget(runId);
      return outcome;
    } finally {
      await lease.release();
    }
  };

  /** Re-runs a queued re-call under its own lease; its checkpoint goes whatever the outcome. */
  const recallRun = async (runId: string, hooks: RunHooks): Promise<QueueOutcome> => {
    const lease = await leases.acquire(runId);
    try {
      const entry = await store.get(runId);
      if (!entry?.ok || entry.checkpoint.job !== "recall") return { status: "skipped", reason: "gone" };
      if (!deps.runRecall) throw new Error("Re-calls can't run here.");
      await store.setStatus(runId, "active");
      hooks.onStart?.();
      try {
        const record = await deps.runRecall(entry.checkpoint, { signal: hooks.signal, onProgress: hooks.onProgress });
        return { status: "completed", record };
      } catch (err) {
        if (err instanceof RunInputsMissingError && err.reason === "target-run-missing") {
          return { status: "skipped", reason: "target-run-missing" };
        }
        throw err;
      } finally {
        // A re-call is fast and restartable: cancelled, failed or done, it leaves the queue.
        await discardCheckpointOnly(runId);
      }
    } finally {
      await lease.release();
    }
  };

  const discardCheckpointOnly = async (runId: string) => {
    await store.delete(runId);
    forget(runId);
  };

  const queueEntries = async (): Promise<QueueEntry[]> => {
    const classified = await classify();
    const byId = new Map(classified.map((c) => [c.runId, c]));
    const entries: QueueEntry[] = [];
    for (const f of [...front]) {
      const c = byId.get(f.runId);
      if (!c?.checkpoint || !(c.state === "interrupted" || c.state === "paused" || c.state === "queued")) {
        removeRequest(f.runId);
        continue;
      }
      const unmet = f.request === "call-completed" ? [] : await unmetFor(c);
      entries.push({
        runId: c.runId,
        checkpoint: c.checkpoint,
        request: f.request,
        kind: jobKind(c.checkpoint, f.request),
        ...waiting(unmet),
      });
    }
    for (const c of classified) {
      if (c.state !== "queued" || front.some((f) => f.runId === c.runId)) continue;
      const fresh = c.checkpoint.job === "new-run" && isFresh(c.checkpoint) && live.has(c.runId);
      const unmet = c.checkpoint.job === "recall" || fresh ? [] : await unmetFor(c);
      entries.push({ runId: c.runId, checkpoint: c.checkpoint, kind: jobKind(c.checkpoint), ...waiting(unmet) });
    }
    return entries;
  };

  const unmetFor = async (c: PlannableCheckpoint): Promise<ResumeRequirement[]> =>
    unmetRequirements((await planFor(c)).requirements, bindingsFor(c.runId));

  const takeJob = (e: QueueEntry): QueuedRun => {
    const { runId, checkpoint: cp, kind } = e;
    return {
      runId,
      runName: cp.runName,
      kind,
      run: (hooks) =>
        exclusive(async (): Promise<QueueOutcome> => {
          if (kind === "call-completed") return callCompletedRun(runId, hooks);
          if (kind === "recall") return recallRun(runId, hooks);
          const job = live.get(runId);
          if (kind === "new-run" && job) {
            const entry = await store.get(runId);
            if (!entry?.ok || entry.checkpoint.status !== "queued") return { status: "skipped", reason: "gone" };
            return runLive(job, hooks);
          }
          try {
            const outcome = await resumeRun(runId, hooks, bindingsFor(runId));
            if (outcome.status !== "needs-input") supplied.delete(runId);
            return outcome;
          } catch (err) {
            // A queued run that fails before it starts shows as failed (like any failed run), so the
            // drainer doesn't pick it again. Another tab holding it isn't a failure of the run.
            if (!isAbortError(err) && !(err instanceof LeaseHeldError)) {
              const entry = await store.get(runId);
              if (entry?.ok && entry.checkpoint.status === "queued") await recordFailure(runId, err);
            }
            throw err;
          }
        }),
    };
  };

  return {
    startNewRun: (job, hooks) =>
      exclusive(async () => {
        // Lease first: no other tab ever sees the `active` checkpoint without its lease (as interrupted).
        const lease = await leases.acquire(job.runId);
        try {
          await storeJob(job, "active", now());
          return await runLeased(job, hooks);
        } finally {
          await lease.release();
        }
      }),

    async recover() {
      const classified = await classify();
      for (const c of classified) {
        if (c.state !== "saved") continue;
        await store.delete(c.runId);
        if (c.checkpoint && !c.checkpoint.options.keepEvidence) await files.deleteRunEvidence(c.runId);
      }
      await cleanTempDownloads(classified);
      return classified.filter((c) => c.state !== "saved");
    },

    async list() {
      return (await classify()).filter((c) => c.state !== "saved");
    },

    async discard(runId) {
      const current = (await classify()).find((c) => c.runId === runId);
      if (current?.state === "running-here" || current?.state === "running-elsewhere") {
        throw current.state === "running-here"
          ? new Error("This run is running in this tab; cancel it instead.")
          : new LeaseHeldError(runId);
      }
      await discardLeased(runId);
    },

    async checkpointRunIds() {
      return (await store.list()).map((e) => e.runId);
    },

    async inUseRunIds() {
      // Leases before checkpoints: a run holds its lease from before its checkpoint becomes `active`
      // until after it's removed (and its record saved), so a run between states shows in one of them.
      const held = [...((await leases.heldAnywhere()) ?? []), ...leases.heldHere()];
      const checkpointed = (await store.list()).map((e) => e.runId);
      return [...new Set([...held, ...checkpointed])];
    },

    autoResumable,

    async plan(runId) {
      const c = (await classify()).find((x) => x.runId === runId);
      if (!c?.checkpoint || c.checkpoint.job !== "new-run") return null;
      // What this tab already holds (a queued job's staged files, a card's earlier steps) is met.
      const plan = await planFor(c);
      return { ...plan, requirements: unmetRequirements(plan.requirements, bindingsFor(runId)) };
    },

    dirHandle: (runId) => store.getDirHandle(runId),

    resume: (runId, hooks, bindings) => exclusive(() => resumeRun(runId, hooks, bindings)),

    completedCount,

    callCompleted: (runId, hooks) => exclusive(() => callCompletedRun(runId, hooks)),

    async submit(jobs) {
      held = false;
      const first = await nextQueueOrder();
      const ids: string[] = [];
      for (const [i, submitted] of jobs.entries()) {
        const job: NewRunJob = { ...submitted, runId: submitted.runId ?? mintRunId() };
        live.set(job.runId, job);
        await storeJob(job, "queued", first + i);
        ids.push(job.runId);
      }
      return ids;
    },

    async submitRecall(job) {
      held = false;
      const runId = mintRunId();
      const t = now();
      await store.put({
        version: 1,
        runId,
        runName: job.runName,
        status: "queued",
        queueOrder: await nextQueueOrder(),
        createdAt: t,
        updatedAt: t,
        job: "recall",
        targetRunId: job.targetRunId,
        priorId: job.priorId,
        options: job.options,
      });
      return runId;
    },

    queue: () => queueEntries(),

    async next() {
      if (held) {
        // A paused tab isn't draining: let another tab own the queue meanwhile.
        releaseOwner?.();
        releaseOwner = null;
        return null;
      }
      for (const e of await queueEntries()) {
        if (e.needsInput) continue;
        const at = front.findIndex((f) => f.runId === e.runId);
        // The user's own requests run here even while another tab drains the queue.
        if (at < 0 || front[at]!.by !== "user") {
          if (!releaseOwner) releaseOwner = await leases.acquireQueueOwner();
          if (!releaseOwner) continue;
        }
        if (at >= 0) front.splice(at, 1);
        return takeJob(e);
      }
      releaseOwner?.();
      releaseOwner = null;
      return null;
    },

    async requestResume(runId, bindings) {
      held = false;
      if (bindings) supplied.set(runId, mergeBindings(supplied.get(runId), bindings));
      const current = (await classify()).find((c) => c.runId === runId);
      if (!current?.checkpoint) return;
      // A stopped run resumes in this tab, next: its bindings never leave the tab, and its status
      // stays paused or interrupted until it starts.
      if (current.state === "paused" || current.state === "interrupted") {
        removeRequest(runId);
        front.unshift({ runId, request: "resume", by: "user" });
      }
    },

    requestCallCompleted(runId) {
      held = false;
      if (!front.some((f) => f.runId === runId && f.request === "call-completed")) {
        removeRequest(runId);
        front.unshift({ runId, request: "call-completed", by: "user" });
      }
    },

    queueHeld: () => held,

    holdQueue() {
      held = true;
    },

    releaseQueue() {
      held = false;
    },

    async firstNeedingInput() {
      const classified = await classify();
      const interrupted = classified
        .filter((c): c is PlannableCheckpoint => c.state === "interrupted" && c.checkpoint.job === "new-run")
        .sort((a, b) => a.checkpoint.createdAt - b.checkpoint.createdAt);
      for (const c of interrupted) {
        if ((await unmetFor(c)).some((r) => r.kind !== "online")) return c.runId;
      }
      return (await queueEntries()).find((e) => e.needsInput && !e.request)?.runId ?? null;
    },

    async queueAutoResumes() {
      // An interrupted re-call simply runs again from its checkpoint, in its place in the queue.
      for (const c of await classify()) {
        if (c.state === "interrupted" && c.checkpoint.job === "recall") await store.setStatus(c.runId, "queued");
      }
      const ids = (await autoResumable()).filter((id) => !front.some((f) => f.runId === id));
      for (const runId of ids) front.push({ runId, request: "resume", by: "startup" });
      return ids;
    },

    async removeQueued(runId) {
      if (removeRequest(runId)) return;
      const current = (await classify()).find((c) => c.runId === runId);
      if (current?.state === "queued") await discardLeased(runId);
    },

    async clearQueue() {
      front.length = 0;
      await discardEach((await classify()).filter((c) => c.state === "queued").map((c) => c.runId));
    },

    async dropRecallsOf(targetRunId) {
      await discardEach(
        (await classify())
          .filter((c) => c.state === "queued" && c.checkpoint.job === "recall" && c.checkpoint.targetRunId === targetRunId)
          .map((c) => c.runId)
      );
    },

    async renameRecallsOf(targetRunId, runName) {
      for (const c of await classify()) {
        if (c.state === "queued" && c.checkpoint.job === "recall" && c.checkpoint.targetRunId === targetRunId) {
          await store.put({ ...c.checkpoint, runName, updatedAt: now() });
        }
      }
    },
  };
}

/** A new-run checkpoint that never started: nothing completed or failed, still in Pass 1. */
function isFresh(cp: RunCheckpoint): boolean {
  return cp.job === "new-run" && cp.stage === "demux" && Object.keys(cp.completed).length === 0 && cp.failedSamples.length === 0;
}

/** How a queue entry runs: a request as asked, a re-call, a queued run that never started, or a resume. */
function jobKind(cp: RunCheckpoint, request?: QueueEntry["request"]): QueuedRun["kind"] {
  if (request === "call-completed") return "call-completed";
  if (cp.job === "recall") return "recall";
  return !request && isFresh(cp) ? "new-run" : "resume";
}

function waiting(unmet: ResumeRequirement[]): Pick<QueueEntry, "needsInput" | "unmet"> {
  return { needsInput: unmet.some((r) => r.kind !== "online"), unmet };
}

/** Bindings from two sources combined (later inputs win per sample). */
export function mergeBindings(a: ResumeBindings | undefined, b: ResumeBindings): ResumeBindings {
  const inputs = new Map([...(a?.inputs ?? []), ...(b.inputs ?? [])]);
  const reconnected = [...new Set([...(a?.reconnected ?? []), ...(b.reconnected ?? [])])];
  const skip = [...new Set([...(a?.skip ?? []), ...(b.skip ?? [])])];
  return {
    ...(inputs.size > 0 ? { inputs } : {}),
    ...(reconnected.length > 0 ? { reconnected } : {}),
    ...(skip.length > 0 ? { skip } : {}),
  };
}

const REMOTE_PROVIDERS: readonly RemoteProvider[] = ["basespace", "gdrive", "s3"];

/** This browser's resume capabilities: the folder-handle API, and the providers whose reconnect is registered. */
function browserCapabilities(): Omit<ResumeEnv, "online"> {
  return {
    directoryHandles: directoryPicker() !== null,
    reconnectable: new Set(REMOTE_PROVIDERS.filter((p) => getReconnect(p) !== undefined)),
  };
}

/** Aborts when either signal does (`undefined` when neither is given). */
function anySignal(...signals: Array<AbortSignal | undefined>): AbortSignal | undefined {
  const given = signals.filter((s): s is AbortSignal => s !== undefined);
  if (given.length <= 1) return given[0];
  const ac = new AbortController();
  for (const s of given) {
    if (s.aborted) ac.abort();
    else s.addEventListener("abort", () => ac.abort(), { once: true });
  }
  return ac.signal;
}

/** Resolves on the window's next `online` event; rejects with an AbortError when `signal` aborts. */
function windowOnline(signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortError());
    if (typeof window === "undefined") return resolve();
    const done = () => {
      window.removeEventListener("online", done);
      signal?.removeEventListener("abort", aborted);
      resolve();
    };
    const aborted = () => {
      window.removeEventListener("online", done);
      reject(abortError());
    };
    window.addEventListener("online", done, { once: true });
    signal?.addEventListener("abort", aborted, { once: true });
  });
}

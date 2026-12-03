/**
 * App run controller: owns the lifecycle of runs this tab executes, so it can be tested without
 * React. A new run goes submit -> checkpoint (`active`) -> lease -> run -> record saved ->
 * checkpoint removed (by the runner, before evidence is dropped) -> lease released.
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
 * Later tickets add the persisted queue here.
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
import type { LocalFolderSelection } from "./localFolder";
import {
  checkpointProgress,
  everyLocalMateHasPath,
  newRunCheckpoint,
  resumeOf,
  withEvidenceMissing,
  withFailed,
  withPresignedLinks,
  type NewRunCheckpoint,
  type ResumablePair,
} from "./runCheckpoint";
import { LeaseHeldError, type RunLeases } from "./runLease";
import {
  classifyCheckpoints,
  planResume,
  type BlockedReason,
  type ClassifiedCheckpoint,
  type PlannableCheckpoint,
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
  /**
   * The folder the local pairs were staged from through a directory handle. When every local mate
   * is under it, the handle is stored so the run resumes with one permission click.
   */
  localFolder?: Pick<LocalFolderSelection, "handle" | "relativePaths">;
}

/** What the caller wires to the UI for one run. */
export type RunHooks = Pick<ExecuteNewRunArgs, "signal" | "stopSignal" | "onProgress" | "onPause" | "resolvers"> & {
  /** A resume is waiting for something outside the app (`"network"`), or no longer (`null`). */
  onWaiting?: (waiting: "network" | null) => void;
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
  readonly reason: BlockedReason;
  constructor(reason: BlockedReason, message: string) {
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
  deleteRunTempFastqs(runId: string): Promise<void>;
  listRunDirIds(): Promise<string[]>;
  /** Samples whose `.tpe1` is missing or not the expected byte length. */
  verifyRunEvidence(runId: string, expected: Record<string, number>): Promise<string[]>;
}

/** The merged panel and prior a checkpoint's run needs (resolved, not stored). Throws when gone. */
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
  /** Resolves when the browser comes back online. Defaults to the window `online` event. */
  whenOnline?: (signal?: AbortSignal) => Promise<void>;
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
  /** Deletes the run's OPFS directory, its checkpoint and directory handle. */
  discard(runId: string): Promise<void>;
  /** Every checkpoint's run ID (unreadable ones included), for the orphan sweep and storage figure. */
  checkpointRunIds(): Promise<string[]>;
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
}

export function createRunController(deps: RunControllerDeps): RunController {
  const { store, leases, files } = deps;
  const now = deps.now ?? Date.now;
  const isOnline = () => (deps.online ? deps.online() : typeof navigator === "undefined" || navigator.onLine !== false);
  const env = (): ResumeEnv => ({ online: isOnline() });
  const whenOnline = deps.whenOnline ?? windowOnline;

  /** Why the checkpoint's panel or prior can't be resolved, or `null` when both are there. */
  const blockedReason = async (cp: NewRunCheckpoint): Promise<BlockedReason | null> => {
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
      if (outcome.status === "paused") await store.setStatus(runId, "paused");
      return outcome;
    } catch (err) {
      // Cancel: finished samples wait (paused, so nothing auto-resumes them) for the user's choice;
      // with none there's nothing to choose. Any other failure keeps the checkpoint (interrupted).
      if (isAbortError(err)) {
        if ((await completedCount(runId)) > 0) await store.setStatus(runId, "paused");
        else await discardFiles(runId);
      }
      throw err;
    }
  };

  const classify = async (): Promise<ClassifiedCheckpoint[]> => {
    const [entries, heldAnywhere, savedRunIds] = await Promise.all([
      store.list(),
      leases.heldAnywhere(),
      deps.savedRunIds(),
    ]);
    return classifyCheckpoints(entries, { heldHere: leases.heldHere(), heldAnywhere, savedRunIds, now: now() });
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
    if (current.state !== "interrupted" && current.state !== "paused") {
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
        cp = withEvidenceMissing(cp, damaged, now()) as NewRunCheckpoint;
        await store.put(cp);
      }
      return { state: current.state, cp, lease };
    } catch (err) {
      await lease.release();
      throw err;
    }
  };

  const discardFiles = async (runId: string) => {
    await files.deleteRunFiles(runId);
    await store.delete(runId);
  };

  return {
    startNewRun: (job, hooks) => exclusive(async () => {
      const relativePathOf = job.localFolder ? (f: File) => job.localFolder!.relativePaths.get(f) : undefined;
      const dirHandleStored = Boolean(relativePathOf && everyLocalMateHasPath(job.pairs, relativePathOf));
      // The handle goes in first: a checkpoint never says "directory-handle" without one stored.
      if (dirHandleStored) await store.putDirHandle(job.runId, job.localFolder!.handle);
      await store.put(
        newRunCheckpoint({
          runId: job.runId,
          runName: job.runName,
          status: "active",
          queueOrder: now(),
          now: now(),
          pairs: job.pairs,
          panel: job.panel.selection,
          prior: job.prior,
          options: job.options,
          sampleMeta: job.sampleMeta,
          sampleSheetSources: job.sampleSheetSources,
          relativePathOf,
          dirHandleStored,
        })
      );
      const lease = await leases.acquire(job.runId);
      try {
        return await runWithCheckpoint(job.runId, {
          ...hooks,
          runId: job.runId,
          runName: job.runName,
          pairs: job.pairs,
          panel: job.panel,
          prior: job.prior,
          sampleMeta: job.sampleMeta,
          sampleSheetSources: job.sampleSheetSources,
          options: job.options,
        });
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
      const held = new Set([
        ...((await leases.heldAnywhere()) ?? []),
        ...leases.heldHere(),
        ...classified.filter((c) => c.state === "running-elsewhere").map((c) => c.runId),
      ]);
      for (const runId of await files.listRunDirIds()) {
        if (!held.has(runId)) await files.deleteRunTempFastqs(runId);
      }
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
      await discardFiles(runId);
    },

    async checkpointRunIds() {
      return (await store.list()).map((e) => e.runId);
    },

    async autoResumable() {
      const interrupted = (await classify()).filter(
        (c): c is PlannableCheckpoint => c.state === "interrupted" && Boolean(c.checkpoint)
      );
      const eligible: PlannableCheckpoint[] = [];
      for (const c of interrupted) if ((await planFor(c)).auto) eligible.push(c);
      return eligible
        .sort((a, b) => a.checkpoint.createdAt - b.checkpoint.createdAt || a.checkpoint.queueOrder - b.checkpoint.queueOrder)
        .map((c) => c.runId);
    },

    async plan(runId) {
      const c = (await classify()).find((x) => x.runId === runId);
      if (!c?.checkpoint || c.checkpoint.job !== "new-run") return null;
      return planFor(c);
    },

    dirHandle: (runId) => store.getDirHandle(runId),

    resume: (runId, { onWaiting, ...hooks }, bindings = {}) =>
      exclusive(async () => {
        const { state, cp: leased, lease } = await leaseStopped(runId);
        let cp = leased;
        try {
          const c: PlannableCheckpoint = { runId, state, checkpoint: cp };
          let plan = await planFor(c);
          let unmet = unmetRequirements(plan.requirements, bindings);
          if (unmet.some((r) => r.kind !== "online")) return { status: "needs-input", plan, unmet };
          // Only the network is missing: hold the lease and wait, never fail samples for it.
          while (unmet.length > 0) {
            onWaiting?.("network");
            try {
              await whenOnline(hooks.signal);
            } finally {
              onWaiting?.(null);
            }
            if (hooks.signal?.aborted) throw abortError();
            plan = await planFor(c);
            unmet = unmetRequirements(plan.requirements, bindings);
            if (unmet.some((r) => r.kind !== "online")) return { status: "needs-input", plan, unmet };
          }
          const { panel, prior } = await deps.resolveRun(cp);
          // Leftover partial downloads from the interrupted session are never reused.
          await files.deleteRunTempFastqs(runId);
          const skipped = plan.remaining.filter((s) => bindings.skip?.includes(s) && !bindings.inputs?.has(s));
          const repasted = plan.requirements.some((r) => r.kind === "presigned-repaste") && (bindings.inputs?.size ?? 0) > 0;
          if (skipped.length > 0 || repasted) {
            for (const s of skipped) cp = withFailed(cp, s, FASTQ_NOT_FOUND_ON_RESUME, now()) as NewRunCheckpoint;
            // Re-pasted links: only the fresh (secret-free) link ids and redacted URLs are stored.
            if (repasted && bindings.inputs) cp = withPresignedLinks(cp, bindings.inputs, now());
            await store.put(cp);
          }
          if (cp.status !== "active") await store.setStatus(runId, "active");
          const pairs: ResumablePair[] = cp.pairs.map((p) => {
            const live = bindings.inputs?.get(p.sample);
            return live && plan.remaining.includes(p.sample) ? { ...p, r1: live.r1, r2: live.r2 } : p;
          });
          return await runWithCheckpoint(runId, {
            ...hooks,
            runId,
            runName: cp.runName,
            pairs,
            panel,
            prior,
            sampleMeta: cp.sampleMeta,
            sampleSheetSources: cp.sampleSheetSources,
            options: cp.options,
            resume: resumeOf(cp),
          });
        } finally {
          await lease.release();
        }
      }),

    completedCount,

    callCompleted: (runId, hooks) =>
      exclusive(async (): Promise<CallCompletedOutcome> => {
        const { cp, lease } = await leaseStopped(runId);
        try {
          if (Object.keys(cp.completed).length === 0) {
            await discardFiles(runId);
            return { status: "discarded" };
          }
          const { panel, prior } = await deps.resolveRun(cp);
          await files.deleteRunTempFastqs(runId);
          if (cp.status !== "active") await store.setStatus(runId, "active");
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
            resume: resumeOf(cp),
            subset: "completed-only",
          });
          if (outcome.status !== "completed") throw new Error(`Run ${runId} stopped before its record was saved.`);
          return outcome;
        } finally {
          await lease.release();
        }
      }),
  };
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

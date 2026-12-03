/**
 * App run controller: owns the lifecycle of runs this tab executes, so it can be tested without
 * React. A new run goes submit -> checkpoint (`active`) -> lease -> run -> record saved ->
 * checkpoint removed (by the runner, before evidence is dropped) -> lease released.
 *
 * On startup `recover()` finishes post-save leftovers silently, deletes temp FASTQs for runs no tab
 * holds, and classifies the rest. `autoResumable()` names the interrupted checkpoints that can
 * continue without the user, oldest first, and `resume()` continues one: lease, verify evidence,
 * plan, then run with the checkpoint's progress. This tab runs one job at a time.
 * Later tickets add pause, cancel-choice and the persisted queue here.
 */
import type { ExecuteNewRunArgs } from "../engine/runner";
import type { MergedPanelPayload } from "../panels/catalog";
import { checkpointSink, type CheckpointStore } from "../storage/checkpointStore";
import type { MatchedFastqPair, PriorDbRecord, RunOptions, RunRecord, SampleMeta, SampleSheetSourceRef } from "../types";
import { isAbortError } from "./abort";
import { newRunCheckpoint, resumeOf, withEvidenceMissing, type NewRunCheckpoint } from "./runCheckpoint";
import { LeaseHeldError, type RunLeases } from "./runLease";
import {
  classifyCheckpoints,
  planResume,
  type ClassifiedCheckpoint,
  type PlannableCheckpoint,
  type ResumeEnv,
  type ResumePlan,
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
}

/** What the caller wires to the UI for one run. */
export type RunHooks = Pick<ExecuteNewRunArgs, "signal" | "onProgress" | "onPause" | "resolvers">;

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
  /** It can't continue without the user (or its stage isn't resumable yet); it stays where it is. */
  | { status: "needs-input"; plan: ResumePlan };

export interface RunControllerDeps {
  store: CheckpointStore;
  leases: RunLeases;
  runNewRun(args: ExecuteNewRunArgs): Promise<RunRecord>;
  files: RunFiles;
  /** IDs of saved run records. */
  savedRunIds(): Promise<ReadonlySet<string>>;
  /** Resolves a checkpoint's panel selection and prior reference for a resume. */
  resolveRun(checkpoint: NewRunCheckpoint): Promise<ResolvedRunInputs>;
  /** Defaults to `navigator.onLine` (true when unknown). */
  online?: () => boolean;
  now?: () => number;
}

export interface RunController {
  /** Checkpoints, leases and runs a new job in this tab; resolves with the saved record. */
  startNewRun(job: NewRunJob, hooks: RunHooks): Promise<RunRecord>;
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
  /**
   * Continues a paused or interrupted checkpoint in this tab. It verifies the completed samples'
   * evidence first: a missing or damaged `.tpe1` puts that sample back to remaining (and the run
   * back into Pass 1). Returns `needs-input` without running when requirements are left.
   */
  resume(runId: string, hooks: RunHooks): Promise<ResumeOutcome>;
}

export function createRunController(deps: RunControllerDeps): RunController {
  const { store, leases, files } = deps;
  const now = deps.now ?? Date.now;
  const env = (): ResumeEnv => ({
    online: deps.online ? deps.online() : typeof navigator === "undefined" || navigator.onLine !== false,
  });

  // One worker pool at a time: jobs started through this controller run one after another.
  let tail: Promise<unknown> = Promise.resolve();
  const exclusive = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = tail.then(fn, fn);
    tail = next.catch(() => {});
    return next;
  };

  /** Runs with the checkpoint sink while the caller holds the lease. */
  const runWithCheckpoint = async (runId: string, args: Omit<ExecuteNewRunArgs, "checkpoint">) => {
    try {
      return await deps.runNewRun({ ...args, checkpoint: checkpointSink(store, runId) });
    } catch (err) {
      // Cancel still discards everything until the cancel choice (ticket 06) lands. Any other
      // failure keeps the checkpoint, so the run shows as interrupted.
      if (isAbortError(err)) await discardFiles(runId);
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

  const discardFiles = async (runId: string) => {
    await files.deleteRunFiles(runId);
    await store.delete(runId);
  };

  return {
    startNewRun: (job, hooks) => exclusive(async () => {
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
      const e = env();
      return (await classify())
        .filter((c): c is PlannableCheckpoint => c.state === "interrupted" && Boolean(c.checkpoint))
        .filter((c) => planResume(c, e).auto)
        .sort((a, b) => a.checkpoint.createdAt - b.checkpoint.createdAt || a.checkpoint.queueOrder - b.checkpoint.queueOrder)
        .map((c) => c.runId);
    },

    resume: (runId, hooks) =>
      exclusive(async () => {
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
          const plan = planResume({ runId, state: current.state, checkpoint: cp }, env());
          // Pass 1 resume (only the remaining samples) arrives in ticket 04.
          if (plan.requirements.length > 0 || cp.stage !== "pass2" || plan.remaining.length > 0) {
            return { status: "needs-input", plan };
          }
          const { panel, prior } = await deps.resolveRun(cp);
          if (cp.status !== "active") await store.setStatus(runId, "active");
          const record = await runWithCheckpoint(runId, {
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
          });
          return { status: "completed", record };
        } finally {
          await lease.release();
        }
      }),
  };
}

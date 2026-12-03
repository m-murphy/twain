/**
 * App run controller: owns the lifecycle of runs this tab executes, so it can be tested without
 * React. A new run goes submit -> checkpoint (`active`) -> lease -> run -> record saved ->
 * checkpoint removed (by the runner, before evidence is dropped) -> lease released.
 *
 * On startup `recover()` finishes post-save leftovers silently, deletes temp FASTQs for runs no tab
 * holds, and classifies the rest. Later tickets add resume, pause, cancel-choice and the persisted
 * queue here.
 */
import type { ExecuteNewRunArgs } from "../engine/runner";
import type { MergedPanelPayload } from "../panels/catalog";
import { checkpointSink, type CheckpointStore } from "../storage/checkpointStore";
import type { MatchedFastqPair, PriorDbRecord, RunOptions, RunRecord, SampleMeta, SampleSheetSourceRef } from "../types";
import { isAbortError } from "./abort";
import { newRunCheckpoint } from "./runCheckpoint";
import { LeaseHeldError, type RunLeases } from "./runLease";
import { classifyCheckpoints, type ClassifiedCheckpoint } from "./runRecovery";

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
}

export interface RunControllerDeps {
  store: CheckpointStore;
  leases: RunLeases;
  runNewRun(args: ExecuteNewRunArgs): Promise<RunRecord>;
  files: RunFiles;
  /** IDs of saved run records. */
  savedRunIds(): Promise<ReadonlySet<string>>;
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
}

export function createRunController(deps: RunControllerDeps): RunController {
  const { store, leases, files } = deps;
  const now = deps.now ?? Date.now;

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
    async startNewRun(job, hooks) {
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
        return await deps.runNewRun({
          ...hooks,
          runId: job.runId,
          runName: job.runName,
          pairs: job.pairs,
          panel: job.panel,
          prior: job.prior,
          sampleMeta: job.sampleMeta,
          sampleSheetSources: job.sampleSheetSources,
          options: job.options,
          checkpoint: checkpointSink(store, job.runId),
        });
      } catch (err) {
        // Cancel still discards everything until the cancel choice (ticket 06) lands. Any other
        // failure keeps the checkpoint, so the run shows as interrupted.
        if (isAbortError(err)) await discardFiles(job.runId);
        throw err;
      } finally {
        await lease.release();
      }
    },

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
  };
}

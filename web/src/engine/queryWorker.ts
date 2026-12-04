/**
 * Warm query worker: a lazy singleton over the existing `worker.ts` entrypoint that answers
 * resistance-bundle and export-projection queries from a worker-side OPFS text cache.
 *
 * - Spawned on first query; terminated after `QUERY_WORKER_IDLE_MS` without traffic, or once its
 *   WASM memory passes `QUERY_WORKER_RECYCLE_BYTES` (respawned on the next query).
 * - Latest wins: a new request on the same `channel` cancels the previous one, and an aborted
 *   `signal` rejects with `AbortError`. Superseded replies are ignored.
 * - Call `invalidateQueryCache(runId)` after re-annotate / re-call / delete. The cache also
 *   self-heals, because every file is keyed by its `rawBytes:compressedBytes` fingerprint.
 */
import { abortError } from "../lib/abort";
import type {
  ResistanceBundle,
  ResistanceCohortConfig,
  ResistanceExportFormat,
  ResistanceUniverse,
} from "../lib/resistanceBundle";
import { resistanceSettingsToFilterPolicyJson, type ResistanceFilterSettings } from "../lib/resistanceProfiles";
import type { RunRecord } from "../types";
import type { OutputFileRef, QueryWorkerPayload, ResistanceQueryFiles } from "./queryHandlers";
import type { ExportReportJson, ProjectRunResult } from "./runner";
import type { SerializedWorkerError, WorkerControlMessage } from "./worker";

export const QUERY_WORKER_IDLE_MS = 5 * 60 * 1000;
export const QUERY_WORKER_RECYCLE_BYTES = 160 * 1024 * 1024;

interface QueryReply {
  id: number;
  ok?: boolean;
  error?: string;
  errorInfo?: SerializedWorkerError;
  wasmMemoryBytes?: number;
  progress?: unknown;
  planRequest?: unknown;
  [key: string]: unknown;
}

interface Pending {
  resolve: (r: QueryReply) => void;
  reject: (e: Error) => void;
  channel?: string;
  detach?: () => void;
}

export interface QueryRequestOptions {
  signal?: AbortSignal;
  /** Requests sharing a channel are latest-wins: a newer one cancels the older one. */
  channel?: string;
}

export interface QueryWorkerClientOptions {
  spawn?: () => Worker;
  idleMs?: number;
  recycleBytes?: number;
}

function spawnQueryWorker(): Worker {
  return new Worker(new URL("./worker.ts", import.meta.url), { type: "module" });
}

export class QueryWorkerClient {
  private worker: Worker | null = null;
  private nextId = 1;
  private pending = new Map<number, Pending>();
  private channels = new Map<string, number>();
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private lastMemoryBytes = 0;
  private readonly spawn: () => Worker;
  private readonly idleMs: number;
  private readonly recycleBytes: number;

  constructor(opts: QueryWorkerClientOptions = {}) {
    this.spawn = opts.spawn ?? spawnQueryWorker;
    this.idleMs = opts.idleMs ?? QUERY_WORKER_IDLE_MS;
    this.recycleBytes = opts.recycleBytes ?? QUERY_WORKER_RECYCLE_BYTES;
  }

  /** `true` while a worker is alive (it holds the cache). */
  get alive(): boolean {
    return this.worker !== null;
  }

  request(payload: QueryWorkerPayload, opts: QueryRequestOptions = {}): Promise<QueryReply> {
    const { signal, channel } = opts;
    if (signal?.aborted) return Promise.reject(abortError("Query superseded"));
    if (channel !== undefined) {
      const prev = this.channels.get(channel);
      if (prev !== undefined) this.cancel(prev);
    }
    const worker = this.ensureWorker();
    this.clearIdle();
    const id = this.nextId++;
    return new Promise<QueryReply>((resolve, reject) => {
      const entry: Pending = { resolve, reject, channel };
      if (signal) {
        const onAbort = () => this.cancel(id);
        signal.addEventListener("abort", onAbort, { once: true });
        entry.detach = () => signal.removeEventListener("abort", onAbort);
      }
      this.pending.set(id, entry);
      if (channel !== undefined) this.channels.set(channel, id);
      worker.postMessage({ id, ...payload });
    });
  }

  /** Clears the worker-side cache for one run (or all). A no-op when no worker is alive. */
  async invalidate(runId?: string | null): Promise<void> {
    if (!this.worker) return;
    await this.request({ type: "invalidate_query_cache", runId: runId ?? null });
  }

  dispose(): void {
    this.clearIdle();
    this.worker?.terminate();
    this.worker = null;
    for (const p of this.pending.values()) {
      p.detach?.();
      p.reject(abortError("Query worker disposed"));
    }
    this.pending.clear();
    this.channels.clear();
  }

  private ensureWorker(): Worker {
    if (this.worker) return this.worker;
    const w = this.spawn();
    w.onmessage = (ev: MessageEvent<QueryReply>) => {
      if (this.worker === w) this.onReply(ev.data);
    };
    w.onerror = (ev: ErrorEvent) => {
      if (this.worker !== w) return;
      this.worker = null;
      w.terminate();
      const err = new Error(ev.message || "Query worker runtime error");
      for (const p of this.pending.values()) {
        p.detach?.();
        p.reject(err);
      }
      this.pending.clear();
      this.channels.clear();
    };
    this.worker = w;
    this.lastMemoryBytes = 0;
    return w;
  }

  private onReply(msg: QueryReply): void {
    if (msg.progress === true || msg.planRequest === true) return;
    if (typeof msg.wasmMemoryBytes === "number") this.lastMemoryBytes = msg.wasmMemoryBytes;
    const p = this.take(msg.id);
    if (p) {
      if (msg.ok) p.resolve(msg);
      else p.reject(replyError(msg));
    }
    this.afterSettle();
  }

  private cancel(id: number): void {
    const p = this.take(id);
    if (!p) return;
    const cancel: WorkerControlMessage = { type: "cancel", targetId: id };
    this.worker?.postMessage(cancel);
    p.reject(abortError("Query superseded"));
    this.afterSettle();
  }

  private take(id: number): Pending | undefined {
    const p = this.pending.get(id);
    if (!p) return undefined;
    this.pending.delete(id);
    p.detach?.();
    if (p.channel !== undefined && this.channels.get(p.channel) === id) this.channels.delete(p.channel);
    return p;
  }

  private afterSettle(): void {
    if (this.pending.size > 0 || !this.worker) return;
    if (this.lastMemoryBytes > this.recycleBytes) {
      this.worker.terminate();
      this.worker = null;
      return;
    }
    this.clearIdle();
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.pending.size === 0 && this.worker) {
        this.worker.terminate();
        this.worker = null;
      }
    }, this.idleMs);
  }

  private clearIdle(): void {
    if (this.idleTimer !== null) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }
}

function replyError(reply: QueryReply): Error {
  const message = reply.errorInfo?.message ?? reply.error ?? "Query failed";
  if (reply.errorInfo?.errorName === "AbortError") return abortError(message);
  return new Error(message);
}

// ---------------------------------------------------------------------------
// Singleton + typed helpers
// ---------------------------------------------------------------------------

let client: QueryWorkerClient | null = null;

export function getQueryWorkerClient(): QueryWorkerClient {
  client ??= new QueryWorkerClient();
  return client;
}

/** Terminates the singleton (tests, app teardown). The next query spawns a fresh worker. */
export function disposeQueryWorker(): void {
  client?.dispose();
  client = null;
}

/** The run fields the query helpers need. */
export type QueryRun = Pick<RunRecord, "id" | "outputs">;

/** Either profile settings (serialized by the sole policy serializer) or a prebuilt policy JSON. */
export type ResistancePolicyInput = ResistanceFilterSettings | { policyJson: string };

export interface ResistanceQueryOptions extends QueryRequestOptions {
  universe?: ResistanceUniverse | null;
  cohort?: ResistanceCohortConfig | null;
}

export interface ResistanceBundleResult {
  bundle: ResistanceBundle;
  /** Round-trip time on the main thread. */
  ms: number;
  /** Files served from the warm cache. */
  cacheHits: number;
  /** OPFS keys read (cache misses). */
  filesRead: string[];
}

export function outputFileRef(run: QueryRun, fileName: string): OutputFileRef | null {
  const o = run.outputs.find((x) => x.fileName === fileName);
  return o ? { opfsKey: o.opfsKey, fingerprint: `${o.rawBytes}:${o.compressedBytes}` } : null;
}

export function resistanceQueryFiles(run: QueryRun): ResistanceQueryFiles {
  const aaCalls = outputFileRef(run, "aa_calls.tsv");
  if (!aaCalls) throw new Error("aa_calls.tsv not found — run Re-annotate first.");
  return {
    aaCalls,
    aaVariants: outputFileRef(run, "aa_variants.tsv"),
    aaHaplotypes: outputFileRef(run, "aa_haplotypes.tsv"),
    alleles: outputFileRef(run, "alleles.tsv"),
    haplotypes: outputFileRef(run, "haplotypes.tsv"),
  };
}

function policyJsonOf(policy: ResistancePolicyInput): string {
  return "policyJson" in policy ? policy.policyJson : resistanceSettingsToFilterPolicyJson(policy);
}

function jsonOrNull(v: unknown): string | null {
  return v == null ? null : JSON.stringify(v);
}

function now(): number {
  return typeof performance !== "undefined" ? performance.now() : Date.now();
}

function toProjectResult(reply: QueryReply): ProjectRunResult {
  return {
    primaryTsv: String(reply.primaryTsv ?? ""),
    uncollapsedTsv: String(reply.uncollapsedTsv ?? ""),
    report: reply.reportJson ? (JSON.parse(String(reply.reportJson)) as ExportReportJson) : null,
  };
}

/** Projects the full structured resistance bundle (Resistance tab). */
export async function queryResistanceBundle(
  run: QueryRun,
  policy: ResistancePolicyInput,
  opts: ResistanceQueryOptions = {}
): Promise<ResistanceBundleResult> {
  const t0 = now();
  const reply = await getQueryWorkerClient().request(
    {
      type: "query_resistance_bundle",
      runId: run.id,
      files: resistanceQueryFiles(run),
      policyJson: policyJsonOf(policy),
      universeJson: jsonOrNull(opts.universe),
      cohortJson: jsonOrNull(opts.cohort),
    },
    opts
  );
  return {
    bundle: JSON.parse(String(reply.bundleJson)) as ResistanceBundle,
    ms: now() - t0,
    cacheHits: Number(reply.cacheHits ?? 0),
    filesRead: (reply.filesRead as string[] | undefined) ?? [],
  };
}

/** Formats one resistance export table (`summary`, `allele_prev`, `matrix`, `resmarker`, …). */
export async function queryProjectResistance(
  run: QueryRun,
  policy: ResistancePolicyInput,
  format: ResistanceExportFormat,
  opts: ResistanceQueryOptions = {}
): Promise<ProjectRunResult> {
  const reply = await getQueryWorkerClient().request(
    {
      type: "query_project_resistance",
      runId: run.id,
      files: resistanceQueryFiles(run),
      policyJson: policyJsonOf(policy),
      format,
      universeJson: jsonOrNull(opts.universe),
      cohortJson: jsonOrNull(opts.cohort),
    },
    opts
  );
  return toProjectResult(reply);
}

export interface AlleleProjectionInput {
  policyJson: string;
  referenceFasta?: string | null;
  trfMaskFasta?: string | null;
}

/** Projects saved canonical allele tables into Core / Exact / Masked allele exports. */
export async function queryProjectAlleles(
  run: QueryRun,
  input: AlleleProjectionInput,
  opts: QueryRequestOptions = {}
): Promise<ProjectRunResult> {
  const alleles = outputFileRef(run, "alleles.tsv");
  const haplotypes = outputFileRef(run, "haplotypes.tsv");
  if (!alleles || !haplotypes) {
    throw new Error("Canonical outputs (alleles.tsv / haplotypes.tsv) not found — run Re-annotate first.");
  }
  const reply = await getQueryWorkerClient().request(
    {
      type: "query_project_alleles",
      runId: run.id,
      files: { alleles, haplotypes },
      policyJson: input.policyJson,
      referenceFasta: input.referenceFasta ?? null,
      trfMaskFasta: input.trfMaskFasta ?? null,
    },
    opts
  );
  return toProjectResult(reply);
}

/** Drops cached text for one run (or all, with `null`). Never spawns a worker. */
export function invalidateQueryCache(runId?: string | null): Promise<void> {
  return client ? client.invalidate(runId) : Promise.resolve();
}

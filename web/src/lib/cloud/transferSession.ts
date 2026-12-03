/**
 * Transfer session: runs a list of uploads with bounded concurrency, tracks per-item status for a
 * progress list, and re-runs only the failed items on retry. Provider-agnostic and UI-free; the
 * export dialog subscribes to it, and export destinations (presigned PUT, S3 prefix) supply `run`.
 */
import { isAbortError } from "../abort";
import type { FetchDiagnosis } from "./fetchDiagnosis";
import { redactUrlsInText } from "./presignedUrl";

export type TransferStatus = "pending" | "active" | "done" | "failed";

export interface TransferItem {
  id: string;
  /** Name shown in the progress list. */
  label: string;
  /** Expected size, when known. */
  bytes: number | null;
}

export interface TransferItemState extends TransferItem {
  status: TransferStatus;
  attempts: number;
  /** Bytes actually sent, once done. */
  bytesSent?: number;
  /** Live phase text while active ("Building ZIP 3/9", "Uploading"). */
  detail?: string;
  /** Redacted failure text. */
  error?: string;
  diagnosis?: FetchDiagnosis;
}

export type TransferOutcome =
  | { ok: true; bytes: number }
  | { ok: false; error: string; diagnosis?: FetchDiagnosis };

export interface TransferRunContext {
  signal: AbortSignal;
  /** Updates the item's live phase text. */
  report(detail: string): void;
}

export type TransferRunner<T extends TransferItem = TransferItem> = (
  item: T,
  ctx: TransferRunContext
) => Promise<TransferOutcome>;

export interface TransferSession {
  items(): readonly TransferItemState[];
  /** Called after every state change; returns an unsubscribe function. */
  subscribe(listener: () => void): () => void;
  running(): boolean;
  /** Runs every pending item. */
  start(): Promise<void>;
  /** Runs every failed item again; done items are left alone. */
  retryFailed(): Promise<void>;
  /** Aborts the current pass; unfinished items fail as "Cancelled". */
  cancel(): void;
}

export interface TransferSummary {
  done: number;
  failed: number;
  pending: number;
  active: number;
  total: number;
  bytesDone: number;
}

export function summariseTransfers(items: readonly TransferItemState[]): TransferSummary {
  const s: TransferSummary = { done: 0, failed: 0, pending: 0, active: 0, total: items.length, bytesDone: 0 };
  for (const i of items) {
    s[i.status]++;
    if (i.status === "done") s.bytesDone += i.bytesSent ?? 0;
  }
  return s;
}

export const DEFAULT_TRANSFER_CONCURRENCY = 3;

export function createTransferSession<T extends TransferItem>(
  items: readonly T[],
  run: TransferRunner<T>,
  opts: { concurrency?: number } = {}
): TransferSession {
  let states: TransferItemState[] = items.map((i) => ({
    id: i.id,
    label: i.label,
    bytes: i.bytes,
    status: "pending",
    attempts: 0,
  }));
  const listeners = new Set<() => void>();
  let controller: AbortController | null = null;

  const update = (index: number, patch: Partial<TransferItemState>, drop: Array<keyof TransferItemState> = []) => {
    const next: TransferItemState = { ...states[index]!, ...patch };
    for (const k of drop) delete next[k];
    states = states.map((s, i) => (i === index ? next : s));
    for (const l of listeners) l();
  };

  async function runPass(indices: number[]): Promise<void> {
    if (controller) return;
    const ctl = new AbortController();
    controller = ctl;
    for (const i of indices) update(i, { status: "pending" }, ["error", "diagnosis", "detail"]);
    let next = 0;
    const worker = async () => {
      while (next < indices.length) {
        const index = indices[next++]!;
        if (ctl.signal.aborted) {
          update(index, { status: "failed", error: "Cancelled" });
          continue;
        }
        update(index, { status: "active", attempts: states[index]!.attempts + 1 });
        let outcome: TransferOutcome;
        try {
          outcome = await run(items[index]!, { signal: ctl.signal, report: (detail) => update(index, { detail }) });
        } catch (err) {
          const error = ctl.signal.aborted || isAbortError(err)
            ? "Cancelled"
            : redactUrlsInText(err instanceof Error ? err.message : String(err));
          outcome = { ok: false, error };
        }
        if (outcome.ok) update(index, { status: "done", bytesSent: outcome.bytes }, ["detail"]);
        else {
          const patch: Partial<TransferItemState> = { status: "failed", error: redactUrlsInText(outcome.error) };
          if (outcome.diagnosis) patch.diagnosis = outcome.diagnosis;
          update(index, patch, ["detail"]);
        }
      }
    };
    const width = Math.max(1, Math.min(opts.concurrency ?? DEFAULT_TRANSFER_CONCURRENCY, indices.length));
    try {
      await Promise.all(Array.from({ length: width }, worker));
    } finally {
      controller = null;
      // New snapshot so subscribers that compare `items()` by reference see `running()` flip.
      states = [...states];
      for (const l of listeners) l();
    }
  }

  const indicesWhere = (status: TransferStatus) =>
    states.flatMap((s, i) => (s.status === status ? [i] : []));

  return {
    items: () => states,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    running: () => controller !== null,
    start: () => runPass(indicesWhere("pending")),
    retryFailed: () => runPass(indicesWhere("failed")),
    cancel: () => controller?.abort(),
  };
}

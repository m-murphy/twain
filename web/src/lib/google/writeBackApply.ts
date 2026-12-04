/**
 * Applies a write-back plan: structural `batchUpdate` first, then one RAW `values:batchUpdate`.
 * Because Sheets rejects a values batch atomically if any range is protected, a rejection falls
 * back to per-range writes so individual failures can be reported.
 */
import { GoogleApiError } from "./errors";
import {
  batchUpdateSpreadsheet,
  batchUpdateValues,
  type GoogleRestDeps,
  type SpreadsheetRequest,
} from "./rest/sheets";
import { TWAIN_QC_TAB, type CellUpdate, type ReadyWriteBackPlan } from "./writeBack";

export interface WriteBackFailure {
  range: string;
  sample?: string;
  message: string;
}

export interface WriteBackResult {
  updatedRanges: number;
  failed: WriteBackFailure[];
}

function structuralRequests(plan: ReadyWriteBackPlan): SpreadsheetRequest[] {
  const requests: SpreadsheetRequest[] = [];
  if (plan.addQcTab) {
    requests.push({ addSheet: { properties: { title: TWAIN_QC_TAB, gridProperties: plan.addQcTab } } });
  }
  for (const r of plan.gridResizes) {
    requests.push({ appendDimension: { sheetId: r.sheetId, dimension: r.dimension, length: r.length } });
  }
  return requests;
}

/** Failures that say nothing about a single range: retrying range by range won't help. */
function isWholeRequestFailure(err: unknown): boolean {
  if (!(err instanceof GoogleApiError)) return true;
  return err.kind === "unauthorized" || err.kind === "network" || err.kind === "rate_limited";
}

function rangeFailureMessage(err: unknown): string {
  if (err instanceof GoogleApiError && (err.status === 400 || err.status === 403)) {
    return `Google refused this range (HTTP ${err.status}). It may be protected, or you may only have view access.`;
  }
  return err instanceof Error ? err.message : "Couldn't write this range.";
}

function failure(update: CellUpdate, message: string): WriteBackFailure {
  const out: WriteBackFailure = { range: update.a1Range, message };
  if (update.sample !== undefined) out.sample = update.sample;
  return out;
}

const toValueUpdate = (u: CellUpdate) => ({ range: u.a1Range, values: u.values });

export async function applySheetWriteBack(
  deps: GoogleRestDeps,
  spreadsheetId: string,
  plan: ReadyWriteBackPlan,
  opts: { signal?: AbortSignal } = {}
): Promise<WriteBackResult> {
  const requests = structuralRequests(plan);
  if (requests.length > 0) await batchUpdateSpreadsheet(deps, spreadsheetId, requests, opts);
  if (plan.cellUpdates.length === 0) return { updatedRanges: 0, failed: [] };

  try {
    const res = await batchUpdateValues(deps, spreadsheetId, plan.cellUpdates.map(toValueUpdate), opts);
    const failed = plan.cellUpdates.flatMap((u, i) =>
      res.updatedRanges[i] === null ? [failure(u, "Google didn't confirm writing this range.")] : []
    );
    return { updatedRanges: plan.cellUpdates.length - failed.length, failed };
  } catch (err) {
    if (isWholeRequestFailure(err)) throw err;
  }

  const result: WriteBackResult = { updatedRanges: 0, failed: [] };
  for (const update of plan.cellUpdates) {
    try {
      await batchUpdateValues(deps, spreadsheetId, [toValueUpdate(update)], opts);
      result.updatedRanges++;
    } catch (err) {
      if (isWholeRequestFailure(err)) throw err;
      result.failed.push(failure(update, rangeFailureMessage(err)));
    }
  }
  return result;
}

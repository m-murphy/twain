/**
 * "Write QC status to Google Sheet…": re-reads the run's source tabs, previews the write-back
 * plan (rows, new columns, unmatched samples), and applies it only after the user confirms.
 */
import { useCallback, useEffect, useState } from "react";
import { Loader2 } from "lucide-react";
import type { RunActionProps } from "../../lib/export/runActionRegistry";
import { describeGoogleError } from "../../lib/google/errors";
import type { GoogleRestDeps } from "../../lib/google/rest/sheets";
import { prepareRunWriteBack, type SpreadsheetWriteBack } from "../../lib/google/runWriteBack";
import { googleSession } from "../../lib/google/session";
import { describeGridResize, TWAIN_QC_TAB } from "../../lib/google/writeBack";
import { applySheetWriteBack, type WriteBackResult } from "../../lib/google/writeBackApply";
import { GoogleConnect } from "./GoogleConnect";

function sheetsDeps(): GoogleRestDeps {
  return {
    fetch: (input, init) => fetch(input, init),
    getToken: () => googleSession.getAccessToken({ minValiditySeconds: 60 }),
  };
}

type Phase =
  | { kind: "loading" }
  | { kind: "error"; message: string }
  | { kind: "preview"; prepared: SpreadsheetWriteBack[] }
  | { kind: "writing"; prepared: SpreadsheetWriteBack[] }
  | { kind: "done"; results: { title: string; result: WriteBackResult | { error: string } }[] };

function ListLine({ label, items }: { label: string; items: string[] }) {
  if (items.length === 0) return null;
  const shown = items.slice(0, 12).join(", ");
  return (
    <div style={{ color: "var(--fg-2)", overflowWrap: "anywhere" }}>
      <strong>{label} ({items.length}):</strong> {shown}
      {items.length > 12 ? `, … ${items.length - 12} more` : ""}
    </div>
  );
}

function PlanPreview({ prepared }: { prepared: SpreadsheetWriteBack }) {
  const { plan } = prepared;
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
      <strong style={{ overflowWrap: "anywhere" }}>{prepared.spreadsheetTitle}</strong>
      {plan.kind === "refused" ? (
        <div className="alert-banner err">{plan.reason}</div>
      ) : (
        <>
          <div>
            {plan.rowsToUpdate} rows to update
            {plan.columnsToAdd.length > 0 && `, ${plan.columnsToAdd.length} columns to add`}
            {plan.addQcTab && `, new "${TWAIN_QC_TAB}" tab`}
          </div>
          <ListLine label="Columns to add" items={plan.columnsToAdd.map((c) => `${c.header} (${c.tab} ${c.column})`)} />
          {plan.gridResizes.map((r) => (
            <div key={`${r.sheetId}:${r.dimension}`} style={{ color: "var(--fg-2)" }}>
              Resizes the sheet: {describeGridResize(r)}.
            </div>
          ))}
          <ListLine label="Run samples not in the sheet" items={plan.unmatchedRunSamples} />
          <ListLine
            label="Sheet rows matching no run sample"
            items={plan.unmatchedSheetRows.map((r) => `${r.sampleId} (${r.tab} row ${r.row})`)}
          />
        </>
      )}
    </div>
  );
}

export function SheetsWriteBackDialog({ run, qc, profile, notify, onClose }: RunActionProps) {
  return (
    <div className="modal-backdrop" role="presentation" onClick={onClose}>
      <div
        className="modal-card"
        role="dialog"
        aria-modal="true"
        aria-labelledby="sheets-writeback-title"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="card-head">
          <span id="sheets-writeback-title" className="card-title">
            Write QC status to Google Sheet
          </span>
        </div>
        <GoogleConnect
          title="Connect Google"
          description="twain writes QC status into twain_* columns of the sheet this run's sample sheet came from. Nothing else in the sheet changes."
        >
          {() => <WriteBackFlow run={run} qc={qc} profile={profile} notify={notify} onClose={onClose} />}
        </GoogleConnect>
      </div>
    </div>
  );
}

function WriteBackFlow({ run, qc, profile, notify, onClose }: RunActionProps) {
  const [phase, setPhase] = useState<Phase>({ kind: "loading" });

  const load = useCallback(async () => {
    setPhase({ kind: "loading" });
    try {
      const prepared = await prepareRunWriteBack(sheetsDeps(), { run, samples: qc.samples, now: Date.now() });
      setPhase({ kind: "preview", prepared });
    } catch (err) {
      setPhase({ kind: "error", message: describeGoogleError(err) });
    }
  }, [run, qc.samples]);

  useEffect(() => {
    void load();
  }, [load]);

  const write = async (prepared: SpreadsheetWriteBack[]) => {
    setPhase({ kind: "writing", prepared });
    const results: Extract<Phase, { kind: "done" }>["results"] = [];
    for (const p of prepared) {
      if (p.plan.kind !== "ready") continue;
      try {
        results.push({ title: p.spreadsheetTitle, result: await applySheetWriteBack(sheetsDeps(), p.spreadsheetId, p.plan) });
      } catch (err) {
        results.push({ title: p.spreadsheetTitle, result: { error: describeGoogleError(err) } });
      }
    }
    const failedRanges = results.reduce((n, r) => n + ("error" in r.result ? 1 : r.result.failed.length), 0);
    notify(
      failedRanges === 0
        ? `Wrote QC status (${profile.name}) to Google Sheets.`
        : `QC status write-back finished with ${failedRanges} failure${failedRanges === 1 ? "" : "s"}; see the dialog.`
    );
    setPhase({ kind: "done", results });
  };

  const actions = (primary?: { label: string; onClick(): void; disabled?: boolean }) => (
    <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
      <button type="button" className="btn sm ghost" onClick={onClose}>
        {phase.kind === "done" ? "Close" : "Cancel"}
      </button>
      {primary && (
        <button type="button" className="btn sm primary" onClick={primary.onClick} disabled={primary.disabled}>
          {primary.label}
        </button>
      )}
    </div>
  );

  const body = (() => {
    switch (phase.kind) {
      case "loading":
        return (
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <Loader2 size={13} className="spin" /> Reading the sheet…
          </div>
        );
      case "error":
        return (
          <>
            <div className="alert-banner err">{phase.message}</div>
            {actions({ label: "Try again", onClick: () => void load() })}
          </>
        );
      case "preview":
      case "writing": {
        const ready = phase.prepared.filter((p) => p.plan.kind === "ready" && p.plan.cellUpdates.length > 0);
        return (
          <>
            <div style={{ color: "var(--fg-2)" }}>
              Statuses use the <strong>{profile.name}</strong> QC profile. Only <code>twain_*</code> columns and the{" "}
              <code>{TWAIN_QC_TAB}</code> tab are written.
            </div>
            {phase.prepared.map((p) => (
              <PlanPreview key={p.spreadsheetId} prepared={p} />
            ))}
            {actions({
              label: phase.kind === "writing" ? "Writing…" : "Write to sheet",
              onClick: () => void write(phase.prepared),
              disabled: phase.kind === "writing" || ready.length === 0,
            })}
          </>
        );
      }
      case "done":
        return (
          <>
            {phase.results.map(({ title, result }) => (
              <div key={title} style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                <strong style={{ overflowWrap: "anywhere" }}>{title}</strong>
                {"error" in result ? (
                  <div className="alert-banner err">Nothing was written: {result.error}</div>
                ) : result.failed.length === 0 ? (
                  <div>Updated {result.updatedRanges} ranges.</div>
                ) : (
                  <>
                    <div className="alert-banner warn">
                      Updated {result.updatedRanges} ranges; {result.failed.length} failed.
                    </div>
                    <ul style={{ margin: 0, paddingLeft: 18, color: "var(--fg-2)" }}>
                      {result.failed.map((f) => (
                        <li key={f.range}>
                          <code>{f.range}</code>
                          {f.sample ? ` (${f.sample})` : ""}: {f.message}
                        </li>
                      ))}
                    </ul>
                  </>
                )}
              </div>
            ))}
            {actions()}
          </>
        );
      default: {
        const _exhaustive: never = phase;
        return _exhaustive;
      }
    }
  })();

  return <div style={{ display: "flex", flexDirection: "column", gap: 10, fontSize: 12.5 }}>{body}</div>;
}

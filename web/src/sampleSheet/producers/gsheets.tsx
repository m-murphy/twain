import { useState } from "react";
import { FileSpreadsheet, Loader2, X } from "lucide-react";
import { isGoogleConfigured } from "../../lib/google/config";
import { describeGoogleError } from "../../lib/google/errors";
import { pick } from "../../lib/google/picker";
import { getSpreadsheet, type GoogleRestDeps, type SpreadsheetMeta } from "../../lib/google/rest/sheets";
import { googleSession } from "../../lib/google/session";
import { importSheetTabs, refreshSheetLayer } from "../gsheetsLayers";
import type { SampleSheetAddActionProps, SampleSheetProducer } from "../types";

/** Signs in first when there's no connected account. Call only from a click handler. */
async function tokenFromClick(): Promise<string> {
  if (!googleSession.profile()) await googleSession.connect();
  return googleSession.getAccessToken({ minValiditySeconds: 60 });
}

function sheetsDeps(): GoogleRestDeps {
  return {
    fetch: (input, init) => fetch(input, init),
    getToken: () => googleSession.getAccessToken({ minValiditySeconds: 60 }),
  };
}

function GoogleSheetsAction({ addLayers, onError }: SampleSheetAddActionProps) {
  const [busy, setBusy] = useState(false);
  const [spreadsheet, setSpreadsheet] = useState<SpreadsheetMeta | null>(null);
  const [selected, setSelected] = useState<ReadonlySet<number>>(new Set());

  const run = async (work: () => Promise<void>) => {
    setBusy(true);
    try {
      await work();
    } catch (err) {
      onError(describeGoogleError(err));
    } finally {
      setBusy(false);
    }
  };

  const handlePick = () =>
    run(async () => {
      if (!navigator.onLine) {
        onError("Google is offline — unavailable. Local files still work.");
        return;
      }
      const token = await tokenFromClick();
      const picked = await pick("spreadsheet", { token });
      const file = picked?.[0];
      if (!file) return;
      const meta = await getSpreadsheet(sheetsDeps(), file.id);
      setSpreadsheet(meta);
      setSelected(new Set(meta.sheets.length === 1 ? [meta.sheets[0]!.sheetId] : []));
    });

  const handleImport = (meta: SpreadsheetMeta) =>
    run(async () => {
      const layers = await importSheetTabs(sheetsDeps(), { spreadsheet: meta, sheetIds: [...selected] });
      for (const l of layers) if (l.rows.length === 0) onError(`No sample rows found in ${l.label}.`);
      const withRows = layers.filter((l) => l.rows.length > 0);
      if (withRows.length > 0) addLayers(withRows);
      setSpreadsheet(null);
    });

  const toggle = (sheetId: number) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (!next.delete(sheetId)) next.add(sheetId);
      return next;
    });

  return (
    <>
      <button type="button" className="btn sm" onClick={() => void handlePick()} disabled={busy}>
        {busy ? <Loader2 size={13} className="spin" /> : <FileSpreadsheet size={13} />} Import from Google Sheets
      </button>
      {spreadsheet && (
        <div className="sheet-layer-list" style={{ flexBasis: "100%" }}>
          <div className="sheet-layer-row">
            <FileSpreadsheet size={13} />
            <span className="sheet-layer-label" title={spreadsheet.title}>
              Choose tabs from <strong>{spreadsheet.title}</strong>
            </span>
            <button
              type="button"
              className="btn sm ghost"
              aria-label="Cancel Google Sheets import"
              onClick={() => setSpreadsheet(null)}
            >
              <X size={12} />
            </button>
          </div>
          {spreadsheet.sheets.map((tab) => (
            <label key={tab.sheetId} className="sheet-layer-row" style={{ cursor: "pointer" }}>
              <input type="checkbox" checked={selected.has(tab.sheetId)} onChange={() => toggle(tab.sheetId)} />
              <span className="sheet-layer-label">{tab.title}</span>
              <span className="sheet-layer-meta">
                {tab.rowCount} rows × {tab.columnCount} columns
              </span>
            </label>
          ))}
          <div>
            <button
              type="button"
              className="btn sm primary"
              disabled={busy || selected.size === 0}
              onClick={() => void handleImport(spreadsheet)}
            >
              Import {selected.size} tab{selected.size === 1 ? "" : "s"}
            </button>
          </div>
        </div>
      )}
    </>
  );
}

const producer: SampleSheetProducer = {
  kind: "gsheets",
  label: "Google Sheets",
  order: 10,
  // Pure env config: offline and sign-in are handled when the user clicks.
  available: isGoogleConfigured,
  addAction: GoogleSheetsAction,
  async refresh(layer) {
    try {
      await tokenFromClick();
      return await refreshSheetLayer(sheetsDeps(), layer);
    } catch (err) {
      throw new Error(describeGoogleError(err));
    }
  },
};

export default producer;

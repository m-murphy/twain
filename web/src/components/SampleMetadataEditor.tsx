import { memo, useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { Download, Plus, Upload, Wand2, X } from "lucide-react";
import {
  CURATED_CONTROL_STRAINS,
  addAttributeColumn,
  autoDetectControlDraft,
  bulkApplyField,
  commitSampleMetaDraft,
  countDistinctAttributeValues,
  exportSampleMetaTsv,
  initSampleMetaDraft,
  isFieldChanged,
  isRowChanged,
  normalizeDraftRow,
  removeAttributeColumn,
  validateSampleMetaDraft,
  type SampleMetaDraft,
  type SampleMetaDraftRow,
  type SampleMetaField,
} from "../lib/sampleMetaEdit";
import { naturalCompare } from "../lib/qc";
import { shortSampleName, type SampleDisplayMap } from "../lib/sampleNames";
import type { RunQcSummary, RunRecord, SampleMeta, SampleQcRow, SampleRole } from "../types";
import { sampleStatusPill } from "./PlateQcCard";

const STRAIN_LIST_ID = "twain-control-strains";

type RoleFilter = "all" | "clinical" | "controls" | "changed";
type TextField = Exclude<SampleMetaField, "role">;

interface SampleMetadataEditorProps {
  run: RunRecord;
  qc: RunQcSummary;
  displayMap: SampleDisplayMap;
  brushedSamples: Set<string>;
  query: string;
  onQueryChange: (q: string) => void;
  /** Leaves the editor; asks first when there are unsaved changes. */
  onSwitchToCalls?: () => void;
  /** Reports whether the editor currently holds unsaved changes (for parent navigation guards). */
  onDirtyChange?: (dirty: boolean) => void;
  onSave?: (mergedMeta: Record<string, SampleMeta>, changedCount: number) => void | Promise<void>;
  onImportPlateMap?: (file: File) => void;
}

/** Rows the user changed since `prevBase` keep their edits; the rest take `nextBase`. */
function rebaseDraft(prevBase: SampleMetaDraft, nextBase: SampleMetaDraft, cur: SampleMetaDraft): SampleMetaDraft {
  const removedLocally = new Set(prevBase.attributeKeys.filter((k) => !cur.attributeKeys.includes(k)));
  const keys = nextBase.attributeKeys.filter((k) => !removedLocally.has(k));
  for (const k of cur.attributeKeys) if (!keys.includes(k)) keys.push(k);
  const compareKeys = [...new Set([...prevBase.attributeKeys, ...cur.attributeKeys])];
  const rows: Record<string, SampleMetaDraftRow> = {};
  for (const [sample, nextRow] of Object.entries(nextBase.rows)) {
    const prevRow = prevBase.rows[sample];
    const curRow = cur.rows[sample];
    rows[sample] = prevRow && curRow && isRowChanged(prevRow, curRow, compareKeys) ? curRow : nextRow;
  }
  return { rows, attributeKeys: keys };
}

function rowMatchesQuery(row: SampleMetaDraftRow, shortName: string, q: string): boolean {
  if (!q) return true;
  const hay = [row.sample, shortName, row.plate, row.well, row.strain, row.project, ...Object.values(row.attributes)];
  return hay.some((v) => v.toLowerCase().includes(q));
}

function fieldLabel(field: TextField): string {
  switch (field) {
    case "strain":
      return "Strain";
    case "plate":
      return "Plate";
    case "project":
      return "Project";
    case "well":
      return "Well";
    case "density":
      return "Density";
    default:
      return field.slice("attr:".length);
  }
}

function downloadTsv(filename: string, text: string) {
  const blob = new Blob([text], { type: "text/tab-separated-values;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

export function SampleMetadataEditor({
  run,
  qc,
  displayMap,
  brushedSamples,
  query,
  onQueryChange,
  onSwitchToCalls,
  onDirtyChange,
  onSave,
  onImportPlateMap,
}: SampleMetadataEditorProps) {
  const baseDraft = useMemo(() => initSampleMetaDraft(qc.samples, run.sampleMeta), [qc.samples, run.sampleMeta]);
  const [draft, setDraft] = useState<SampleMetaDraft>(baseDraft);
  const [syncedBase, setSyncedBase] = useState(baseDraft);
  const [syncedRunId, setSyncedRunId] = useState(run.id);

  // Re-sync during render (no stale frame): a new run resets; new saved metadata rebases local edits.
  if (syncedRunId !== run.id) {
    setSyncedRunId(run.id);
    setSyncedBase(baseDraft);
    setDraft(baseDraft);
  } else if (syncedBase !== baseDraft) {
    setSyncedBase(baseDraft);
    setDraft((cur) => rebaseDraft(syncedBase, baseDraft, cur));
  }

  const [checked, setChecked] = useState<Set<string>>(() => new Set());
  const [roleFilter, setRoleFilter] = useState<RoleFilter>("all");
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [addColOpen, setAddColOpen] = useState(false);
  const [addColName, setAddColName] = useState("");
  const [addColError, setAddColError] = useState<string | null>(null);
  const [bulkField, setBulkField] = useState<TextField>("strain");
  const [bulkValue, setBulkValue] = useState("");
  const [pendingFocusCol, setPendingFocusCol] = useState<string | null>(null);

  const tbodyRef = useRef<HTMLTableSectionElement>(null);
  const headerCheckRef = useRef<HTMLInputElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const addColRef = useRef<HTMLDivElement>(null);
  const anchorRef = useRef<string | null>(null);

  // Reset selection when switching runs.
  useEffect(() => {
    setChecked(new Set());
    anchorRef.current = null;
  }, [run.id]);

  // Transient feedback (auto-detect, save) clears itself.
  useEffect(() => {
    if (!notice) return;
    const t = setTimeout(() => setNotice(null), 4500);
    return () => clearTimeout(t);
  }, [notice]);

  // ── Derived state ───────────────────────────────────────────
  const compareKeys = useMemo(
    () => [...new Set([...baseDraft.attributeKeys, ...draft.attributeKeys])],
    [baseDraft.attributeKeys, draft.attributeKeys]
  );

  const dirtyRows = useMemo(() => {
    const curKeys = new Set(draft.attributeKeys);
    const out = new Set<string>();
    for (const row of Object.values(draft.rows)) {
      const baseRow = baseDraft.rows[row.sample];
      if (!baseRow) {
        out.add(row.sample);
        continue;
      }
      const effective: SampleMetaDraftRow = {
        ...row,
        attributes: Object.fromEntries(Object.entries(row.attributes).filter(([k]) => curKeys.has(k))),
      };
      if (isRowChanged(baseRow, effective, compareKeys)) out.add(row.sample);
    }
    return out;
  }, [draft, baseDraft, compareKeys]);

  const changedCount = dirtyRows.size;
  const dirty = changedCount > 0;
  const validation = useMemo(() => validateSampleMetaDraft(draft), [draft]);
  const canSave = dirty && validation.errorCount === 0 && !saving && !!onSave;

  const roleCounts = useMemo(() => {
    let sample = 0;
    let pos = 0;
    let neg = 0;
    for (const r of Object.values(draft.rows)) {
      if (r.role === "pos") pos++;
      else if (r.role === "neg") neg++;
      else sample++;
    }
    return { sample, pos, neg };
  }, [draft.rows]);

  const orderedSamples = useMemo<SampleQcRow[]>(
    () =>
      [...qc.samples].sort((a, b) =>
        naturalCompare(shortSampleName(displayMap, a.sample), shortSampleName(displayMap, b.sample))
      ),
    [qc.samples, displayMap]
  );

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return orderedSamples.filter((s) => {
      const row = draft.rows[s.sample];
      if (!row) return false;
      if (roleFilter === "clinical" && row.role !== "sample") return false;
      if (roleFilter === "controls" && row.role === "sample") return false;
      if (roleFilter === "changed" && !dirtyRows.has(s.sample)) return false;
      return rowMatchesQuery(row, shortSampleName(displayMap, s.sample), q);
    });
  }, [orderedSamples, draft.rows, roleFilter, dirtyRows, query, displayMap]);

  const filteredRef = useRef(filtered);
  filteredRef.current = filtered;

  const strata = useMemo(
    () => Object.fromEntries(draft.attributeKeys.map((k) => [k, countDistinctAttributeValues(draft, k)])),
    [draft]
  );

  // Keep the bulk field valid when its column goes away.
  useEffect(() => {
    if (bulkField.startsWith("attr:") && !draft.attributeKeys.includes(bulkField.slice(5))) setBulkField("strain");
  }, [bulkField, draft.attributeKeys]);

  // Drop checks for samples no longer present.
  useEffect(() => {
    setChecked((prev) => {
      let changed = false;
      const next = new Set<string>();
      for (const s of prev) {
        if (draft.rows[s]) next.add(s);
        else changed = true;
      }
      return changed ? next : prev;
    });
  }, [draft.rows]);

  const filteredCheckedCount = useMemo(() => filtered.filter((s) => checked.has(s.sample)).length, [filtered, checked]);
  const allFilteredChecked = filtered.length > 0 && filteredCheckedCount === filtered.length;

  useEffect(() => {
    if (headerCheckRef.current) {
      headerCheckRef.current.indeterminate = filteredCheckedCount > 0 && !allFilteredChecked;
    }
  }, [filteredCheckedCount, allFilteredChecked]);

  // ── Editing callbacks (stable, so memoised rows skip re-rendering) ──
  const setField = useCallback((sample: string, field: SampleMetaField, value: string) => {
    setDraft((d) => {
      const row = d.rows[sample];
      if (!row) return d;
      if (field === "role" || field.startsWith("attr:")) return bulkApplyField(d, [sample], field, value);
      return { ...d, rows: { ...d.rows, [sample]: { ...row, [field]: value } } };
    });
  }, []);

  const normalizeRow = useCallback((sample: string) => {
    setDraft((d) => {
      const row = d.rows[sample];
      if (!row) return d;
      const next = normalizeDraftRow(row);
      if (next.well === row.well && next.density === row.density) return d;
      return { ...d, rows: { ...d.rows, [sample]: { ...row, well: next.well, density: next.density } } };
    });
  }, []);

  const toggleCheck = useCallback((sample: string, shift: boolean) => {
    const anchor = anchorRef.current;
    anchorRef.current = sample;
    setChecked((prev) => {
      const next = new Set(prev);
      const turnOn = !prev.has(sample);
      const list = filteredRef.current;
      const a = anchor ? list.findIndex((s) => s.sample === anchor) : -1;
      const b = list.findIndex((s) => s.sample === sample);
      if (shift && a >= 0 && b >= 0) {
        const [lo, hi] = a < b ? [a, b] : [b, a];
        for (let i = lo; i <= hi; i++) {
          const s = list[i]!.sample;
          if (turnOn) next.add(s);
          else next.delete(s);
        }
      } else if (turnOn) {
        next.add(sample);
      } else {
        next.delete(sample);
      }
      return next;
    });
  }, []);

  const toggleAllFiltered = () => {
    setChecked((prev) => {
      const next = new Set(prev);
      if (allFilteredChecked) for (const s of filtered) next.delete(s.sample);
      else for (const s of filtered) next.add(s.sample);
      return next;
    });
  };

  // Enter / Shift+Enter moves to the same column in the next / previous editable row.
  const onTableKeyDown = useCallback((e: ReactKeyboardEvent<HTMLTableSectionElement>) => {
    if (e.key !== "Enter" || e.altKey || e.metaKey || e.ctrlKey) return;
    const target = e.target as HTMLElement;
    if (target.tagName !== "INPUT" || (target as HTMLInputElement).type !== "text") return;
    const col = target.dataset.col;
    const idx = Number(target.dataset.rowIdx);
    if (!col || !Number.isFinite(idx) || !tbodyRef.current) return;
    e.preventDefault();
    const step = e.shiftKey ? -1 : 1;
    const inputs = tbodyRef.current.querySelectorAll<HTMLInputElement>(`input[data-col="${CSS.escape(col)}"]`);
    const byIdx = new Map<number, HTMLInputElement>();
    for (const el of inputs) byIdx.set(Number(el.dataset.rowIdx), el);
    for (let i = idx + step; i >= 0 && i < filteredRef.current.length; i += step) {
      const el = byIdx.get(i);
      if (el && !el.disabled) {
        el.focus();
        el.select();
        return;
      }
    }
  }, []);

  // Focus the first cell of a newly added column.
  useEffect(() => {
    if (!pendingFocusCol || !tbodyRef.current) return;
    const el = tbodyRef.current.querySelector<HTMLInputElement>(`input[data-col="${CSS.escape(pendingFocusCol)}"]`);
    if (el) {
      el.focus();
      el.scrollIntoView({ block: "nearest", inline: "nearest" });
    }
    setPendingFocusCol(null);
  }, [pendingFocusCol]);

  // Close the add-column popover on an outside click.
  useEffect(() => {
    if (!addColOpen) return;
    const onDown = (e: MouseEvent) => {
      if (addColRef.current && !addColRef.current.contains(e.target as Node)) setAddColOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [addColOpen]);

  // ── Actions ─────────────────────────────────────────────────
  const save = useCallback(async () => {
    if (!canSave || !onSave) return;
    const { mergedMeta, changedSamples } = commitSampleMetaDraft(run.sampleMeta, baseDraft, draft);
    if (changedSamples.length === 0) return;
    setSaving(true);
    setSaveError(null);
    try {
      await onSave(mergedMeta, changedSamples.length);
      onDirtyChange?.(false);
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }, [canSave, onSave, onDirtyChange, run.sampleMeta, baseDraft, draft]);

  const saveRef = useRef(save);
  saveRef.current = save;

  // Cmd/Ctrl+S saves.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "s") {
        e.preventDefault();
        void saveRef.current();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // Report dirty state to parent (for cross-tab navigation guards) and warn before closing browser tab.
  useEffect(() => {
    onDirtyChange?.(dirty);
    return () => onDirtyChange?.(false);
  }, [dirty, onDirtyChange]);

  useEffect(() => {
    if (!dirty) return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [dirty]);

  const discard = () => {
    if (changedCount > 1 && !window.confirm(`Discard ${changedCount} unsaved metadata changes?`)) return;
    setDraft(baseDraft);
    setSaveError(null);
  };

  const switchToCalls = () => {
    if (!onSwitchToCalls) return;
    if (
      !onDirtyChange &&
      dirty &&
      !window.confirm(`Discard ${changedCount} unsaved metadata change${changedCount === 1 ? "" : "s"} and switch to Calls?`)
    ) {
      return;
    }
    onSwitchToCalls();
  };

  const runAutoDetect = () => {
    const res = autoDetectControlDraft(draft, run.options.negativePatterns);
    if (res.detectedCount > 0) {
      setDraft(res.draft);
      setNotice(`Detected ${res.detectedCount} control${res.detectedCount === 1 ? "" : "s"} — review & save`);
    } else {
      setNotice("No new controls detected");
    }
  };

  const submitAddColumn = () => {
    const res = addAttributeColumn(draft, addColName);
    if ("error" in res) {
      setAddColError(res.error);
      return;
    }
    setDraft(res.draft);
    setAddColName("");
    setAddColError(null);
    setAddColOpen(false);
    setPendingFocusCol(`attr:${res.key}`);
  };

  const removeColumn = (key: string) => {
    const filled = strata[key]?.coverage ?? 0;
    if (filled > 0 && !window.confirm(`Remove column "${key}" and its ${filled} value${filled === 1 ? "" : "s"}?`)) return;
    setDraft((d) => removeAttributeColumn(d, key));
  };

  const exportTsv = () => downloadTsv(`${run.name}_sample_metadata.tsv`, exportSampleMetaTsv(qc.samples, draft));

  const checkedList = () => [...checked].filter((s) => draft.rows[s]);
  const bulkRole = (role: SampleRole) => setDraft((d) => bulkApplyField(d, checkedList(), "role", role));
  const bulkApply = (value: string) => setDraft((d) => bulkApplyField(d, checkedList(), bulkField, value));

  const brushedInRun = useMemo(
    () => [...brushedSamples].filter((s) => Object.hasOwn(draft.rows, s)),
    [brushedSamples, draft.rows]
  );

  const totalRows = qc.samples.length;
  const roleSummary = `${roleCounts.sample} clinical · ${roleCounts.pos} pos · ${roleCounts.neg} neg`;
  const statusCls = `meta-ed-status${dirty ? " dirty" : ""}${validation.errorCount > 0 ? " has-errors" : ""}`;
  const colCount = 8 + draft.attributeKeys.length;

  return (
    <div className="table-workspace">
      <datalist id={STRAIN_LIST_ID}>
        {CURATED_CONTROL_STRAINS.map((s) => (
          <option key={s} value={s} />
        ))}
      </datalist>

      <div className="table-toolbar">
        <div className="toolbar-group">
          {onSwitchToCalls && (
            <div className="seg" role="group" aria-label="Samples workspace view">
              <button type="button" aria-pressed={false} onClick={switchToCalls}>
                Calls
              </button>
              <button type="button" className="active" aria-pressed={true}>
                Metadata &amp; Roles
              </button>
            </div>
          )}

          <span style={{ position: "relative", display: "inline-flex", alignItems: "center" }}>
            <input
              type="text"
              aria-label="Filter samples, plate, well, strain"
              placeholder="Filter samples, plate, well, strain…"
              value={query}
              onChange={(e) => onQueryChange(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape" && query) {
                  e.preventDefault();
                  onQueryChange("");
                }
              }}
              style={{ width: 230, maxWidth: 260, paddingRight: 24 }}
            />
            {query && (
              <button
                type="button"
                className="btn ghost sm"
                aria-label="Clear filter"
                title="Clear filter"
                onClick={() => onQueryChange("")}
                style={{ position: "absolute", right: 2, padding: "0 5px", height: 22, minHeight: 0 }}
              >
                <X size={12} aria-hidden="true" />
              </button>
            )}
          </span>

          <div className="seg" role="group" aria-label="Role filter">
            {(
              [
                ["all", `All (${totalRows})`],
                ["clinical", "Clinical"],
                ["controls", "Controls"],
                ["changed", `Changed (${changedCount})`],
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                className={roleFilter === key ? "active" : ""}
                aria-pressed={roleFilter === key}
                onClick={() => setRoleFilter(key)}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        <div className="toolbar-group">
          {notice && (
            <span className="meta-ed-status-meta" role="status" aria-live="polite">
              {notice}
            </span>
          )}
          <button
            type="button"
            className="btn sm"
            onClick={runAutoDetect}
            title="Mark samples whose names look like controls (NTC, blank, 3D7…) as controls"
          >
            <Wand2 size={13} aria-hidden="true" /> Auto-detect controls
          </button>

          <div ref={addColRef} style={{ position: "relative" }}>
            <button
              type="button"
              className="meta-ed-add-col-btn"
              aria-expanded={addColOpen}
              aria-haspopup="dialog"
              onClick={() => {
                setAddColOpen((o) => !o);
                setAddColError(null);
              }}
              title="Add a custom metadata column (site, district, arm, day…)"
            >
              <Plus size={12} aria-hidden="true" /> Column
            </button>
            {addColOpen && (
              <form
                className="meta-ed-add-col-popover"
                role="dialog"
                aria-label="Add column"
                onSubmit={(e) => {
                  e.preventDefault();
                  submitAddColumn();
                }}
              >
                <span className="meta-ed-bulk-label">New column (e.g. site, district, arm, day)</span>
                <div className="meta-ed-add-col">
                  <input
                    type="text"
                    className="meta-ed-add-col-input"
                    aria-label="Column name"
                    placeholder="Column name"
                    autoFocus
                    value={addColName}
                    onChange={(e) => {
                      setAddColName(e.target.value);
                      setAddColError(null);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === "Escape") {
                        e.preventDefault();
                        setAddColOpen(false);
                      }
                    }}
                  />
                  <button type="submit" className="btn primary sm" disabled={!addColName.trim()}>
                    Add
                  </button>
                </div>
                {addColError && (
                  <span className="meta-ed-err-hint" role="alert" style={{ maxWidth: "none" }}>
                    {addColError}
                  </span>
                )}
              </form>
            )}
          </div>

          {onImportPlateMap && (
            <>
              <input
                ref={fileInputRef}
                type="file"
                accept=".tsv,.csv,.txt"
                hidden
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  if (file) onImportPlateMap(file);
                  e.target.value = "";
                }}
              />
              <button
                type="button"
                className="btn sm"
                onClick={() => fileInputRef.current?.click()}
                title="Import a plate map / sample sheet (TSV or CSV)"
              >
                <Upload size={13} aria-hidden="true" /> Import TSV
              </button>
            </>
          )}
          <button type="button" className="btn sm" onClick={exportTsv} title="Download the current (unsaved) metadata as TSV">
            <Download size={13} aria-hidden="true" /> Export TSV
          </button>
        </div>
      </div>

      {checked.size > 0 && (
        <div className="meta-ed-bulk" role="region" aria-label="Bulk edit selected samples">
          <span className="meta-ed-bulk-count">{checked.size} selected</span>
          <span className="meta-ed-bulk-sep" aria-hidden="true" />
          <div className="meta-ed-bulk-group">
            <span className="meta-ed-bulk-label">Role</span>
            <button type="button" className="btn sm" onClick={() => bulkRole("sample")}>
              Clinical
            </button>
            <button type="button" className="btn sm" onClick={() => bulkRole("pos")}>
              Pos ctrl
            </button>
            <button type="button" className="btn sm" onClick={() => bulkRole("neg")}>
              Neg ctrl
            </button>
          </div>
          <span className="meta-ed-bulk-sep" aria-hidden="true" />
          <form
            className="meta-ed-bulk-group"
            onSubmit={(e) => {
              e.preventDefault();
              bulkApply(bulkValue);
            }}
          >
            <span className="meta-ed-bulk-label">Set</span>
            <select
              aria-label="Field to set"
              value={bulkField}
              onChange={(e) => setBulkField(e.target.value as TextField)}
            >
              <option value="strain">Strain</option>
              <option value="plate">Plate</option>
              <option value="project">Project</option>
              {draft.attributeKeys.map((k) => (
                <option key={k} value={`attr:${k}`}>
                  {k}
                </option>
              ))}
            </select>
            <input
              type="text"
              aria-label={`${fieldLabel(bulkField)} value`}
              placeholder={`${fieldLabel(bulkField)} value`}
              list={bulkField === "strain" ? STRAIN_LIST_ID : undefined}
              value={bulkValue}
              onChange={(e) => setBulkValue(e.target.value)}
              style={{ width: 140 }}
            />
            <button type="submit" className="btn sm primary">
              Apply
            </button>
            <button
              type="button"
              className="btn sm"
              onClick={() => bulkApply("")}
              title={`Blank ${fieldLabel(bulkField)} on the selected rows`}
            >
              Clear
            </button>
          </form>
          <span className="meta-ed-bulk-sep" aria-hidden="true" />
          <button type="button" className="btn ghost sm" onClick={() => setChecked(new Set())}>
            Clear selection
          </button>
        </div>
      )}

      <div className={statusCls} role="status" aria-live="polite">
        <div className="meta-ed-status-left">
          <span className="meta-ed-status-dot" aria-hidden="true" />
          <span className="meta-ed-status-meta">{roleSummary}</span>
          {validation.errorCount > 0 ? (
            <span>
              {validation.errorCount} validation error{validation.errorCount === 1 ? "" : "s"} — fix highlighted cells
              before saving
            </span>
          ) : dirty ? (
            <span>
              {changedCount} unsaved row change{changedCount === 1 ? "" : "s"}
            </span>
          ) : (
            <span className="meta-ed-status-meta">All changes saved</span>
          )}
          {saveError && (
            <span style={{ color: "var(--err)" }} role="alert">
              Save failed: {saveError}
            </span>
          )}
          {brushedInRun.length > 0 && (
            <button
              type="button"
              className="btn ghost sm"
              onClick={() => setChecked(new Set(brushedInRun))}
              title="Select the samples brushed in the plots"
            >
              Select brushed ({brushedInRun.length})
            </button>
          )}
        </div>
        <div className="meta-ed-status-right">
          <button type="button" className="btn sm" onClick={discard} disabled={!dirty || saving}>
            Discard
          </button>
          <button
            type="button"
            className="btn primary sm"
            onClick={() => void save()}
            disabled={!canSave}
            title={
              !onSave
                ? "Saving is not available here"
                : validation.errorCount > 0
                  ? "Fix the highlighted cells first"
                  : "Save (⌘/Ctrl+S)"
            }
          >
            {saving
              ? "Saving…"
              : validation.errorCount > 0
                ? `Fix ${validation.errorCount} error${validation.errorCount === 1 ? "" : "s"}`
                : dirty
                  ? `Save ${changedCount} change${changedCount === 1 ? "" : "s"}`
                  : "Save changes"}
          </button>
        </div>
      </div>

      <div className="table-wrap fill">
        <table className="data-table compact meta-ed-table">
          <thead>
            <tr>
              <th className="meta-ed-col-check">
                <input
                  ref={headerCheckRef}
                  type="checkbox"
                  className="meta-ed-check"
                  aria-label={allFilteredChecked ? "Deselect all shown samples" : "Select all shown samples"}
                  checked={allFilteredChecked}
                  onChange={toggleAllFiltered}
                  disabled={filtered.length === 0}
                />
              </th>
              <th
                className="meta-ed-col-sample"
                title={displayMap.strippedSummary ? `Shared prefix hidden: ${displayMap.strippedSummary}` : undefined}
              >
                Sample
              </th>
              <th className="meta-ed-col-role">Role</th>
              <th className="meta-ed-col-strain" title="Strain applies to positive controls">
                Strain
              </th>
              <th className="meta-ed-col-plate">Plate</th>
              <th className="meta-ed-col-well">Well</th>
              <th className="meta-ed-col-density" title="Parasite density (parasites/µL); NA, ND or <LOD allowed">
                Density
              </th>
              <th className="meta-ed-col-project">Project</th>
              {draft.attributeKeys.map((k) => {
                const st = strata[k];
                return (
                  <th key={k} className="meta-ed-col-attr">
                    <span className="meta-ed-attr-th">
                      <span className="meta-ed-attr-name" title={k}>
                        {k}
                      </span>
                      {st?.stratifiable && (
                        <span
                          className="meta-ed-strat-pill"
                          title={`${st.distinct} distinct values on ${st.coverage}/${totalRows} samples — usable as a Resistance “Group by”`}
                        >
                          Group by
                        </span>
                      )}
                      <button
                        type="button"
                        className="meta-ed-rm-col"
                        aria-label={`Remove column ${k}`}
                        title={`Remove column ${k}`}
                        onClick={() => removeColumn(k)}
                      >
                        ×
                      </button>
                    </span>
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody ref={tbodyRef} onKeyDown={onTableKeyDown}>
            {filtered.length === 0 ? (
              <tr>
                <td colSpan={colCount} style={{ textAlign: "center", padding: 24, color: "var(--fg-3)" }}>
                  {totalRows === 0 ? "No samples in this run." : "No samples match the current filter."}
                </td>
              </tr>
            ) : (
              filtered.map((s, idx) => {
                const row = draft.rows[s.sample]!;
                return (
                  <MetaRow
                    key={s.sample}
                    idx={idx}
                    qcRow={s}
                    shortName={shortSampleName(displayMap, s.sample)}
                    row={row}
                    baseRow={baseDraft.rows[s.sample]}
                    attributeKeys={draft.attributeKeys}
                    dirty={dirtyRows.has(s.sample)}
                    checked={checked.has(s.sample)}
                    wellError={validation.wellErrors[s.sample]}
                    densityError={validation.densityErrors[s.sample]}
                    onField={setField}
                    onNormalize={normalizeRow}
                    onToggleCheck={toggleCheck}
                  />
                );
              })
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}

interface MetaRowProps {
  idx: number;
  qcRow: SampleQcRow;
  shortName: string;
  row: SampleMetaDraftRow;
  baseRow: SampleMetaDraftRow | undefined;
  attributeKeys: string[];
  dirty: boolean;
  checked: boolean;
  wellError: string | undefined;
  densityError: string | undefined;
  onField: (sample: string, field: SampleMetaField, value: string) => void;
  onNormalize: (sample: string) => void;
  onToggleCheck: (sample: string, shift: boolean) => void;
}

const MetaRow = memo(function MetaRow({
  idx,
  qcRow,
  shortName,
  row,
  baseRow,
  attributeKeys,
  dirty,
  checked,
  wellError,
  densityError,
  onField,
  onNormalize,
  onToggleCheck,
}: MetaRowProps) {
  const sample = row.sample;
  const changed = (f: SampleMetaField) => dirty && (!baseRow || isFieldChanged(baseRow, row, f));
  const cellCls = (base: string, f: SampleMetaField, err?: string) =>
    `${base}${err ? " meta-ed-cell-error" : changed(f) ? " meta-ed-cell-dirty" : ""}`;
  const pill = sampleStatusPill(qcRow);
  const isPos = row.role === "pos";

  const textInput = (field: TextField, opts: { cls?: string; placeholder?: string; label: string; err?: string }) => {
    const value = field.startsWith("attr:") ? (row.attributes[field.slice(5)] ?? "") : row[field as keyof SampleMetaDraftRow];
    return (
      <input
        type="text"
        className={`meta-ed-input${opts.cls ? ` ${opts.cls}` : ""}${opts.err ? " is-error" : ""}`}
        data-col={field}
        data-row-idx={idx}
        aria-label={`${opts.label} for ${shortName}`}
        aria-invalid={opts.err ? true : undefined}
        placeholder={opts.placeholder}
        value={value as string}
        onChange={(e) => onField(sample, field, e.target.value)}
      />
    );
  };

  return (
    <tr data-sample={sample} className={`${dirty ? "is-dirty" : ""}${checked ? " is-checked" : ""}`.trim() || undefined}>
      <td className="meta-ed-col-check">
        <input
          type="checkbox"
          className="meta-ed-check"
          aria-label={`Select ${shortName}`}
          checked={checked}
          onChange={() => {}}
          onClick={(e) => onToggleCheck(sample, e.shiftKey)}
        />
      </td>
      <td className="meta-ed-col-sample">
        <div className="meta-ed-sample-cell">
          <span className="meta-ed-sample-name" title={sample}>
            {shortName}
          </span>
          <span className="meta-ed-sample-sub">
            <span className={`pill ${pill.cls}`}>{pill.label}</span>
            <span className="meta-ed-sample-stat">
              {qcRow.lociCalled}/{qcRow.lociTotal} loci · {Math.round(qcRow.medianDepth).toLocaleString()}×
            </span>
          </span>
        </div>
      </td>
      <td className={cellCls("meta-ed-col-role", "role")}>
        <select
          className="meta-ed-select"
          aria-label={`Role for ${shortName}`}
          value={row.role}
          onChange={(e) => onField(sample, "role", e.target.value)}
        >
          <option value="sample">Clinical</option>
          <option value="pos">Positive control</option>
          <option value="neg">Negative control</option>
        </select>
      </td>
      <td className={cellCls("meta-ed-col-strain", "strain")}>
        <input
          type="text"
          className="meta-ed-input"
          data-col="strain"
          data-row-idx={idx}
          list={isPos ? STRAIN_LIST_ID : undefined}
          aria-label={`Strain for ${shortName}`}
          placeholder={isPos ? "3D7, Dd2…" : "—"}
          title={isPos ? undefined : "Strain applies to positive controls"}
          disabled={!isPos}
          value={row.strain}
          onChange={(e) => onField(sample, "strain", e.target.value)}
        />
      </td>
      <td className={cellCls("meta-ed-col-plate", "plate")}>
        {textInput("plate", { label: "Plate", placeholder: "—" })}
      </td>
      <td className={cellCls("meta-ed-col-well", "well", wellError)}>
        <input
          type="text"
          className={`meta-ed-input mono${wellError ? " is-error" : ""}`}
          data-col="well"
          data-row-idx={idx}
          aria-label={`Well for ${shortName}`}
          aria-invalid={wellError ? true : undefined}
          aria-describedby={wellError ? `meta-err-well-${idx}` : undefined}
          placeholder="—"
          title={wellError}
          value={row.well}
          onChange={(e) => onField(sample, "well", e.target.value)}
          onBlur={() => onNormalize(sample)}
        />
        {wellError && (
          <span id={`meta-err-well-${idx}`} className="meta-ed-err-hint" title={wellError}>
            {wellError.toLowerCase().includes("duplicate") ? "Duplicate" : "Invalid"}
          </span>
        )}
      </td>
      <td className={cellCls("meta-ed-col-density", "density", densityError)}>
        <input
          type="text"
          inputMode="decimal"
          className={`meta-ed-input num${densityError ? " is-error" : ""}`}
          data-col="density"
          data-row-idx={idx}
          aria-label={`Density for ${shortName}`}
          aria-invalid={densityError ? true : undefined}
          aria-describedby={densityError ? `meta-err-density-${idx}` : undefined}
          placeholder="—"
          title={densityError}
          value={row.density}
          onChange={(e) => onField(sample, "density", e.target.value)}
          onBlur={() => onNormalize(sample)}
        />
        {densityError && (
          <span id={`meta-err-density-${idx}`} className="meta-ed-err-hint" title={densityError}>
            Invalid
          </span>
        )}
      </td>
      <td className={cellCls("meta-ed-col-project", "project")}>{textInput("project", { label: "Project", placeholder: "—" })}</td>
      {attributeKeys.map((k) => (
        <td key={k} className={cellCls("meta-ed-col-attr", `attr:${k}`)}>
          {textInput(`attr:${k}`, { label: k })}
        </td>
      ))}
    </tr>
  );
});

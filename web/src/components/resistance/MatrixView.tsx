/**
 * Sample × Marker matrix (`rv=matrix`).
 *
 * Pinned, collapsible Controls (positive-control expected-genotype ghosts + mismatch outlines,
 * negative-control leak cells) above the cohort (optionally greyed QC-excluded samples), key-marker
 * or all-in-scope columns grouped by gene plus optional composite profile columns, sticky
 * sample/QC/group columns, `Group by` section rows, sorting, an arrow-key cell cursor, and
 * shift-click / drag row-header brushing written to the shared `brushedSamples`.
 *
 * Selections: cell → `cell:SAMPLE|gene:pos` (CellInspector), row header → `sample:SAMPLE`,
 * marker header → `marker:gene:pos`, composite header → `hap:<profileId>`.
 * Rows virtualize past 200 (fixed 24 px), columns past 60.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent as ReactMouseEvent, type ReactNode } from "react";
import { ChevronDown, ChevronRight, Users, X } from "lucide-react";
import { formatResSelection } from "../../lib/resistance/selection";
import {
  buildMatrixColumns,
  buildMatrixModel,
  type MatrixCell,
  type MatrixColumn,
  type MatrixRow,
  type MatrixSort,
  type MatrixSortKey,
} from "../../lib/resistance/matrix";
import { stratumValue } from "../../lib/sampleAttributes";
import { shortSampleName } from "../../lib/sampleNames";
import type { SampleQcRow } from "../../types";
import { GenotypeCell } from "../GenotypeCell";
import { sampleStatusPill } from "../PlateQcCard";
import type { ResistanceViewProps } from "./types";

export const MATRIX_ROW_HEIGHT = 24;
const CELL_WIDTH = 26;
const SAMPLE_COL = 148;
const QC_COL = 76;
const GROUP_COL = 96;
const ROW_VIRTUALIZE_AT = 200;
const COL_VIRTUALIZE_AT = 60;
const OVERSCAN = 8;
/** Sticky header height (gene row 20 + codon row 54 + 1 px border); rows start below it. */
const HEADER_HEIGHT = 75;

type FlatItem =
  | { kind: "section"; id: string; label: ReactNode; collapsible?: boolean; collapsed?: boolean; count: number }
  | { kind: "row"; row: MatrixRow; nav: number; brushable: boolean }
  | { kind: "ghost"; row: MatrixRow };

const SORT_OPTIONS: Array<[MatrixSortKey, string]> = [
  ["name", "Sample name"],
  ["qc", "QC status"],
  ["nonwt", "Non-WT key markers"],
];

function groupFieldLabel(id: string): string {
  return id.startsWith("attributes.") ? id.slice("attributes.".length) : id;
}

function columnSelection(col: MatrixColumn): string {
  return col.kind === "marker"
    ? formatResSelection({ kind: "marker", gene: col.gene, aaPosition: col.aaPosition, allele: null })
    : formatResSelection({ kind: "hap", id: col.profileId });
}

function cellSelection(sample: string, col: MatrixColumn): string {
  return col.kind === "marker"
    ? formatResSelection({ kind: "cell", sample, gene: col.gene, aaPosition: col.aaPosition })
    : formatResSelection({ kind: "hap", id: col.profileId });
}

function cellTitle(sample: string, cell: MatrixCell): string {
  const col = cell.column;
  if (col.kind === "profile") return `${sample} · ${col.label}: ${cell.profile?.state ?? "not evaluated"}`;
  const c = cell.call;
  const head = `${sample} · ${col.gene} ${col.aaPosition}`;
  const body = c
    ? `${c.status}${c.genotype && c.genotype !== "." ? ` (${c.genotype})` : ""} · ${c.total_reads} reads${
        c.mutant_wsaf !== null ? ` · WSAF ${c.mutant_wsaf.toFixed(2)}` : ""
      }${c.no_call_reason ? ` · ${c.no_call_reason}` : ""}`
    : "not covered";
  const exp = cell.expected ? ` · expected ${cell.expected.glyph === "·" ? col.sensitiveAa : cell.expected.glyph}` : "";
  const flag = cell.mismatch ? (cell.expected ? " · MISMATCH" : " · reads in negative control") : "";
  return `${head}: ${body}${exp}${flag}`;
}

export function MatrixView(props: ResistanceViewProps) {
  const { bundle, calls, cohort, qcSamples, sampleMeta, displayMap, gene, query, groupBy, prefs, parsedSelection, selection, onSelect } = props;
  const mp = prefs.matrix;
  const [sort, setSort] = useState<MatrixSort>({ key: "name", desc: false });
  const [localCollapsed, setLocalCollapsed] = useState(mp.controlsCollapsed);
  const controlsCollapsed = props.onChangePrefs ? mp.controlsCollapsed : localCollapsed;
  const toggleControls = () => {
    if (props.onChangePrefs) props.onChangePrefs({ ...prefs, matrix: { ...mp, controlsCollapsed: !mp.controlsCollapsed } });
    else setLocalCollapsed((v) => !v);
  };

  const brushedList = props.brushedSamples ?? [];
  const brushed = useMemo(() => new Set(brushedList), [brushedList]);
  const [brushedOnly, setBrushedOnly] = useState(true);
  const filterToBrush = brushedOnly && cohort.brushSize > 0;
  const rowCohort = useMemo(
    () => (filterToBrush ? cohort : { ...cohort, samples: cohort.scoped, brushSize: 0 }),
    [cohort, filterToBrush]
  );

  const { columns, groups } = useMemo(
    () =>
      buildMatrixColumns({
        calls,
        profiles: bundle.sample_profiles,
        keyMarkersOnly: mp.keyMarkersOnly,
        showComposites: mp.showComposites,
        gene,
      }),
    [calls, bundle.sample_profiles, mp.keyMarkersOnly, mp.showComposites, gene]
  );
  const labelOf = useCallback((s: string) => shortSampleName(displayMap, s), [displayMap]);
  const model = useMemo(
    () =>
      buildMatrixModel({
        calls,
        profiles: bundle.sample_profiles,
        columns,
        qcSamples,
        cohort: rowCohort,
        brushed,
        showExcluded: mp.showExcluded,
        groupBy,
        sampleMeta,
        sort,
        controlValidations: bundle.control_validations,
        query,
        labelOf,
      }),
    [calls, bundle, columns, qcSamples, rowCohort, brushed, mp.showExcluded, groupBy, sampleMeta, sort, query, labelOf]
  );
  const qcBySample = useMemo(() => new Map(qcSamples.map((q) => [q.sample, q])), [qcSamples]);

  // ---- Flatten sections into lines ------------------------------------------
  const { items, navRows, navBrushable } = useMemo(() => {
    const items: FlatItem[] = [];
    const navRows: MatrixRow[] = [];
    const navBrushable: boolean[] = [];
    const push = (row: MatrixRow, brushable: boolean) => {
      items.push({ kind: "row", row, nav: navRows.length, brushable });
      navRows.push(row);
      navBrushable.push(brushable);
    };
    const grouped = model.sections.some((s) => s.kind === "group");
    for (const sec of model.sections) {
      if (sec.kind === "controls") {
        items.push({ kind: "section", id: sec.id, label: "Controls", collapsible: true, collapsed: controlsCollapsed, count: sec.rows.length });
        if (controlsCollapsed) continue;
        for (const r of sec.rows) {
          push(r, false);
          if (r.role === "pos" && r.cells.some((c) => c.expected)) items.push({ kind: "ghost", row: r });
        }
      } else {
        const label =
          sec.kind === "group" && groupBy ? (
            <>
              {groupFieldLabel(groupBy)} = <strong>{sec.label}</strong> <span className="res-matrix-n">(n = {sec.rows.length})</span>
            </>
          ) : (
            <>
              Cohort samples <span className="res-matrix-n">(n = {sec.rows.length})</span>
            </>
          );
        if (grouped || model.sections.some((s) => s.kind === "controls")) items.push({ kind: "section", id: sec.id, label, count: sec.rows.length });
        for (const r of sec.rows) push(r, true);
      }
    }
    return { items, navRows, navBrushable };
  }, [model, controlsCollapsed, groupBy]);

  // ---- Report visible selections (inspector prev/next, ↑/↓) ------------------
  const { onVisibleSelectionsChange } = props;
  const selCol = parsedSelection?.kind === "cell" ? columns.find((c) => c.kind === "marker" && c.gene === parsedSelection.gene && c.aaPosition === parsedSelection.aaPosition) : undefined;
  useEffect(() => {
    if (!onVisibleSelectionsChange) return;
    onVisibleSelectionsChange(
      selCol ? navRows.map((r) => cellSelection(r.sample, selCol)) : navRows.map((r) => formatResSelection({ kind: "sample", sample: r.sample }))
    );
  }, [navRows, selCol, onVisibleSelectionsChange]);

  // ---- Cell cursor ------------------------------------------------------------
  const [cursor, setCursor] = useState<{ row: number; col: number } | null>(null);
  useEffect(() => {
    // Follow the selection (e.g. inspector prev/next, deep links).
    if (parsedSelection?.kind === "cell") {
      const row = navRows.findIndex((r) => r.sample === parsedSelection.sample);
      const col = columns.findIndex((c) => c.kind === "marker" && c.gene === parsedSelection.gene && c.aaPosition === parsedSelection.aaPosition);
      if (row >= 0 && col >= 0) setCursor((cur) => (cur?.row === row && cur.col === col ? cur : { row, col }));
    } else if (parsedSelection?.kind === "sample") {
      const row = navRows.findIndex((r) => r.sample === parsedSelection.sample);
      if (row >= 0) setCursor((cur) => (cur?.row === row ? cur : { row, col: cur?.col ?? 0 }));
    }
  }, [parsedSelection, navRows, columns]);

  // ---- Scroll / virtualization -------------------------------------------------
  const scrollRef = useRef<HTMLDivElement>(null);
  const [viewport, setViewport] = useState({ top: 0, left: 0, height: 600, width: 1000 });
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const measure = () => setViewport({ top: el.scrollTop, left: el.scrollLeft, height: el.clientHeight, width: el.clientWidth });
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const onScroll = () => {
    const el = scrollRef.current;
    if (el) setViewport({ top: el.scrollTop, left: el.scrollLeft, height: el.clientHeight, width: el.clientWidth });
  };

  const leftWidth = SAMPLE_COL + QC_COL + (groupBy ? GROUP_COL : 0);
  const virtRows = items.length > ROW_VIRTUALIZE_AT;
  const virtCols = columns.length > COL_VIRTUALIZE_AT;
  const bodyTop = Math.max(0, viewport.top - HEADER_HEIGHT);
  const r0 = virtRows ? Math.max(0, Math.floor(bodyTop / MATRIX_ROW_HEIGHT) - OVERSCAN) : 0;
  const r1 = virtRows ? Math.min(items.length, Math.ceil((bodyTop + viewport.height) / MATRIX_ROW_HEIGHT) + OVERSCAN) : items.length;
  const c0 = virtCols ? Math.max(0, Math.floor(Math.max(0, viewport.left) / CELL_WIDTH) - OVERSCAN) : 0;
  const c1 = virtCols ? Math.min(columns.length, Math.ceil((viewport.left + viewport.width - leftWidth) / CELL_WIDTH) + OVERSCAN) : columns.length;
  const visibleCols = columns.slice(c0, c1);
  const padLeft = c0 * CELL_WIDTH;
  const padRight = (columns.length - c1) * CELL_WIDTH;
  const gridWidth = leftWidth + columns.length * CELL_WIDTH;

  const scrollCursorIntoView = useCallback(
    (row: number, col: number) => {
      const el = scrollRef.current;
      if (!el) return;
      const itemIdx = items.findIndex((it) => it.kind === "row" && it.nav === row);
      // Row y within the body; the visible body spans scrollTop … scrollTop + clientHeight − header.
      const y = itemIdx * MATRIX_ROW_HEIGHT;
      const visH = el.clientHeight - HEADER_HEIGHT;
      if (y < el.scrollTop) el.scrollTop = y;
      else if (y + MATRIX_ROW_HEIGHT > el.scrollTop + visH) el.scrollTop = y + MATRIX_ROW_HEIGHT - visH;
      const x = col * CELL_WIDTH;
      const visW = el.clientWidth - leftWidth;
      if (x < el.scrollLeft) el.scrollLeft = x;
      else if (x + CELL_WIDTH > el.scrollLeft + visW) el.scrollLeft = x + CELL_WIDTH - visW;
    },
    [items, leftWidth]
  );

  const onGridKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (navRows.length === 0 || columns.length === 0) return;
    const target = e.target as HTMLElement | null;
    if (target?.closest?.(".res-matrix-head button, .res-matrix-section button")) return;
    const delta: Record<string, [number, number]> = { ArrowUp: [-1, 0], ArrowDown: [1, 0], ArrowLeft: [0, -1], ArrowRight: [0, 1] };
    const cur = cursor ?? { row: 0, col: 0 };
    if (e.key in delta) {
      e.preventDefault();
      // Owns arrow keys while focused; the Resistance shell's ↑/↓ inspector stepping stays out.
      e.stopPropagation();
      const [dr, dc] = delta[e.key]!;
      const next = cursor
        ? { row: Math.min(navRows.length - 1, Math.max(0, cur.row + dr)), col: Math.min(columns.length - 1, Math.max(0, cur.col + dc)) }
        : cur;
      setCursor(next);
      scrollCursorIntoView(next.row, next.col);
      if (parsedSelection?.kind === "cell") {
        const col = columns[next.col]!;
        if (col.kind === "marker") props.onPatchView({ resSelection: cellSelection(navRows[next.row]!.sample, col) }, "replace");
      }
    } else if (e.key === "Enter" && cursor) {
      e.preventDefault();
      onSelect(cellSelection(navRows[cur.row]!.sample, columns[cur.col]!));
    }
  };

  // ---- Row-header brushing --------------------------------------------------------
  const [drag, setDrag] = useState<{ anchor: number; current: number } | null>(null);
  const dragRef = useRef(drag);
  dragRef.current = drag;
  const brushRange = (d: { anchor: number; current: number }) => {
    const [a, b] = d.anchor <= d.current ? [d.anchor, d.current] : [d.current, d.anchor];
    return navRows.slice(a, b + 1).filter((_, i) => navBrushable[a + i]);
  };
  useEffect(() => {
    if (!drag) return;
    const up = () => {
      const d = dragRef.current;
      setDrag(null);
      if (!d) return;
      if (d.anchor === d.current) {
        onSelect(formatResSelection({ kind: "sample", sample: navRows[d.anchor]!.sample }));
      } else {
        props.onBrushSamples(brushRange(d).map((r) => r.sample), "push");
      }
    };
    window.addEventListener("mouseup", up);
    return () => window.removeEventListener("mouseup", up);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [drag !== null]);
  const pendingBrush = useMemo(() => (drag && drag.anchor !== drag.current ? new Set(brushRange(drag).map((r) => r.sample)) : null), [drag]); // eslint-disable-line react-hooks/exhaustive-deps

  const onRowHeaderMouseDown = (e: ReactMouseEvent, item: Extract<FlatItem, { kind: "row" }>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    if (e.shiftKey) {
      if (!item.brushable) return;
      const next = new Set(brushed);
      if (next.has(item.row.sample)) next.delete(item.row.sample);
      else next.add(item.row.sample);
      props.onBrushSamples([...next], "push");
      return;
    }
    if (item.brushable) setDrag({ anchor: item.nav, current: item.nav });
    else onSelect(formatResSelection(item.row.role === "sample" ? { kind: "sample", sample: item.row.sample } : { kind: "control", sample: item.row.sample }));
  };

  // ---- Sorting ----------------------------------------------------------------------
  const onColumnHeader = (col: MatrixColumn) => {
    const key: MatrixSortKey = `col:${col.key}`;
    setSort((s) => (s.key === key ? { key, desc: !s.desc } : { key, desc: false }));
    onSelect(columnSelection(col));
  };

  // ---- Render ------------------------------------------------------------------------
  const selectedSample = parsedSelection?.kind === "sample" || parsedSelection?.kind === "cell" ? parsedSelection.sample : null;
  const nCohortRows = model.sections.filter((s) => s.kind !== "controls").reduce((n, s) => n + s.rows.length, 0);

  const leftCells = (row: MatrixRow, qcRow: SampleQcRow | undefined, extra?: ReactNode) => {
    const pill = qcRow ? sampleStatusPill(qcRow) : null;
    return (
      <>
        <span className="res-matrix-qc" style={{ left: SAMPLE_COL, width: QC_COL }}>
          {pill && (
            <span className={`pill ${pill.cls}`} title={qcRow?.statusReason ?? pill.label}>
              {pill.label}
            </span>
          )}
        </span>
        {groupBy && (
          <span className="res-matrix-group" style={{ left: SAMPLE_COL + QC_COL, width: GROUP_COL }}>
            {extra}
          </span>
        )}
      </>
    );
  };

  const groupValue = (sample: string): string => (groupBy ? stratumValue(sampleMeta[sample], groupBy) ?? "" : "");

  if (columns.length === 0) {
    return (
      <div className="card empty-state" role="status">
        <h3>No markers to show</h3>
        <p>
          No {mp.keyMarkersOnly ? "key-marker " : ""}codons match the current gene filter and marker categories.
          {mp.keyMarkersOnly && " Turn off View ▸ Key markers only to show every codon in scope."}
        </p>
      </div>
    );
  }

  return (
    <div className="res-matrix-wrap">
      <div className="res-matrix-bar">
        <label>
          Sort{" "}
          <select
            value={sort.key.startsWith("col:") ? "col" : sort.key}
            onChange={(e) => setSort({ key: e.target.value as MatrixSortKey, desc: e.target.value === "nonwt" })}
          >
            {SORT_OPTIONS.map(([k, label]) => (
              <option key={k} value={k}>
                {label}
              </option>
            ))}
            {sort.key.startsWith("col:") && <option value="col">Column {sort.key.slice(4).replace(":", " ")}</option>}
          </select>
        </label>
        <button type="button" className="btn ghost sm" onClick={() => setSort((s) => ({ ...s, desc: !s.desc }))} title="Reverse sort order">
          {sort.desc ? "↓ desc" : "↑ asc"}
        </button>
        <span className="res-matrix-meta">
          {nCohortRows} samples × {columns.length} columns
        </span>
        {cohort.brushSize > 0 && (
          <span className="res-matrix-brush">
            <span className="pill brand">
              <Users size={11} /> {cohort.brushSize} brushed
            </span>
            <label title="Off: show every cohort sample, with brushed rows highlighted, so the brush can be edited">
              <input type="checkbox" checked={brushedOnly} onChange={(e) => setBrushedOnly(e.target.checked)} /> Brushed only
            </label>
            <button type="button" className="btn ghost sm" onClick={() => props.onBrushSamples([], "push")} title="Clear brush">
              <X size={12} /> Clear
            </button>
          </span>
        )}
        <span className="res-matrix-hint">Drag or shift-click sample names to brush · arrows move · Enter opens</span>
      </div>

      <div
        ref={scrollRef}
        className="res-matrix"
        role="grid"
        aria-label="Sample by marker genotype matrix"
        aria-rowcount={navRows.length}
        aria-colcount={columns.length}
        tabIndex={0}
        onScroll={onScroll}
        onKeyDown={onGridKeyDown}
      >
        <div style={{ width: gridWidth, minWidth: "100%" }}>
          {/* Header: gene groups + codon labels */}
          <div className="res-matrix-head" role="row">
            <div className="res-matrix-line res-matrix-groups">
              <span className="res-matrix-corner" style={{ width: leftWidth }} />
              {padLeft > 0 && <span style={{ width: padLeft, flexShrink: 0 }} />}
              {(() => {
                const out: ReactNode[] = [];
                let idx = 0;
                for (const g of groups) {
                  const start = idx;
                  const end = idx + g.span;
                  idx = end;
                  const vs = Math.max(start, c0);
                  const ve = Math.min(end, c1);
                  if (ve <= vs) continue;
                  out.push(
                    <span key={`${g.kind}:${g.label}:${start}`} className={`res-matrix-gene ${g.kind}`} style={{ width: (ve - vs) * CELL_WIDTH }} title={g.label}>
                      {g.label}
                    </span>
                  );
                }
                return out;
              })()}
            </div>
            <div className="res-matrix-line res-matrix-codons">
              <span className="res-matrix-corner" style={{ width: leftWidth }}>
                <span style={{ width: SAMPLE_COL }}>Sample</span>
                <span style={{ width: QC_COL, padding: "0 5px 4px" }}>QC</span>
                {groupBy && <span style={{ width: GROUP_COL }}>{groupFieldLabel(groupBy)}</span>}
              </span>
              {padLeft > 0 && <span style={{ width: padLeft, flexShrink: 0 }} />}
              {visibleCols.map((col) => {
                const sorted = sort.key === `col:${col.key}`;
                const sel = selection === columnSelection(col);
                return (
                  <button
                    key={col.key}
                    type="button"
                    role="columnheader"
                    className={`res-matrix-colhead ${col.kind} ${sel ? "selected" : ""}`}
                    style={{ width: CELL_WIDTH }}
                    title={col.kind === "marker" ? `${col.gene} ${col.sensitiveAa}${col.aaPosition} · click to sort and inspect` : `${col.label} · click to sort and inspect`}
                    aria-sort={sorted ? (sort.desc ? "descending" : "ascending") : undefined}
                    onClick={() => onColumnHeader(col)}
                  >
                    <span>{col.kind === "marker" ? col.aaPosition : col.label}</span>
                    {sorted && <i>{sort.desc ? "▴" : "▾"}</i>}
                  </button>
                );
              })}
              {padRight > 0 && <span style={{ width: padRight, flexShrink: 0 }} />}
            </div>
          </div>

          {/* Body */}
          <div style={{ height: virtRows ? items.length * MATRIX_ROW_HEIGHT : undefined, position: "relative" }}>
            {virtRows && <div style={{ height: r0 * MATRIX_ROW_HEIGHT }} />}
            {items.slice(r0, r1).map((item) => {
              if (item.kind === "section") {
                return (
                  <div key={`sec:${item.id}`} className="res-matrix-line res-matrix-section" role="row">
                    <span className="res-matrix-section-label" style={{ width: Math.min(gridWidth, 560) }}>
                      {item.collapsible ? (
                        <button type="button" className="link-btn" aria-expanded={!item.collapsed} onClick={toggleControls}>
                          {item.collapsed ? <ChevronRight size={12} /> : <ChevronDown size={12} />} {item.label}{" "}
                          <span className="res-matrix-n">({item.count})</span>
                        </button>
                      ) : (
                        item.label
                      )}
                    </span>
                  </div>
                );
              }
              const row = item.row;
              const qcRow = qcBySample.get(row.sample);
              const label = labelOf(row.sample);
              if (item.kind === "ghost") {
                return (
                  <div key={`ghost:${row.sample}`} className="res-matrix-line res-matrix-ghost" role="row" aria-label={`${label} expected genotype`}>
                    <span className="res-matrix-sample" style={{ width: SAMPLE_COL }}>
                      <span className="res-matrix-ghost-label">expected{qcRow?.strain ? ` · ${qcRow.strain}` : ""}</span>
                    </span>
                    <span className="res-matrix-qc" style={{ left: SAMPLE_COL, width: QC_COL }} />
                    {groupBy && <span className="res-matrix-group" style={{ left: SAMPLE_COL + QC_COL, width: GROUP_COL }} />}
                    {padLeft > 0 && <span style={{ width: padLeft, flexShrink: 0 }} />}
                    {row.cells.slice(c0, c1).map((cell) => (
                      <span key={cell.column.key} className="res-matrix-cell" style={{ width: CELL_WIDTH }}>
                        {cell.expected && <GenotypeCell state={cell.expected.state} glyph={cell.expected.glyph} expected title={`Expected ${cell.column.key}`} />}
                      </span>
                    ))}
                  </div>
                );
              }
              // While filtered to the brush every row is brushed, so highlight only when editing it.
              const isBrushed = pendingBrush ? pendingBrush.has(row.sample) : !filterToBrush && brushed.has(row.sample);
              const rowSelected = selectedSample === row.sample;
              return (
                <div
                  key={row.sample}
                  className={`res-matrix-line res-matrix-row ${row.excluded ? "excluded" : ""} ${isBrushed ? "brushed" : ""} ${
                    rowSelected ? "selected" : ""
                  }`}
                  role="row"
                  aria-selected={rowSelected}
                >
                  <span
                    className="res-matrix-sample"
                    role="rowheader"
                    style={{ width: SAMPLE_COL }}
                    title={`${row.sample}${item.brushable ? " · click to inspect, drag or shift-click to brush" : ""}`}
                    onMouseDown={(e) => onRowHeaderMouseDown(e, item)}
                    onMouseEnter={() => drag && setDrag({ ...drag, current: item.nav })}
                  >
                    {label}
                  </span>
                  {leftCells(row, qcRow, groupValue(row.sample))}
                  {padLeft > 0 && <span style={{ width: padLeft, flexShrink: 0 }} />}
                  {row.cells.slice(c0, c1).map((cell, i) => {
                    const ci = c0 + i;
                    const isCursor = cursor?.row === item.nav && cursor.col === ci;
                    const sel = selection === cellSelection(row.sample, cell.column);
                    return (
                      <span key={cell.column.key} className={`res-matrix-cell ${isCursor ? "cursor" : ""}`} style={{ width: CELL_WIDTH }} role="gridcell">
                        {cell.blank ? (
                          <button
                            type="button"
                            className="res-matrix-blank"
                            tabIndex={-1}
                            title={cellTitle(row.sample, cell)}
                            aria-label={cellTitle(row.sample, cell)}
                            onClick={() => {
                              setCursor({ row: item.nav, col: ci });
                              onSelect(cellSelection(row.sample, cell.column));
                            }}
                          />
                        ) : (
                          <GenotypeCell
                            state={cell.glyph.state}
                            glyph={cell.glyph.glyph}
                            mismatch={cell.mismatch}
                            selected={sel}
                            title={cellTitle(row.sample, cell)}
                            onClick={() => {
                              setCursor({ row: item.nav, col: ci });
                              onSelect(cellSelection(row.sample, cell.column));
                            }}
                          />
                        )}
                      </span>
                    );
                  })}
                  {padRight > 0 && <span style={{ width: padRight, flexShrink: 0 }} />}
                </div>
              );
            })}
          </div>
          {navRows.length === 0 && (
            <div className="res-matrix-empty">
              No samples match{query ? ` "${query}"` : ""}.{" "}
              {!mp.showExcluded && cohort.excluded.fail + cohort.excluded.warn > 0 && "QC-excluded samples are hidden (View ▸ Show excluded samples)."}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

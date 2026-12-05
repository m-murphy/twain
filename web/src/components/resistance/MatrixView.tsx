/**
 * Sample × Marker matrix (`rv=matrix`).
 *
 * Pinned, collapsible Controls (positive-control expected-genotype ghosts + mismatch outlines,
 * negative-control leak cells) above the cohort (optionally greyed QC-excluded samples), key-marker
 * or all-in-scope columns grouped by gene plus optional composite profile columns, sticky
 * sample/QC/group columns, `Group by` section rows, sorting, an arrow-key cell cursor (roving
 * focus, keyed by sample + column so re-sorting never moves it), and shift-click / drag row-header
 * brushing written to the shared `brushedSamples`.
 *
 * The search box runs in `queryMode: "auto"`: a sample name filters rows, a marker / gene / codon /
 * allele / composite (`C469Y`, `k13`, `crt:76`, `CVIET`) filters columns. `discordantOnly` keeps
 * only marker columns with a discordant call among the visible rows.
 *
 * Selections: cell → `cell:SAMPLE|gene:pos` (CellInspector), composite cell → `hap:<profileId>|SAMPLE`,
 * row header → `sample:SAMPLE`, marker header → `marker:gene:pos`, composite header → `hap:<profileId>`.
 * Column headers inspect on click; the small arrow above each (or shift-click) sorts by it.
 * Rows virtualize past 200 (fixed 24 px), columns past 60.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent as ReactMouseEvent, type ReactNode } from "react";
import { ChevronDown, ChevronRight, CircleHelp, Users, X } from "lucide-react";
import { formatResSelection, resSelectionsMatch } from "../../lib/resistance/selection";
import {
  buildMatrixColumns,
  buildMatrixModel,
  type MatrixCell,
  type MatrixColumn,
  type MatrixRow,
  type MatrixSort,
  type MatrixSortKey,
  type ProfileColumn,
} from "../../lib/resistance/matrix";
import { stratumValue } from "../../lib/sampleAttributes";
import { shortSampleName } from "../../lib/sampleNames";
import type { SampleQcRow } from "../../types";
import { callTooltip, DISCORDANT_NOTE, GenotypeCell, isWildTypeCompositeProfile } from "../GenotypeCell";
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
/** Sort-arrow strip at the top of each column header (inside the 54 px codon row). */
const SORT_STRIP = 13;

type FlatItem =
  | { kind: "section"; id: string; label: ReactNode; collapsible?: boolean; collapsed?: boolean; count: number }
  | { kind: "row"; row: MatrixRow; nav: number; brushable: boolean }
  | { kind: "ghost"; row: MatrixRow };

const SORT_OPTIONS: Array<[MatrixSortKey, string]> = [
  ["name", "Sample name"],
  ["qc", "QC status"],
  ["nonwt", "Non-WT key markers"],
];

const MATRIX_HELP =
  "Click a cell to inspect it · click a column header to inspect the marker or composite; " +
  "the ↕ arrow above it (or shift-click) sorts by that column · drag or shift-click sample names to brush · " +
  "↑↓←→ move the cursor · Enter opens · Esc clears the cursor";

/** Short, unambiguous composite column labels (full profile name stays in the tooltip). */
const COMPOSITE_SHORT_LABELS: Record<string, string> = {
  k13_who_validated_any: "k13 WHO-val",
  k13_who_candidate_any: "k13 WHO-cand",
  mdr1_nfd: "mdr1 NFD",
  mdr1_nyd: "mdr1 NYD",
  mdr1_yyy: "mdr1 YYY",
  sp_quintuple: "SP Quint",
  sp_sextuple_581g: "SP Sext+581",
  sp_sextuple_164l: "SP Sext+164",
  dhfr_triple: "dhfr IRN",
  dhfr_quadruple: "dhfr IRNL",
  dhps_double: "dhps GE",
  dhps_triple: "dhps GEG",
  dhps_west_africa: "dhps VAGKGS",
  crt_ppq_any: "crt PPQ",
};

function compositeShortLabel(col: ProfileColumn): string {
  return COMPOSITE_SHORT_LABELS[col.profileId] ?? col.label.replace(/\s*\([^)]*\)\s*$/, "");
}

function isWtComposite(col: MatrixColumn): boolean {
  return col.kind === "profile" && isWildTypeCompositeProfile(col.profileId, col.label);
}

function columnLabel(col: MatrixColumn): string {
  return col.kind === "marker" ? `${col.gene} ${col.sensitiveAa}${col.aaPosition}` : compositeShortLabel(col);
}

function groupFieldLabel(id: string): string {
  return id.startsWith("attributes.") ? id.slice("attributes.".length) : id;
}

function columnSelection(col: MatrixColumn): string {
  return col.kind === "marker"
    ? formatResSelection({ kind: "marker", gene: col.gene, aaPosition: col.aaPosition, allele: null })
    : formatResSelection({ kind: "hap", id: col.profileId });
}

/** Marker cell → `cell:SAMPLE|gene:pos`; composite cell → `hap:<profileId>|SAMPLE` (sample-scoped). */
function cellSelection(sample: string, col: MatrixColumn): string {
  return col.kind === "marker"
    ? formatResSelection({ kind: "cell", sample, gene: col.gene, aaPosition: col.aaPosition })
    : formatResSelection({ kind: "hap", id: col.profileId, focus: sample });
}

function cellTitle(sample: string, cell: MatrixCell): string {
  const col = cell.column;
  if (col.kind === "profile") return `${sample} · ${col.label}: ${cell.profile?.state.toLowerCase() ?? "not evaluated"}`;
  const c = cell.call;
  const head = `${sample} · ${col.gene} ${col.aaPosition}`;
  const body = c ? callTooltip(c) : "not covered";
  const exp = cell.expected ? ` · expected ${cell.expected.glyph === "·" ? col.sensitiveAa : cell.expected.glyph}` : "";
  const flag = cell.mismatch ? (cell.expected ? " · MISMATCH" : " · reads in negative control") : "";
  const disc = cell.discordant ? ` · ${DISCORDANT_NOTE}` : "";
  return `${head}: ${body}${exp}${flag}${disc}`;
}

function LegendItem({ children, label }: { children: ReactNode; label: string }) {
  return (
    <span className="res-matrix-legend-item">
      {children}
      {label}
    </span>
  );
}

export function MatrixView(props: ResistanceViewProps) {
  const { bundle, calls, cohort, qcSamples, sampleMeta, displayMap, gene, query, groupBy, prefs, parsedSelection, selection, onSelect, discordantOnly } = props;
  const mp = prefs.matrix;
  const [sort, setSort] = useState<MatrixSort>({ key: "name", desc: false });
  const [localCollapsed, setLocalCollapsed] = useState(mp.controlsCollapsed);
  const controlsCollapsed = props.onChangePrefs ? mp.controlsCollapsed : localCollapsed;
  const toggleControls = () => {
    if (props.onChangePrefs) props.onChangePrefs({ ...prefs, matrix: { ...mp, controlsCollapsed: !mp.controlsCollapsed } });
    else setLocalCollapsed((v) => !v);
  };
  const showAllCodons = props.onChangePrefs ? () => props.onChangePrefs!({ ...prefs, matrix: { ...mp, keyMarkersOnly: false } }) : undefined;
  const [helpOpen, setHelpOpen] = useState(false);

  const brushedList = props.brushedSamples ?? [];
  const brushed = useMemo(() => new Set(brushedList), [brushedList]);
  const [brushedOnly, setBrushedOnly] = useState(true);
  const filterToBrush = brushedOnly && cohort.brushSize > 0;
  const rowCohort = useMemo(
    () => (filterToBrush ? cohort : { ...cohort, samples: cohort.scoped, brushSize: 0 }),
    [cohort, filterToBrush]
  );

  const { columns: baseColumns } = useMemo(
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
        columns: baseColumns,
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
        queryMode: "auto",
        discordantOnly,
      }),
    [calls, bundle, baseColumns, qcSamples, rowCohort, brushed, mp.showExcluded, groupBy, sampleMeta, sort, query, labelOf, discordantOnly]
  );
  const { columns, groups } = model;
  const qcBySample = useMemo(() => new Map(qcSamples.map((q) => [q.sample, q])), [qcSamples]);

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

  // The column + sample a cell-like selection points at (marker cell, or sample-scoped composite).
  const selCol = useMemo(() => {
    if (parsedSelection?.kind === "cell") {
      return columns.find((c) => c.kind === "marker" && c.gene === parsedSelection.gene && c.aaPosition === parsedSelection.aaPosition);
    }
    if (parsedSelection?.kind === "hap" && parsedSelection.focus) {
      return columns.find((c) => c.kind === "profile" && c.profileId === parsedSelection.id);
    }
    return undefined;
  }, [parsedSelection, columns]);
  const selectedSample =
    parsedSelection?.kind === "sample" || parsedSelection?.kind === "cell" || parsedSelection?.kind === "control"
      ? parsedSelection.sample
      : parsedSelection?.kind === "hap" && selCol && parsedSelection.focus
        ? parsedSelection.focus
        : null;

  const { onVisibleSelectionsChange } = props;
  useEffect(() => {
    if (!onVisibleSelectionsChange) return;
    onVisibleSelectionsChange(
      selCol ? navRows.map((r) => cellSelection(r.sample, selCol)) : navRows.map((r) => formatResSelection({ kind: "sample", sample: r.sample }))
    );
  }, [navRows, selCol, onVisibleSelectionsChange]);

  // Cursor keyed by identity (sample + column key) so sorting / filtering never moves it onto
  // a different sample; resolved to the current row / column index on every render.
  const [cursorKey, setCursorKey] = useState<{ sample: string; colKey: string } | null>(null);
  const cursor = useMemo(() => {
    if (!cursorKey) return null;
    const row = navRows.findIndex((r) => r.sample === cursorKey.sample);
    const col = columns.findIndex((c) => c.key === cursorKey.colKey);
    return row >= 0 && col >= 0 ? { row, col } : null;
  }, [cursorKey, navRows, columns]);
  const moveCursor = useCallback(
    (row: number, col: number) => {
      const r = navRows[row];
      const c = columns[col];
      if (!r || !c) return;
      setCursorKey((cur) => (cur?.sample === r.sample && cur.colKey === c.key ? cur : { sample: r.sample, colKey: c.key }));
    },
    [navRows, columns]
  );

  const prevSelection = useRef(selection);
  useEffect(() => {
    const had = prevSelection.current;
    prevSelection.current = selection;
    if (selectedSample && selCol) {
      setCursorKey((cur) => (cur?.sample === selectedSample && cur.colKey === selCol.key ? cur : { sample: selectedSample, colKey: selCol.key }));
    } else if (parsedSelection?.kind === "sample" && navRows.some((r) => r.sample === parsedSelection.sample)) {
      const s = parsedSelection.sample;
      setCursorKey((cur) => {
        if (cur?.sample === s) return cur;
        const colKey = cur && columns.some((c) => c.key === cur.colKey) ? cur.colKey : columns[0]?.key;
        return colKey ? { sample: s, colKey } : cur;
      });
    } else if (!selection && had) {
      // Inspector closed: drop the stale cursor ring.
      setCursorKey(null);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selection, selCol, selectedSample, navRows, columns]);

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
  }, [columns.length === 0]);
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
      if (itemIdx < 0) return;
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

  // Keep the cursor cell visible when the viewport resizes (e.g. the inspector opens beside it).
  const cursorRef = useRef(cursor);
  cursorRef.current = cursor;
  const scrollFnRef = useRef(scrollCursorIntoView);
  scrollFnRef.current = scrollCursorIntoView;
  useEffect(() => {
    const c = cursorRef.current;
    if (c) scrollFnRef.current(c.row, c.col);
  }, [viewport.width, viewport.height]);

  // Roving focus: after keyboard navigation, move DOM focus onto the cursor cell once it renders.
  const wantFocus = useRef(false);
  useLayoutEffect(() => {
    if (!wantFocus.current || !cursor) return;
    const btn = scrollRef.current?.querySelector<HTMLElement>(".res-matrix-cell.cursor > button");
    if (btn) {
      btn.focus({ preventScroll: true });
      wantFocus.current = false;
    }
  });

  const onGridKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const target = e.target as HTMLElement | null;
    if (target?.closest?.(".res-matrix-head button, .res-matrix-section button")) return;
    if (e.key === "Escape") {
      if (cursorKey) {
        setCursorKey(null);
        wantFocus.current = false;
        scrollRef.current?.focus({ preventScroll: true });
      }
      return;
    }
    if (navRows.length === 0 || columns.length === 0) return;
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
      moveCursor(next.row, next.col);
      wantFocus.current = true;
      scrollCursorIntoView(next.row, next.col);
      // A cell-like inspector follows the cursor.
      if (selCol) props.onPatchView({ resSelection: cellSelection(navRows[next.row]!.sample, columns[next.col]!) }, "replace");
    } else if (e.key === "Enter" && cursor) {
      e.preventDefault();
      onSelect(cellSelection(navRows[cur.row]!.sample, columns[cur.col]!));
    }
  };

  const onCellClick = (nav: number, ci: number, sample: string, col: MatrixColumn) => {
    moveCursor(nav, ci);
    scrollCursorIntoView(nav, ci);
    onSelect(cellSelection(sample, col));
  };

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

  /** Sort by a column (the header arrow / shift-click); the header click itself only inspects. */
  const sortByColumn = (col: MatrixColumn) => {
    const key: MatrixSortKey = `col:${col.key}`;
    setSort((s) => (s.key === key ? { key, desc: !s.desc } : { key, desc: false }));
  };

  const nCohortRows = model.sections.filter((s) => s.kind !== "controls").reduce((n, s) => n + s.rows.length, 0);
  const sortColumn = sort.key.startsWith("col:") ? baseColumns.find((c) => c.key === sort.key.slice(4)) : undefined;
  const showCompositeLegend = mp.showComposites && columns.some((c) => c.kind === "profile");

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

  const clearFiltersBtn = props.onClearFilters && (
    <button type="button" className="btn ghost sm" onClick={props.onClearFilters}>
      Clear filters
    </button>
  );
  const showAllCodonsBtn = mp.keyMarkersOnly && showAllCodons && (
    <button type="button" className="btn sm" onClick={showAllCodons} title="Turn off View ▸ Key markers only">
      Show all codons
    </button>
  );

  if (columns.length === 0) {
    const discordantEmpty = baseColumns.length > 0 && discordantOnly;
    return (
      <div className="card empty-state" role="status">
        <h3>{discordantEmpty ? "No discordant markers" : "No markers to show"}</h3>
        <p>
          {discordantEmpty
            ? "No marker has calls that disagree across overlapping amplicons among the visible samples."
            : `No ${mp.keyMarkersOnly ? "key-marker " : ""}codons match the current gene filter and marker categories.`}
          {!discordantEmpty && mp.keyMarkersOnly && !showAllCodons && " Turn off View ▸ Key markers only to show every codon in scope."}
        </p>
        {(showAllCodonsBtn || clearFiltersBtn) && (
          <div style={{ display: "flex", gap: 8, justifyContent: "center", flexWrap: "wrap" }}>
            {!discordantEmpty && showAllCodonsBtn}
            {clearFiltersBtn}
          </div>
        )}
      </div>
    );
  }

  const colsMeta = columns.length === baseColumns.length ? `${columns.length} columns` : `${columns.length} of ${baseColumns.length} columns`;
  const totalSamples = cohort.scoped.size;
  const samplesMeta = filterToBrush ? `${nCohortRows} of ${totalSamples} samples (brushed)` : `${nCohortRows} samples`;

  return (
    <div className="res-matrix-wrap">
      <div className="res-matrix-bar">
        <label className="res-toolbar-label">
          Sort
          <select
            value={sort.key.startsWith("col:") ? "col" : sort.key}
            onChange={(e) => setSort({ key: e.target.value as MatrixSortKey, desc: e.target.value === "nonwt" })}
          >
            {SORT_OPTIONS.map(([k, label]) => (
              <option key={k} value={k}>
                {label}
              </option>
            ))}
            {sort.key.startsWith("col:") && <option value="col">Column {sortColumn ? columnLabel(sortColumn) : sort.key.slice(4).replace(":", " ")}</option>}
          </select>
        </label>
        <button type="button" className="btn ghost sm" onClick={() => setSort((s) => ({ ...s, desc: !s.desc }))} title="Reverse sort order">
          {sort.desc ? "↓ desc" : "↑ asc"}
        </button>
        <span className="res-matrix-meta">
          {samplesMeta} × {colsMeta}
        </span>
        {cohort.brushSize > 0 && (
          <span className="res-matrix-brush">
            <span className="pill brand">
              <Users size={11} /> {cohort.brushSize} brushed
            </span>
            <label className="res-toolbar-label" title="Off: show every cohort sample, with brushed rows highlighted, so the brush can be edited">
              <input type="checkbox" checked={brushedOnly} onChange={(e) => setBrushedOnly(e.target.checked)} /> Brushed only
            </label>
            <button type="button" className="btn ghost sm" onClick={() => props.onBrushSamples([], "push")} title="Clear brush">
              <X size={12} /> Clear
            </button>
          </span>
        )}
        <span style={{ marginLeft: "auto", position: "relative", display: "inline-flex" }}>
          <button
            type="button"
            className="btn ghost sm"
            title={MATRIX_HELP}
            aria-label="Matrix help"
            aria-expanded={helpOpen}
            onClick={() => setHelpOpen((v) => !v)}
            onBlur={() => setHelpOpen(false)}
          >
            <CircleHelp size={13} />
          </button>
          {helpOpen && (
            <span
              role="tooltip"
              style={{
                position: "absolute",
                top: "calc(100% + 4px)",
                right: 0,
                zIndex: 10,
                width: 280,
                padding: "8px 10px",
                background: "var(--bg-card)",
                border: "1px solid var(--bd)",
                borderRadius: 6,
                boxShadow: "var(--shadow-lg)",
                fontSize: 11.5,
                lineHeight: 1.45,
                color: "var(--fg-2)",
                whiteSpace: "normal",
              }}
            >
              {MATRIX_HELP}
            </span>
          )}
        </span>
      </div>

      <div className="res-matrix-legend" aria-label="Genotype legend">
        <LegendItem label="WT">
          <GenotypeCell size="sm" state="wt" glyph="·" />
        </LegendItem>
        <LegendItem label="Mutant">
          <GenotypeCell size="sm" state="mut" glyph="T" />
        </LegendItem>
        <LegendItem label="Mixed">
          <GenotypeCell size="sm" state="mixed" glyph="K/T" />
        </LegendItem>
        <LegendItem label="Other">
          <GenotypeCell size="sm" state="other" glyph="N" />
        </LegendItem>
        <LegendItem label="No call">
          <GenotypeCell size="sm" state="nocall" />
        </LegendItem>
        <LegendItem label="Uncallable (fs)">
          <GenotypeCell size="sm" state="uncallable" glyph="fs" />
        </LegendItem>
        <LegendItem label="Discordant">
          <GenotypeCell size="sm" state="wt" glyph="·" discordant title={`Corner tick: ${DISCORDANT_NOTE}`} />
        </LegendItem>
        {showCompositeLegend && (
          <>
            <LegendItem label="Confirmed">
              <GenotypeCell size="sm" state="confirmed" glyph="✓" />
            </LegendItem>
            <LegendItem label="Possible">
              <GenotypeCell size="sm" state="possible" glyph="?" />
            </LegendItem>
            <LegendItem label="WT profile">
              <GenotypeCell size="sm" state="confirmed-wt" glyph="✓" />
            </LegendItem>
          </>
        )}
      </div>

      <div
        ref={scrollRef}
        className="res-matrix"
        role="grid"
        aria-label="Sample by marker genotype matrix"
        aria-rowcount={navRows.length}
        aria-colcount={columns.length}
        tabIndex={cursor && items.findIndex((it) => it.kind === "row" && it.nav === cursor.row) >= r0 && cursor.col >= c0 && cursor.col < c1 ? -1 : 0}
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
                      <span className="res-matrix-gene-label" style={{ left: leftWidth + 4 }}>
                        {g.label}
                      </span>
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
                const sel = resSelectionsMatch(selection, columnSelection(col)) || selCol?.key === col.key;
                const full = col.kind === "marker" ? `${col.gene} ${col.sensitiveAa}${col.aaPosition}` : col.label;
                const wt = isWtComposite(col);
                const sortLabel = sorted ? (sort.desc ? "sorted descending; click to sort ascending" : "sorted ascending; click to sort descending") : "click to sort";
                return (
                  <span
                    key={col.key}
                    role="columnheader"
                    aria-sort={sorted ? (sort.desc ? "descending" : "ascending") : undefined}
                    style={{ width: CELL_WIDTH, flexShrink: 0, alignSelf: "stretch", display: "flex", flexDirection: "column" }}
                  >
                    <button
                      type="button"
                      className="res-matrix-colsort"
                      title={`Sort by ${full} · ${sortLabel}`}
                      aria-label={`Sort by ${full}`}
                      onClick={() => sortByColumn(col)}
                      style={{
                        height: SORT_STRIP,
                        flexShrink: 0,
                        padding: 0,
                        border: "none",
                        background: "none",
                        cursor: "pointer",
                        fontSize: 9,
                        lineHeight: `${SORT_STRIP}px`,
                        color: sorted ? "var(--brand)" : "var(--fg-3)",
                        opacity: sorted ? 1 : 0.6,
                      }}
                    >
                      {sorted ? (sort.desc ? "↓" : "↑") : "↕"}
                    </button>
                    <button
                      type="button"
                      className={`res-matrix-colhead ${col.kind} ${col.kind === "profile" ? "composite" : ""} ${wt ? "confirmed-wt" : ""} ${sel ? "selected" : ""}`}
                      style={{ width: CELL_WIDTH, flex: "1 1 auto", minHeight: 0, ...(wt ? { color: "var(--geno-other)" } : {}) }}
                      title={`${full} · click to inspect, shift-click to sort`}
                      aria-pressed={sel}
                      onClick={(e) => (e.shiftKey ? sortByColumn(col) : onSelect(columnSelection(col)))}
                    >
                      <span style={{ maxHeight: 54 - SORT_STRIP - 5 }}>{col.kind === "marker" ? col.aaPosition : compositeShortLabel(col)}</span>
                    </button>
                  </span>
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
                    const title = cellTitle(row.sample, cell);
                    return (
                      <span key={cell.column.key} className={`res-matrix-cell ${isCursor ? "cursor" : ""}`} style={{ width: CELL_WIDTH }} role="gridcell">
                        {cell.blank ? (
                          <button
                            type="button"
                            className="res-matrix-blank"
                            tabIndex={isCursor ? 0 : -1}
                            title={title}
                            aria-label={title}
                            onClick={() => onCellClick(item.nav, ci, row.sample, cell.column)}
                          />
                        ) : (
                          <GenotypeCell
                            state={cell.glyph.state}
                            glyph={cell.glyph.glyph}
                            mismatch={cell.mismatch}
                            discordant={cell.discordant}
                            isWildTypeComposite={isWtComposite(cell.column)}
                            selected={sel}
                            title={title}
                            tabIndex={isCursor ? 0 : -1}
                            onClick={() => onCellClick(item.nav, ci, row.sample, cell.column)}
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
              {model.queryMatched === "none" && query ? `No samples or markers match "${query}".` : `No samples match${query ? ` "${query}"` : ""}.`}{" "}
              {!mp.showExcluded && cohort.excluded.fail + cohort.excluded.warn > 0 && "QC-excluded samples are hidden (View ▸ Show excluded samples)."}
              {(clearFiltersBtn || (model.queryMatched === "none" && showAllCodonsBtn)) && (
                <span style={{ display: "inline-flex", gap: 8, marginLeft: 8, verticalAlign: "middle" }}>
                  {model.queryMatched === "none" && showAllCodonsBtn}
                  {clearFiltersBtn}
                </span>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

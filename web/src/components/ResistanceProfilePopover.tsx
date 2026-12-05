/**
 * Live Resistance Calling profile popover (opened from the Trust bar's Calling chip, Cohort and
 * prevalence-convention segments). Positioned `fixed` and clamped to the viewport (clear of the sidebar).
 *
 * Every edit lands in a working copy (default scope) or the run's pinned snapshot (run scope);
 * saved profiles change only through Save / Save as new. Calling edits re-project through the warm
 * query worker (debounced in `useResistanceBundle`); aggregation edits recompute instantly.
 */
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { Copy, ExternalLink, MoreHorizontal, Pencil, Pin, Plus, RotateCcw, Save, Star, Trash2 } from "lucide-react";
import { NullableNumericInput, NumericInput } from "./NumericInput";
import { KNOWN_CALLER_FLAGS } from "../lib/exportProfiles";
import {
  BUILTIN_RESISTANCE_PROFILES,
  getAllResistanceProfiles,
  runsPinnedToProfile,
  type CallerFlag,
  type CohortScope,
  type MarkerCategory,
  type MixedConvention,
  type OverlapResolution,
  type ResistanceFilterSettings,
  type ResistanceProfileStore,
  type ResistanceScopeRef,
  type ResolvedResistance,
} from "../lib/resistanceProfiles";

/** App-level store handlers (`App.tsx`), passed down as one object. Each persists and notifies. */
export interface ResistanceProfileActions {
  select(ref: ResistanceScopeRef, profileId: string): void;
  change(ref: ResistanceScopeRef, patch: Partial<ResistanceFilterSettings>): void;
  save(ref: ResistanceScopeRef): void;
  saveAsNew(ref: ResistanceScopeRef, name: string, settings?: ResistanceFilterSettings): void;
  rename(profileId: string, name: string): void;
  duplicate(ref: ResistanceScopeRef, profileId: string): void;
  /** Makes a profile the default; with `runId`, also removes that run's pin. */
  setDefault(profileId: string, runId?: string | null): void;
  remove(profileId: string): void;
  reset(ref: ResistanceScopeRef): void;
  clearRunOverride(runId: string): void;
}

export interface ResistanceLiveCounts {
  cohort: Record<CohortScope, number>;
  /** Codons per marker category in the projected bundle. */
  categories: Record<MarkerCategory, number>;
}

export interface ResistanceProfilePopoverProps {
  store: ResistanceProfileStore;
  resolved: ResolvedResistance;
  runId: string;
  actions: ResistanceProfileActions;
  counts: ResistanceLiveCounts;
  reprojecting: boolean;
  projectionMs: number | null;
  /** Scroll to a section on open (the Trust bar Cohort / prevalence-convention segments). */
  focusSection?: "cohort" | "convention" | null;
  /** Active QC profile name; cohort membership depends on it. */
  qcProfileName?: string;
  align?: "left" | "right";
  onOpenExportStudio?: () => void;
  onClose: () => void;
}

const FLAG_LABELS: Record<CallerFlag, string> = {
  chimera: "chimera",
  cross_talk: "cross_talk",
  stutter: "stutter",
  low_confidence: "low_confidence",
  damage: "damage",
  single_read_site: "single_read_site",
  matches_plate_sample: "matches_plate_sample",
};

const OVERLAP_OPTIONS: Array<[OverlapResolution, string]> = [
  ["sum_reads", "Sum reads"],
  ["equal_target_weight", "Equal target weight"],
  ["max_depth_target", "Deepest target"],
];
const COHORT_OPTIONS: Array<[CohortScope, string]> = [
  ["passing_clinical", "QC-passing clinical"],
  ["pass_warn_clinical", "+ warn"],
  ["all_clinical", "All clinical"],
];
const MIXED_OPTIONS: Array<[MixedConvention, string]> = [
  ["carrier", "Carrier (pure + mixed)"],
  ["pure_only", "Pure only"],
  ["exclude_mixed", "Exclude mixed"],
];
const CATEGORY_OPTIONS: Array<[MarkerCategory, string]> = [
  ["drug_resistance", "Drug resistance"],
  ["vaccine_antigen", "Vaccine antigen"],
  ["background", "Background"],
];

type HelpKey =
  | "minReads"
  | "minSharePct"
  | "minLocusReads"
  | "dropFlags"
  | "keepJunction"
  | "overlapResolution"
  | "upstreamFsHandling"
  | "discordanceAction"
  | "wsafDivergenceWarn"
  | "pigeonholeMinCis"
  | "profileDenominator"
  | "cohortScope"
  | "mixedConvention"
  | "categories";

const HELP: Record<HelpKey, string> = {
  minReads: "Reads an amino acid needs at one amplicon to count at a codon. Applied per target before overlapping targets combine.",
  minSharePct:
    "Within-sample share an amino acid needs to count. Below 2%, index hopping and PCR error dominate. Above 50% no sample can be called Mixed.",
  minLocusReads: "Surviving reads a sample × codon needs before it counts as genotyped. Below this the codon is NO_CALL (low_depth).",
  dropFlags: "Reads carrying these caller flags are removed before calling. Stutter reads are length artefacts that create spurious indel / frameshift codons.",
  keepJunction: "Admit reads whose alignment status is `junction` (spanning an exon boundary).",
  overlapResolution:
    "When two amplicons cover one codon (for example crt 72–76 on R1.2 and R2.1), sum their reads, average per-target shares so a deep target can't drown a shallow one, or use only the deepest target.",
  upstreamFsHandling: "Haplotypes with an in-exon frameshift upstream of the codon: count as ARTEFACT, as NO_CALL, or keep the call and flag it.",
  discordanceAction: "Overlapping targets that disagree on the allele set: keep the pooled call and flag it, or call NO_CALL (strict reporting).",
  wsafDivergenceWarn: "Flag `wsaf_divergent` when overlapping targets agree on alleles but their WSAFs differ by more than this.",
  pigeonholeMinCis:
    "Multi-locus profiles: confirm a polyclonal sample when the pigeonhole lower bound of the cis frequency reaches this. Leave blank to require ≤1 mixed unit.",
  profileDenominator: "Multi-locus prevalence denominator: completely genotyped samples only (default, unbiased), or every resolved sample.",
  cohortScope: "Which clinical samples form prevalence denominators under the active QC profile. Controls never do; see Novel & Controls.",
  mixedConvention: "Carrier: (Pure + Mixed) / Genotyped. Pure only: Pure / Genotyped. Exclude mixed: Pure / single-allele samples.",
  categories: "Marker categories shown and exported. csp epitopes are vaccine antigens; mdr2 scan codons and unvalidated k13 filler are background.",
};

export function pinnedProfileDeleteNote(pinnedCount: number): string {
  return pinnedCount > 0 ? ` ${pinnedCount} pinned run${pinnedCount === 1 ? " keeps" : "s keep"} a snapshot.` : "";
}

function NumField({
  label,
  value,
  unit,
  min,
  max,
  step = 1,
  help,
  onHover,
  onChange,
}: {
  label: string;
  value: number;
  unit?: string;
  min?: number;
  max?: number;
  step?: number;
  help: HelpKey;
  onHover: (k: HelpKey | null) => void;
  onChange: (n: number) => void;
}) {
  return (
    <label className="qc-num-field" onMouseEnter={() => onHover(help)} onFocus={() => onHover(help)}>
      <span className="qc-num-label">{label}</span>
      <div className="qc-num-input-wrap">
        <NumericInput
          value={value}
          min={min}
          max={max}
          step={step}
          onChange={onChange}
        />
        {unit && <span className="qc-unit">{unit}</span>}
      </div>
    </label>
  );
}

function OptionalNumField({
  label,
  value,
  unit,
  min,
  max,
  step = 1,
  help,
  onHover,
  onChange,
}: {
  label: string;
  value: number | null;
  unit?: string;
  min?: number;
  max?: number;
  step?: number;
  help: HelpKey;
  onHover: (k: HelpKey | null) => void;
  onChange: (n: number | null) => void;
}) {
  return (
    <label className="qc-num-field" onMouseEnter={() => onHover(help)} onFocus={() => onHover(help)}>
      <span className="qc-num-label">{label}</span>
      <div className="qc-num-input-wrap">
        <NullableNumericInput
          value={value}
          min={min}
          max={max}
          step={step}
          onChange={onChange}
        />
        {unit && <span className="qc-unit">{unit}</span>}
      </div>
    </label>
  );
}

export function ResistanceProfilePopover({
  store,
  resolved,
  runId,
  actions,
  counts,
  reprojecting,
  projectionMs,
  focusSection,
  qcProfileName,
  align = "left",
  onOpenExportStudio,
  onClose,
}: ResistanceProfilePopoverProps) {
  const [hovered, setHovered] = useState<HelpKey | null>(null);
  const [naming, setNaming] = useState<null | { mode: "new" | "rename"; value: string }>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const cohortRef = useRef<HTMLDivElement>(null);
  const conventionRef = useRef<HTMLDivElement>(null);
  const menuAnchorRef = useRef<HTMLDivElement>(null);
  const menuOpenRef = useRef(menuOpen);
  menuOpenRef.current = menuOpen;
  const [placement, setPlacement] = useState<{ left: number; top: number; width: number; maxHeight: number } | null>(null);

  const ref: ResistanceScopeRef = resolved.scope === "run" ? { scope: "run", runId } : { scope: "default" };
  const s = resolved.settings;
  const profile = resolved.profile;
  const isCustom = !profile.builtIn && !resolved.orphaned;
  const profiles = getAllResistanceProfiles(store);
  const customs = profiles.filter((p) => !p.builtIn);
  const change = (patch: Partial<ResistanceFilterSettings>) => actions.change(ref, patch);

  // Viewport clamping: place against the anchor with `position: fixed`, never under the sidebar,
  // past the right edge or below the viewport (flips above the anchor when there is more room).
  useLayoutEffect(() => {
    if (typeof window === "undefined") return;
    const place = (e?: Event) => {
      const el = rootRef.current;
      const anchor = el?.parentElement;
      if (!el || !anchor) return;
      if (e && e.target instanceof Node && el.contains(e.target)) return;
      const a = anchor.getBoundingClientRect();
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const margin = 8;
      const sidebar = document.querySelector(".sidebar");
      const sb = sidebar?.getBoundingClientRect();
      const minLeft = sb && sb.width > 0 && sb.right > 0 && sb.right < vw / 2 ? sb.right + margin : margin;
      const width = Math.max(240, Math.min(480, vw - minLeft - margin));
      const rawLeft = align === "right" ? a.right - width : a.left;
      const left = Math.max(Math.min(minLeft, vw - margin - width), Math.min(rawLeft, vw - margin - width));
      const below = vh - a.bottom - margin - 4;
      const above = a.top - margin - 4;
      const desired = Math.min(760, vh * 0.78);
      let top: number;
      let maxHeight: number;
      if (below >= Math.min(desired, 320) || below >= above) {
        top = a.bottom + 4;
        maxHeight = Math.max(160, Math.min(desired, below));
      } else {
        maxHeight = Math.min(desired, above);
        top = Math.max(margin, a.top - 4 - Math.min(el.scrollHeight, maxHeight));
      }
      setPlacement((prev) =>
        prev && prev.left === left && prev.top === top && prev.width === width && prev.maxHeight === maxHeight
          ? prev
          : { left, top, width, maxHeight }
      );
    };
    place();
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [align]);

  useEffect(() => {
    const target = focusSection === "cohort" ? cohortRef.current : focusSection === "convention" ? conventionRef.current : null;
    if (target && typeof target.scrollIntoView === "function") target.scrollIntoView({ block: "start", behavior: "smooth" });
  }, [focusSection]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      // Escape closes the inner `…` menu first, then the popover.
      if (menuOpenRef.current) {
        e.preventDefault();
        setMenuOpen(false);
        return;
      }
      e.preventDefault();
      onClose();
    };
    const onDown = (e: MouseEvent) => {
      if (menuOpenRef.current && !menuAnchorRef.current?.contains(e.target as Node)) setMenuOpen(false);
      const anchor = rootRef.current?.parentElement;
      if (anchor && !anchor.contains(e.target as Node)) onClose();
    };
    document.addEventListener("keydown", onKey);
    document.addEventListener("mousedown", onDown);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("mousedown", onDown);
    };
  }, [onClose]);

  const submitName = () => {
    if (!naming) return;
    const name = naming.value.trim();
    if (!name) return;
    if (naming.mode === "new") actions.saveAsNew(ref, name);
    else actions.rename(profile.id, name);
    setNaming(null);
  };

  const handleDelete = () => {
    setMenuOpen(false);
    const pinned = runsPinnedToProfile(store, profile.id).length;
    const note = pinnedProfileDeleteNote(pinned);
    if (window.confirm(`Delete resistance profile "${profile.name}"?${note}`)) actions.remove(profile.id);
  };

  const toggleFlag = (f: CallerFlag) => {
    const next = s.dropFlags.includes(f) ? s.dropFlags.filter((x) => x !== f) : [...s.dropFlags, f];
    change({ dropFlags: next });
  };
  const toggleCategory = (c: MarkerCategory) => {
    const has = s.categories.includes(c);
    if (has && s.categories.length === 1) return; // at least one category
    change({ categories: has ? s.categories.filter((x) => x !== c) : [...s.categories, c] });
  };

  const live = reprojecting ? "Re-projecting…" : projectionMs !== null ? `Live · ${Math.round(projectionMs)} ms` : "Live";
  const isDefault = store.defaultProfileId === profile.id && resolved.scope === "default";
  const showDefaultStar = resolved.scope === "default";
  const modifiedBuiltInGlobal = resolved.modified && profile.builtIn && !resolved.orphaned && resolved.scope === "default";
  const style: CSSProperties | undefined = placement
    ? { left: placement.left, top: placement.top, width: placement.width, maxWidth: placement.width, maxHeight: placement.maxHeight }
    : undefined;

  return (
    <div
      ref={rootRef}
      className={`popover qc-thresh-popover res-profile-popover ${align === "right" ? "align-right" : ""} ${placement ? "fixed" : ""}`}
      style={style}
      role="dialog"
      aria-label="Calling profile"
      onMouseLeave={() => setHovered(null)}
    >
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
        <div style={{ fontWeight: 600, fontSize: 13 }}>Calling profile</div>
        <span style={{ fontSize: 11, color: "var(--fg-3)" }} aria-live="polite">
          {live}
        </span>
      </div>

      <div style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 12 }}>
        <span style={{ color: "var(--fg-2)" }}>Apply to:</span>
        <div className="seg sm" role="group" aria-label="Profile scope">
          <button
            type="button"
            className={resolved.scope === "default" ? "active" : ""}
            aria-pressed={resolved.scope === "default"}
            onClick={() => resolved.scope === "run" && actions.clearRunOverride(runId)}
          >
            All runs
          </button>
          <button
            type="button"
            className={resolved.scope === "run" ? "active" : ""}
            aria-pressed={resolved.scope === "run"}
            onClick={() => resolved.scope === "default" && actions.change({ scope: "run", runId }, {})}
          >
            <Pin size={11} /> This run only
          </button>
        </div>
      </div>

      <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
        <select
          aria-label="Active resistance profile"
          value={resolved.orphaned ? "__orphan__" : profile.id}
          onChange={(e) => actions.select(ref, e.target.value)}
          style={{ flex: 1, minWidth: 0, padding: "5px 8px", fontSize: 12.5 }}
        >
          {resolved.orphaned && <option value="__orphan__">{profile.name} (deleted · snapshot)</option>}
          <optgroup label="Built-in Presets">
            {BUILTIN_RESISTANCE_PROFILES.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
                {showDefaultStar && p.id === store.defaultProfileId ? " ★" : ""}
                {p.id === profile.id && resolved.modified ? " (modified)" : ""}
              </option>
            ))}
          </optgroup>
          {customs.length > 0 && (
            <optgroup label="Saved Profiles">
              {customs.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                  {showDefaultStar && p.id === store.defaultProfileId ? " ★" : ""}
                  {p.id === profile.id && resolved.modified ? " (modified)" : ""}
                </option>
              ))}
            </optgroup>
          )}
        </select>
        <button
          type="button"
          className="btn sm"
          title="Save the current settings as a new profile"
          onClick={() => setNaming({ mode: "new", value: `${profile.name} custom` })}
        >
          <Plus size={12} /> Save as
        </button>
        {resolved.modified && isCustom && (
          <button type="button" className="btn primary sm" title={`Write these settings into "${profile.name}"`} onClick={() => actions.save(ref)}>
            <Save size={12} /> Save
          </button>
        )}
        {resolved.modified && !resolved.orphaned && (
          <button type="button" className="btn ghost sm" title="Discard unsaved edits" aria-label="Reset" onClick={() => actions.reset(ref)}>
            <RotateCcw size={12} />
          </button>
        )}
        <div className="res-pop-anchor" ref={menuAnchorRef}>
          <button type="button" className="btn ghost sm" aria-label="More profile actions" aria-expanded={menuOpen} onClick={() => setMenuOpen((o) => !o)}>
            <MoreHorizontal size={13} />
          </button>
          {menuOpen && (
            <div className="res-menu" role="menu">
              <button
                type="button"
                role="menuitem"
                disabled={!isCustom}
                onClick={() => {
                  setMenuOpen(false);
                  setNaming({ mode: "rename", value: profile.name });
                }}
              >
                <Pencil size={12} /> Rename
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setMenuOpen(false);
                  actions.duplicate(ref, profile.id);
                }}
              >
                <Copy size={12} /> Duplicate
              </button>
              <button
                type="button"
                role="menuitem"
                disabled={isDefault || resolved.orphaned}
                onClick={() => {
                  setMenuOpen(false);
                  actions.setDefault(profile.id, resolved.scope === "run" ? runId : null);
                }}
              >
                <Star size={12} /> Set as default
              </button>
              <div className="res-menu-sep" />
              <button type="button" role="menuitem" disabled={!isCustom} onClick={handleDelete}>
                <Trash2 size={12} /> Delete
              </button>
            </div>
          )}
        </div>
      </div>

      {naming && (
        <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
          <input
            type="text"
            aria-label={naming.mode === "new" ? "New profile name" : "Profile name"}
            value={naming.value}
            autoFocus
            onChange={(e) => setNaming({ ...naming, value: e.target.value })}
            onKeyDown={(e) => {
              if (e.key === "Enter") submitName();
              if (e.key === "Escape") {
                e.preventDefault();
                e.stopPropagation();
                e.nativeEvent.stopPropagation();
                setNaming(null);
              }
            }}
            style={{ flex: 1, padding: "5px 8px", fontSize: 12 }}
          />
          <button type="button" className="btn primary sm" disabled={!naming.value.trim()} onClick={submitName}>
            {naming.mode === "new" ? "Save" : "Rename"}
          </button>
          <button type="button" className="btn ghost sm" onClick={() => setNaming(null)}>
            Cancel
          </button>
        </div>
      )}

      {modifiedBuiltInGlobal && !naming && (
        <div className="alert-banner warn" role="status" style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 12, padding: "6px 9px" }}>
          <span style={{ flex: 1 }}>Modified — changes apply to all unpinned runs</span>
          <button type="button" className="btn sm" onClick={() => setNaming({ mode: "new", value: `${profile.name} custom` })}>
            Save as…
          </button>
          <button type="button" className="btn ghost sm" onClick={() => actions.reset(ref)}>
            Discard
          </button>
        </div>
      )}

      {profile.description && !naming && !resolved.modified && <div style={{ fontSize: 11.5, color: "var(--fg-2)", marginTop: -4 }}>{profile.description}</div>}

      <div className="qc-thresh-sections">
        <div className="qc-thresh-group">
          <div className="qc-thresh-group-title">Read support</div>
          <div className="qc-thresh-grid">
            <NumField label="Min AA reads ≥" value={s.minReads} min={0} help="minReads" onHover={setHovered} onChange={(minReads) => change({ minReads })} />
            <NumField
              label="Min share ≥"
              value={s.minSharePct}
              unit="%"
              min={0}
              max={50}
              step={0.1}
              help="minSharePct"
              onHover={setHovered}
              onChange={(minSharePct) => change({ minSharePct })}
            />
            <NumField
              label="Codon reads ≥"
              value={s.minLocusReads}
              min={0}
              help="minLocusReads"
              onHover={setHovered}
              onChange={(minLocusReads) => change({ minLocusReads })}
            />
          </div>
        </div>

        <div className="qc-thresh-group" onMouseEnter={() => setHovered("dropFlags")}>
          <div className="qc-thresh-group-title">Artifact filters</div>
          <div className="res-radio-row">
            {KNOWN_CALLER_FLAGS.map((f) => (
              <label key={f}>
                <input type="checkbox" checked={s.dropFlags.includes(f)} onChange={() => toggleFlag(f)} /> {FLAG_LABELS[f]}
              </label>
            ))}
          </div>
          <div className="res-radio-row" onMouseEnter={() => setHovered("keepJunction")}>
            <label>
              <input type="checkbox" checked={s.keepJunction} onChange={(e) => change({ keepJunction: e.target.checked })} /> Keep junction
              alignments
            </label>
          </div>
        </div>

        <div className="qc-thresh-group" onMouseEnter={() => setHovered("overlapResolution")}>
          <div className="qc-thresh-group-title">Overlapping targets</div>
          <div className="res-radio-row" role="radiogroup" aria-label="Overlap resolution">
            {OVERLAP_OPTIONS.map(([v, label]) => (
              <label key={v}>
                <input type="radio" name="res-overlap" checked={s.overlapResolution === v} onChange={() => change({ overlapResolution: v })} /> {label}
              </label>
            ))}
          </div>
          <div className="qc-thresh-grid" style={{ marginTop: 6 }}>
            <label className="qc-num-field" onMouseEnter={() => setHovered("upstreamFsHandling")}>
              <span className="qc-num-label">Upstream frameshift</span>
              <select
                value={s.upstreamFsHandling}
                onChange={(e) => change({ upstreamFsHandling: e.target.value as ResistanceFilterSettings["upstreamFsHandling"] })}
              >
                <option value="artefact">Artefact</option>
                <option value="no_call">No call</option>
                <option value="flag">Flag only</option>
              </select>
            </label>
            <label className="qc-num-field" onMouseEnter={() => setHovered("discordanceAction")}>
              <span className="qc-num-label">Discordant targets</span>
              <select
                value={s.discordanceAction}
                onChange={(e) => change({ discordanceAction: e.target.value as ResistanceFilterSettings["discordanceAction"] })}
              >
                <option value="flag">Flag</option>
                <option value="no_call">No call</option>
              </select>
            </label>
            <OptionalNumField
              label="WSAF divergence >"
              value={s.wsafDivergenceWarn}
              min={0}
              max={1}
              step={0.05}
              help="wsafDivergenceWarn"
              onHover={setHovered}
              onChange={(n) => change({ wsafDivergenceWarn: n })}
            />
          </div>
        </div>

        <div className="qc-thresh-group" onMouseEnter={() => setHovered("pigeonholeMinCis")}>
          <div className="qc-thresh-group-title">Multi-locus phasing</div>
          <div className="qc-thresh-grid">
            <OptionalNumField
              label="Pigeonhole cis ≥"
              value={s.pigeonholeMinCis}
              min={0}
              max={1}
              step={0.05}
              help="pigeonholeMinCis"
              onHover={setHovered}
              onChange={(n) => change({ pigeonholeMinCis: n })}
            />
            <label className="qc-num-field" onMouseEnter={() => setHovered("profileDenominator")}>
              <span className="qc-num-label">Denominator</span>
              <select
                value={s.profileDenominator}
                onChange={(e) => change({ profileDenominator: e.target.value as ResistanceFilterSettings["profileDenominator"] })}
              >
                <option value="complete_only">Complete only</option>
                <option value="all_resolved">All resolved</option>
              </select>
            </label>
          </div>
        </div>

        <div className="qc-thresh-group" ref={cohortRef} onMouseEnter={() => setHovered("cohortScope")}>
          <div className="qc-thresh-group-title">Cohort</div>
          {qcProfileName && (
            <div style={{ fontSize: 11, color: "var(--fg-3)", marginTop: -2, marginBottom: 4 }}>under QC profile "{qcProfileName}"</div>
          )}
          <div className="res-radio-row" role="radiogroup" aria-label="Cohort scope">
            {COHORT_OPTIONS.map(([v, label]) => (
              <label key={v}>
                <input type="radio" name="res-cohort" checked={s.cohortScope === v} onChange={() => change({ cohortScope: v })} /> {label}
                <span className="meta">({counts.cohort[v]})</span>
              </label>
            ))}
          </div>
        </div>

        <div className="qc-thresh-group" ref={conventionRef} onMouseEnter={() => setHovered("mixedConvention")}>
          <div className="qc-thresh-group-title">Prevalence convention</div>
          <div className="res-radio-row" role="radiogroup" aria-label="Prevalence convention">
            {MIXED_OPTIONS.map(([v, label]) => (
              <label key={v}>
                <input type="radio" name="res-mixed" checked={s.mixedConvention === v} onChange={() => change({ mixedConvention: v })} /> {label}
              </label>
            ))}
          </div>
        </div>

        <div className="qc-thresh-group" onMouseEnter={() => setHovered("categories")}>
          <div className="qc-thresh-group-title">Marker categories</div>
          <div className="res-radio-row">
            {CATEGORY_OPTIONS.map(([v, label]) => {
              const lastOne = s.categories.length === 1 && s.categories.includes(v);
              return (
                <label key={v} title={lastOne ? "At least one category must stay enabled" : undefined}>
                  <input type="checkbox" checked={s.categories.includes(v)} disabled={lastOne} onChange={() => toggleCategory(v)} /> {label}
                  <span className="meta">({counts.categories[v]})</span>
                </label>
              );
            })}
          </div>
          {s.categories.length === 1 && (
            <div style={{ fontSize: 11, color: "var(--fg-3)", marginTop: 4 }}>At least one category must stay enabled</div>
          )}
        </div>
      </div>

      <div className="qc-thresh-help">{hovered ? HELP[hovered] : "Hover a setting for an explanation."}</div>

      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", fontSize: 11.5, color: "var(--fg-2)" }}>
        <span>
          Fingerprint <code className="mono">{resolved.fingerprint}</code>
        </span>
        {onOpenExportStudio && (
          <button type="button" className="link-btn" onClick={onOpenExportStudio}>
            Open in Export Studio <ExternalLink size={11} />
          </button>
        )}
      </div>
    </div>
  );
}

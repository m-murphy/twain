import { useEffect, useMemo, useState } from "react";
import { ArrowRight, Check, ChevronDown, ChevronRight, ChevronUp, Copy, X } from "lucide-react";
import {
  classifyRerunAction,
  hasMeaningfulGenomes,
  type ParsedCallEntry,
} from "../lib/qc";
import {
  sharedIndexLabel,
  type AnnotatedContamSource,
  type PlateMatch,
} from "../lib/qcIndexContext";
import { DEFAULT_QC_THRESHOLDS, type QcThresholds } from "../lib/qcThresholds";
import { shortSampleName, type SampleDisplayMap } from "../lib/sampleNames";
import { formatBytes } from "../lib/format";
import { INPUT_PROVIDER_LABELS } from "../lib/inputSources";
import type { SampleIndexInfo } from "../lib/indexContext";
import type { InputSourceLink } from "../lib/remote/resolver";
import { readRunOutputText } from "../storage/opfs";
import type { InputSourceRecord, LocusQcRow, RunRecord, SampleQcRow, SampleRole } from "../types";
import type { SampleResistanceSummary, TargetCodon } from "../lib/resistance/matrix";
import { ResistanceCodonsLine, SampleResistanceCard } from "./resistance/CellSampleInspectors";
import { sampleStatusPill } from "./PlateQcCard";
import { InspectSampleButton } from "./InspectSampleButton";
import { SampleIndexNote } from "./SampleIndexNote";

const FLAG_ABBREV: Record<string, string> = {
  cross_talk: "XT",
  chimera: "CH",
  stutter: "ST",
  matches_plate_sample: "PM",
  neg_control: "NC",
  low_confidence: "LC",
  single_read_site: "SR",
  damage: "DAM",
};

function shortFlagCode(flag: string): string {
  return FLAG_ABBREV[flag] ?? flag.slice(0, 3).toUpperCase();
}

function isMinorOrFlagged(c: ParsedCallEntry): boolean {
  if (c.flags.length > 0) return true;
  if (c.log10Tail && c.log10Tail.toLowerCase() !== "major") return true;
  return c.share < 0.5;
}

interface SampleInspectorProps {
  sample: SampleQcRow;
  calls: ParsedCallEntry[] | null;
  loadingCalls: boolean;
  contamSources?: AnnotatedContamSource[];
  /** Best match among this sample's `matches_plate_sample` flags, with any shared index. */
  plateMatch?: PlateMatch | null;
  displayMap?: SampleDisplayMap;
  thresholds?: QcThresholds;
  positionLabel?: string; // e.g. "12 / 192"
  onPrev?: () => void;
  onNext?: () => void;
  onClose: () => void;
  onJumpToLocus: (locus: string) => void;
  onInspectSample?: (sample: string) => void;
  onChangeRole?: (sample: string, role: SampleRole) => void;
  /** Where this sample's FASTQs came from, when the run recorded it. */
  inputSource?: InputSourceRecord;
  /** Provider links for `inputSource` from its resolver plug-in. */
  inputSourceLinks?: InputSourceLink[];
  /** i7/i5 and shared-index partners from the sample sheet; omitted when the sample has no index. */
  indexInfo?: SampleIndexInfo;
  /** Where this sample's chemistry came from, e.g. "ENA instrument_model: Illumina NextSeq 500". */
  chemistrySource?: string;
  /** Compact resistance card; omitted when the run has no resistance markers. */
  resistance?: SampleResistanceSummary | "loading";
  /** `Open in Resistance ›`: the matrix with this sample selected. */
  onOpenResistance?: (sample: string) => void;
}

export function SampleInspector({
  sample,
  inputSource,
  inputSourceLinks = [],
  indexInfo,
  chemistrySource,
  calls,
  loadingCalls,
  contamSources = [],
  plateMatch = null,
  displayMap,
  thresholds = DEFAULT_QC_THRESHOLDS,
  positionLabel,
  onPrev,
  onNext,
  onClose,
  onJumpToLocus,
  onInspectSample,
  onChangeRole,
  resistance,
  onOpenResistance,
}: SampleInspectorProps) {
  const [callQuery, setCallQuery] = useState("");
  const [showMajors, setShowMajors] = useState(false);
  const [showAllMajors, setShowAllMajors] = useState(false);
  const [expandedSeqKey, setExpandedSeqKey] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    setCallQuery("");
    setShowMajors(false);
    setShowAllMajors(false);
    setExpandedSeqKey(null);
    setCopied(false);
  }, [sample.sample]);

  const badge = sampleStatusPill(sample);
  const mRate =
    sample.mergeRate ?? (sample.inputPairs > 0 ? sample.mergedPairs / sample.inputPairs : 0);
  const rerun = useMemo(() => classifyRerunAction(sample, thresholds), [sample, thresholds]);
  const displayName = shortSampleName(displayMap, sample.sample);
  const showGenomes = hasMeaningfulGenomes(sample);

  const { exceptionCalls, cleanMajorCalls, queryMatches } = useMemo(() => {
    if (!calls) {
      return { exceptionCalls: [], cleanMajorCalls: [], queryMatches: null as ParsedCallEntry[] | null };
    }
    const q = callQuery.trim().toLowerCase();
    if (q) {
      const matched = calls.filter(
        (c) =>
          c.locus.toLowerCase().includes(q) ||
          c.flagNames.some((f) => f.toLowerCase().includes(q) || shortFlagCode(f).toLowerCase().includes(q)) ||
          c.seq.toLowerCase().includes(q)
      );
      return { exceptionCalls: [], cleanMajorCalls: [], queryMatches: matched };
    }
    const exc: ParsedCallEntry[] = [];
    const maj: ParsedCallEntry[] = [];
    for (const c of calls) {
      if (isMinorOrFlagged(c)) exc.push(c);
      else maj.push(c);
    }
    exc.sort((a, b) => b.flags.length - a.flags.length || b.reads - a.reads);
    maj.sort((a, b) => b.reads - a.reads);
    return { exceptionCalls: exc, cleanMajorCalls: maj, queryMatches: null };
  }, [calls, callQuery]);

  const visibleMajors = showAllMajors ? cleanMajorCalls : cleanMajorCalls.slice(0, 60);

  const handleCopy = () => {
    void navigator.clipboard?.writeText(sample.sample);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1400);
  };

  const renderCallRow = (c: ParsedCallEntry, idx: number, prefix: string) => {
    const rowKey = `${prefix}-${c.locus}-${idx}`;
    const seqOpen = expandedSeqKey === rowKey;
    return (
      <tr
        key={rowKey}
        className="inspector-call-row"
        onClick={() => setExpandedSeqKey(seqOpen ? null : rowKey)}
        title="Click row to toggle haplotype sequence"
      >
        <td className="inspector-locus-cell">
          <div style={{ display: "flex", alignItems: "center", gap: 4, minWidth: 0 }}>
            <button
              type="button"
              className="inline-link inspector-locus-link"
              title={`Jump to ${c.locus} in Loci tab`}
              onClick={(e) => {
                e.stopPropagation();
                onJumpToLocus(c.locus);
              }}
            >
              {c.locus}
            </button>
          </div>
          {seqOpen && (
            <div className="inspector-seq-box" title={c.seq}>
              {c.seq} <span style={{ color: "var(--fg-3)" }}>({c.seq.length}bp)</span>
            </div>
          )}
        </td>
        <td className="num">{c.reads.toLocaleString()}</td>
        <td className="num">{(c.share * 100).toFixed(1)}%</td>
        <td
          className="num"
          title={`Evidence (log10 p): ${c.log10Tail || "—"} · Prior odds: ${Number.isFinite(c.log10Odds) ? c.log10Odds.toFixed(2) : "—"}`}
        >
          {c.log10Tail || "—"}
        </td>
        <td>
          {c.flags.length > 0 ? (
            <span className="flag-badges" title={c.flags.join("; ")}>
              {c.flagNames.slice(0, 2).map((fn) => (
                <span key={fn} className="flag-code">
                  {shortFlagCode(fn)}
                </span>
              ))}
              {c.flagNames.length > 2 && (
                <span className="flag-more">+{c.flagNames.length - 2}</span>
              )}
            </span>
          ) : (
            <span style={{ color: "var(--fg-3)" }}>—</span>
          )}
        </td>
      </tr>
    );
  };

  return (
    <aside className="inspector-pane" aria-label={`Details for sample ${sample.sample}`}>
      <div className="inspector-head">
        <div style={{ minWidth: 0, flex: 1 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
            <span className={`pill ${badge.cls}`}>{badge.label}</span>
            {sample.well && (
              <span className="mono" style={{ fontSize: 11.5, color: "var(--fg-2)" }}>
                {sample.plate ? `${sample.plate} · ` : ""}
                {sample.well}
              </span>
            )}
            {onChangeRole && (
              <select
                aria-label="Sample role"
                className="inspector-role-select"
                value={sample.role}
                onChange={(e) => onChangeRole(sample.sample, e.target.value as SampleRole)}
                title="Override detected sample role (Clinical / Neg Control / Pos Control)"
              >
                <option value="sample">Clinical</option>
                <option value="neg">Neg Control</option>
                <option value="pos">Pos Control</option>
              </select>
            )}
            {positionLabel && (
              <span className="mono" style={{ fontSize: 11, color: "var(--fg-3)", marginLeft: "auto" }}>
                {positionLabel}
              </span>
            )}
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 6, marginTop: 5, minWidth: 0 }}>
            <code
              className="inspector-title-id"
              title={sample.sample}
            >
              {displayName}
            </code>
            <button
              type="button"
              className="btn ghost sm"
              style={{ padding: 3, flexShrink: 0 }}
              title={`Copy full ID: ${sample.sample}`}
              aria-label="Copy sample ID"
              onClick={handleCopy}
            >
              {copied ? <Check size={12} style={{ color: "var(--ok)" }} /> : <Copy size={12} />}
            </button>
          </div>
          {displayName !== sample.sample && (
            <div className="inspector-full-id" title={sample.sample}>
              {sample.sample}
            </div>
          )}
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: 2, flexShrink: 0 }}>
          {onPrev && (
            <button
              type="button"
              className="btn ghost sm"
              style={{ padding: 4 }}
              title="Previous sample (↑ / k)"
              aria-label="Previous sample"
              onClick={onPrev}
            >
              <ChevronUp size={14} />
            </button>
          )}
          {onNext && (
            <button
              type="button"
              className="btn ghost sm"
              style={{ padding: 4 }}
              title="Next sample (↓ / j)"
              aria-label="Next sample"
              onClick={onNext}
            >
              <ChevronDown size={14} />
            </button>
          )}
          <button
            type="button"
            className="btn ghost sm"
            style={{ padding: 4 }}
            title="Close inspector (Esc)"
            aria-label="Close inspector"
            onClick={onClose}
          >
            <X size={14} />
          </button>
        </div>
      </div>

      <div className="inspector-body">
        {/* Status note + recommended action */}
        {(sample.statusReason || rerun) && (
          <div className="inspector-note">
            {rerun && (
              <div style={{ fontWeight: 600, color: "var(--fg)", marginBottom: 2 }}>
                Recommended: {rerun.label}
              </div>
            )}
            <div>{sample.statusReason}</div>
          </div>
        )}

        {/* Contamination source matching for contaminated negative controls */}
        {sample.status === "neg-fail" && contamSources.length > 0 && (
          <div className="inspector-contam-box">
            <div className="inspector-contam-title">Likely contamination source</div>
            <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
              {contamSources.map((src) => (
                <div key={src.sample}>
                <button
                  type="button"
                  style={{ width: "100%" }}
                  className="inspector-contam-row"
                  onClick={() => onInspectSample?.(src.sample)}
                  title={`Inspect ${src.sample}`}
                >
                  <span className="mono" style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                    {shortSampleName(displayMap, src.sample)}
                  </span>
                  <span className="mono" style={{ color: "var(--fg-2)", flexShrink: 0 }}>
                    {src.sharedAlleles}/{src.targetAlleles} ({src.overlapPct}%)
                  </span>
                </button>
                {src.sharedIndex && (
                  <div className="mono" style={{ fontSize: 11, color: "var(--fg-2)", padding: "1px 8px" }}>
                    {sharedIndexLabel(src.sharedIndex)}
                  </div>
                )}
                </div>
              ))}
            </div>
          </div>
        )}

        {/* Best plate-match partner for samples carrying matches_plate_sample flags */}
        {plateMatch && (
          <div className="inspector-note" aria-label="Plate match">
            <div>
              Best plate match:{" "}
              <InspectSampleButton
                sample={plateMatch.sample}
                displayMap={displayMap}
                onInspectSample={onInspectSample}
              />{" "}
              ({plateMatch.flaggedCalls} flagged call{plateMatch.flaggedCalls === 1 ? "" : "s"},{" "}
              {plateMatch.pctOfLoci}% of loci)
            </div>
            {plateMatch.sharedIndex && (
              <div className="mono" style={{ fontSize: 11 }}>
                {sharedIndexLabel(plateMatch.sharedIndex)}
              </div>
            )}
          </div>
        )}

        {indexInfo && (
          <SampleIndexNote info={indexInfo} displayMap={displayMap} onInspectSample={onInspectSample} />
        )}

        {sample.chemistry && (
          <div className="inspector-note" aria-label="Chemistry">
            Chemistry: <strong>{sample.chemistry}</strong>
            {chemistrySource ? ` · ${chemistrySource}` : ""}
          </div>
        )}

        {inputSource && (
          <div className="inspector-note" aria-label="Input source">
            <div style={{ fontWeight: 600, color: "var(--fg)", marginBottom: 2 }}>
              Source: {INPUT_PROVIDER_LABELS[inputSource.provider]}
            </div>
            {inputSource.mates.map((m) => (
              <div key={m.mate} className="mono" style={{ fontSize: 11.5, overflowWrap: "anywhere" }}>
                R{m.mate}: {m.uri ?? m.name}
                {m.bytes !== null ? ` · ${formatBytes(m.bytes)}` : ""}
                {m.bytesVerified ? " · size ✓" : ""}
                {m.md5Verified ? " · MD5 ✓" : ""}
              </div>
            ))}
            {inputSource.container && (
              <div className="mono" style={{ fontSize: 11.5, overflowWrap: "anywhere" }}>
                {inputSource.container.uri ?? inputSource.container.name}
                {inputSource.container.bytes !== null ? ` · ${formatBytes(inputSource.container.bytes)}` : ""}
                {inputSource.container.bytesVerified ? " · size ✓" : ""}
                {inputSource.container.crcVerified ? " · CRC ✓" : ""}
              </div>
            )}
            {inputSourceLinks.length > 0 && (
              <div style={{ display: "flex", flexWrap: "wrap", gap: "2px 10px", marginTop: 2 }}>
                {inputSourceLinks.map((l) => (
                  <a key={l.href} href={l.href} target="_blank" rel="noopener noreferrer">
                    {l.label}
                  </a>
                ))}
              </div>
            )}
          </div>
        )}

        {/* 2-row metrics summary */}
        <div className="inspector-summary-strip">
          <div className="inspector-stat">
            <span>Depth</span>
            <strong>{sample.medianDepth.toLocaleString()}×</strong>
          </div>
          <div className="inspector-stat">
            <span>Loci</span>
            <strong>
              {sample.lociCalled}/{sample.lociTotal}
            </strong>
          </div>
          <div className="inspector-stat">
            <span>Merged</span>
            <strong>
              {sample.mergedPairs.toLocaleString()}
              {sample.inputPairs > 0 ? ` (${(mRate * 100).toFixed(0)}%)` : ""}
            </strong>
          </div>
          {sample.role !== "neg" && (
            <div className="inspector-stat">
              <span>MOI</span>
              <strong>{sample.moi || "—"}</strong>
            </div>
          )}
          {showGenomes && (
            <div className="inspector-stat">
              <span>Genomes</span>
              <strong>{Math.round(sample.genomes).toLocaleString()}</strong>
            </div>
          )}
          {sample.damage > 0.001 && (
            <div className="inspector-stat">
              <span>Damage</span>
              <strong>{(sample.damage * 100).toFixed(2)}%</strong>
            </div>
          )}
          {typeof sample.density === "number" && Number.isFinite(sample.density) && (
            <div className="inspector-stat">
              <span>Density</span>
              <strong>{sample.density.toLocaleString()}</strong>
            </div>
          )}
        </div>

        {resistance && (
          <SampleResistanceCard
            summary={resistance}
            action={
              onOpenResistance && (
                <button type="button" className="link-btn" style={{ fontSize: 11.5 }} onClick={() => onOpenResistance(sample.sample)}>
                  Open in Resistance ›
                </button>
              )
            }
          />
        )}

        {/* Per-pool coverage strip */}
        {sample.poolCoverage && Object.keys(sample.poolCoverage).length > 1 && (
          <div style={{ display: "flex", flexWrap: "wrap", gap: 6, fontSize: 11.5, color: "var(--fg-2)" }}>
            {Object.entries(sample.poolCoverage).map(([pool, cov]) => {
              const pct = cov.total > 0 ? Math.round((cov.called / cov.total) * 100) : 0;
              const drop = sample.poolDropouts?.includes(pool);
              return (
                <span
                  key={pool}
                  className="mono"
                  style={{
                    color: drop ? "var(--warn)" : "var(--fg-2)",
                    fontWeight: drop ? 600 : 400,
                  }}
                >
                  {pool}: {pct}% ({cov.depth}×)
                </span>
              );
            })}
          </div>
        )}

        {/* Exception-first Called Alleles section */}
        <div className="inspector-section-head">
          <span>
            Called Alleles ({sample.totalCalls}
            {sample.minorCalls > 0 ? ` · ${sample.minorCalls} minor` : ""}
            {sample.flagCount > 0 ? ` · ${sample.flagCount} flagged` : ""})
          </span>
          <input
            type="text"
            aria-label="Filter calls in inspector"
            placeholder="Filter locus or flag…"
            value={callQuery}
            onChange={(e) => setCallQuery(e.target.value)}
            style={{ width: 142, padding: "4px 8px", fontSize: 11.5 }}
          />
        </div>

        {loadingCalls && (
          <div style={{ fontSize: 12, color: "var(--fg-2)", padding: "6px 0" }}>
            Indexing calls from OPFS…
          </div>
        )}

        {!loadingCalls && calls && calls.length === 0 && (
          <div style={{ fontSize: 12, color: "var(--fg-3)", padding: "6px 0" }}>
            No alleles called in this sample.
          </div>
        )}

        {!loadingCalls && queryMatches !== null && (
          queryMatches.length === 0 ? (
            <div style={{ fontSize: 12, color: "var(--fg-3)", padding: "6px 0" }}>
              No calls match &ldquo;{callQuery}&rdquo;.
            </div>
          ) : (
            <div className="inspector-calls-wrap">
              <table className="inspector-calls-table">
                <thead>
                  <tr>
                    <th>Locus</th>
                    <th className="num">Reads</th>
                    <th className="num">Share</th>
                    <th className="num">Evid.</th>
                    <th>Flags</th>
                  </tr>
                </thead>
                <tbody>
                  {queryMatches.slice(0, 100).map((c, i) => renderCallRow(c, i, "q"))}
                </tbody>
              </table>
            </div>
          )
        )}

        {!loadingCalls && calls && calls.length > 0 && queryMatches === null && (
          <>
            {exceptionCalls.length > 0 ? (
              <div className="inspector-calls-wrap">
                <table className="inspector-calls-table">
                  <thead>
                    <tr>
                      <th>Flagged &amp; Minor ({exceptionCalls.length})</th>
                      <th className="num">Reads</th>
                      <th className="num">Share</th>
                      <th className="num">Evid.</th>
                      <th>Flags</th>
                    </tr>
                  </thead>
                  <tbody>
                    {exceptionCalls.slice(0, 80).map((c, i) => renderCallRow(c, i, "exc"))}
                  </tbody>
                </table>
              </div>
            ) : (
              <div style={{ fontSize: 12, color: "var(--fg-3)" }}>
                No flagged or minor alleles.
              </div>
            )}

            {cleanMajorCalls.length > 0 && (
              <div>
                <button
                  type="button"
                  className="inspector-collapse-toggle"
                  onClick={() => setShowMajors((v) => !v)}
                >
                  {showMajors ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                  <span>
                    {cleanMajorCalls.length} clean major call{cleanMajorCalls.length === 1 ? "" : "s"}
                  </span>
                </button>
                {showMajors && (
                  <>
                    <div className="inspector-calls-wrap" style={{ marginTop: 6 }}>
                      <table className="inspector-calls-table">
                        <thead>
                          <tr>
                            <th>Locus</th>
                            <th className="num">Reads</th>
                            <th className="num">Share</th>
                            <th className="num">Evid.</th>
                            <th>Flags</th>
                          </tr>
                        </thead>
                        <tbody>
                          {visibleMajors.map((c, i) => renderCallRow(c, i, "maj"))}
                        </tbody>
                      </table>
                    </div>
                    {cleanMajorCalls.length > 60 && (
                      <div style={{ display: "flex", justifyContent: "space-between", fontSize: 11.5, color: "var(--fg-2)", marginTop: 6 }}>
                        <span>
                          Showing {visibleMajors.length} of {cleanMajorCalls.length}
                        </span>
                        <button type="button" className="inline-link" onClick={() => setShowAllMajors((v) => !v)}>
                          {showAllMajors ? "Show fewer" : `Show all ${cleanMajorCalls.length}`}
                        </button>
                      </div>
                    )}
                  </>
                )}
              </div>
            )}
          </>
        )}
      </div>
    </aside>
  );
}

interface LocusHaplotypeEntry {
  hapId: string;
  coreId: string;
  alnStatus: string;
  pseudocigar: string;
  corePseudocigar: string;
  variants: string;
  coreVariants: string;
  repeatVariants: string;
  nSnp: number;
  nIndelCore: number;
  nHpIndel: number;
  nStrIndel: number;
  nComplex: number;
  annotFlags: string;
  totalReads: number;
  sampleCount: number;
}

const MAX_HAP_CACHE_ENTRIES = 8;
const locusHapsCache = new Map<string, Promise<Map<string, LocusHaplotypeEntry[]>>>();

function loadRunLocusHaplotypes(run: RunRecord): Promise<Map<string, LocusHaplotypeEntry[]>> {
  const hapsOut = run.outputs.find((o) => o.fileName === "haplotypes.tsv");
  const allelesOut = run.outputs.find((o) => o.fileName === "alleles.tsv");
  if (!hapsOut) return Promise.resolve(new Map());
  // Include byte sizes so re-annotating into the same OPFS key invalidates the cache immediately.
  const cacheKey = `${run.id}:${hapsOut.opfsKey}:${hapsOut.rawBytes}:${allelesOut?.rawBytes ?? 0}`;
  const cached = locusHapsCache.get(cacheKey);
  if (cached) return cached;

  const promise = Promise.all([
    readRunOutputText(run.id, hapsOut.opfsKey),
    allelesOut ? readRunOutputText(run.id, allelesOut.opfsKey) : Promise.resolve(""),
  ]).then(([hapsText, allelesText]) => {
    const readsByKey = new Map<string, { reads: number; samples: Set<string> }>();
    if (allelesText) {
      const aLines = allelesText.trim().split(/\r?\n/);
      if (aLines.length >= 2) {
        const ah = aLines[0]!.split("\t");
        const cS = ah.indexOf("sample");
        const cL = ah.indexOf("locus");
        const cR = ah.indexOf("reads");
        const cH = ah.indexOf("hap_id");
        if (cS >= 0 && cL >= 0 && cR >= 0 && cH >= 0) {
          for (let i = 1; i < aLines.length; i++) {
            const f = aLines[i]!.split("\t");
            const k = `${f[cL]}|${f[cH]}`;
            let cur = readsByKey.get(k);
            if (!cur) {
              cur = { reads: 0, samples: new Set() };
              readsByKey.set(k, cur);
            }
            cur.reads += Number(f[cR] ?? 0);
            cur.samples.add(f[cS] ?? "");
          }
        }
      }
    }

    const byLocus = new Map<string, LocusHaplotypeEntry[]>();
    const hLines = hapsText.trim().split(/\r?\n/);
    if (hLines.length >= 2) {
      const hh = hLines[0]!.split("\t");
      const ci = (k: string) => hh.indexOf(k);
      const cId = ci("hap_id");
      const cLoc = ci("locus");
      const cSt = ci("aln_status");
      const cPc = ci("pseudocigar");
      const cVar = ci("variants");
      const cRep = ci("repeat_variants");
      const cCid = ci("core_id");
      const cCpc = ci("core_pseudocigar");
      const cCvar = ci("core_variants");
      const cSnp = ci("n_snp");
      const cInd = ci("n_indel_core");
      const cHp = ci("n_hp_indel");
      const cStr = ci("n_str_indel");
      const cCpx = ci("n_complex");
      const cAf = ci("annot_flags");

      for (let i = 1; i < hLines.length; i++) {
        const f = hLines[i]!.split("\t");
        const loc = f[cLoc] ?? "";
        const hid = f[cId] ?? "";
        if (!loc || !hid) continue;
        const agg = readsByKey.get(`${loc}|${hid}`);
        const entry: LocusHaplotypeEntry = {
          hapId: hid,
          coreId: f[cCid] ?? hid,
          alnStatus: f[cSt] ?? "ok",
          pseudocigar: f[cPc] ?? ".",
          corePseudocigar: f[cCpc] ?? ".",
          variants: f[cVar] ?? ".",
          coreVariants: f[cCvar] ?? ".",
          repeatVariants: f[cRep] ?? ".",
          nSnp: Number(f[cSnp] ?? 0),
          nIndelCore: Number(f[cInd] ?? 0),
          nHpIndel: Number(f[cHp] ?? 0),
          nStrIndel: Number(f[cStr] ?? 0),
          nComplex: Number(f[cCpx] ?? 0),
          annotFlags: f[cAf] ?? "",
          totalReads: agg?.reads ?? 0,
          sampleCount: agg?.samples.size ?? 0,
        };
        const list = byLocus.get(loc);
        if (list) list.push(entry);
        else byLocus.set(loc, [entry]);
      }
      for (const list of byLocus.values()) {
        list.sort((a, b) => b.totalReads - a.totalReads || b.sampleCount - a.sampleCount);
      }
    }
    return byLocus;
  }).catch((err) => {
    locusHapsCache.delete(cacheKey);
    throw err;
  });
  if (locusHapsCache.size >= MAX_HAP_CACHE_ENTRIES) {
    const oldest = locusHapsCache.keys().next().value;
    if (oldest !== undefined) locusHapsCache.delete(oldest);
  }
  locusHapsCache.set(cacheKey, promise);
  return promise;
}

interface LocusInspectorProps {
  run?: RunRecord;
  locus: LocusQcRow;
  poolColor: string;
  displayMap?: SampleDisplayMap;
  positionLabel?: string;
  onPrev?: () => void;
  onNext?: () => void;
  onClose: () => void;
  onInspectSample: (sample: string) => void;
  onViewDroppedInSamples?: (samples: string[]) => void;
  /** Curated resistance codons this target covers (from the resistance bundle). */
  resistanceCodons?: readonly TargetCodon[];
  onOpenResistanceMarker?: (gene: string, aaPosition: number) => void;
}

export function LocusInspector({
  run,
  locus,
  poolColor,
  displayMap,
  positionLabel,
  onPrev,
  onNext,
  onClose,
  onInspectSample,
  onViewDroppedInSamples,
  resistanceCodons,
  onOpenResistanceMarker,
}: LocusInspectorProps) {
  const [dropQuery, setDropQuery] = useState("");
  const [showAllDropped, setShowAllDropped] = useState(false);
  const [hapMode, setHapMode] = useState<"core" | "exact">("core");
  const [locusHaps, setLocusHaps] = useState<LocusHaplotypeEntry[] | null>(null);
  const [showAllHaps, setShowAllHaps] = useState(false);

  useEffect(() => {
    setDropQuery("");
    setShowAllDropped(false);
    setShowAllHaps(false);
  }, [locus.locus]);

  useEffect(() => {
    let cancelled = false;
    if (!run || !run.outputs.some((o) => o.fileName === "haplotypes.tsv")) {
      setLocusHaps(null);
      return;
    }
    loadRunLocusHaplotypes(run)
      .then((map) => {
        if (!cancelled) setLocusHaps(map.get(locus.locus) ?? []);
      })
      .catch(() => {
        if (!cancelled) setLocusHaps(null);
      });
    return () => {
      cancelled = true;
    };
  }, [run, locus.locus]);

  const coreGroups = useMemo(() => {
    if (!locusHaps) return [];
    const byCore = new Map<
      string,
      {
        coreId: string;
        corePseudocigar: string;
        coreVariants: string;
        totalReads: number;
        sampleCountMax: number;
        nExact: number;
        nSnp: number;
        nIndelCore: number;
        nComplex: number;
        collapsedRepeats: number;
      }
    >();
    for (const h of locusHaps) {
      const cur = byCore.get(h.coreId);
      if (cur) {
        cur.totalReads += h.totalReads;
        cur.sampleCountMax = Math.max(cur.sampleCountMax, h.sampleCount);
        cur.nExact += 1;
        cur.collapsedRepeats += h.nHpIndel + h.nStrIndel;
      } else {
        byCore.set(h.coreId, {
          coreId: h.coreId,
          corePseudocigar: h.corePseudocigar,
          coreVariants: h.coreVariants,
          totalReads: h.totalReads,
          sampleCountMax: h.sampleCount,
          nExact: 1,
          nSnp: h.nSnp,
          nIndelCore: h.nIndelCore,
          nComplex: h.nComplex,
          collapsedRepeats: h.nHpIndel + h.nStrIndel,
        });
      }
    }
    return [...byCore.values()].sort((a, b) => b.totalReads - a.totalReads);
  }, [locusHaps]);

  const covNum = locus.effectiveCovered ?? locus.samplesCovered;
  const covDen = locus.effectiveTotal ?? locus.totalSamples;
  const covPct = covDen > 0 ? Math.round((covNum / covDen) * 100) : 0;
  const badgeCls = locus.isSpeciesMarker
    ? ""
    : locus.status === "healthy"
      ? "ok"
      : locus.status === "warn"
        ? "warn"
        : "err";
  const badgeLabel = locus.statusLabel ?? (locus.status === "healthy" ? "Healthy" : "Low coverage");
  const dropped = locus.droppedSamples ?? [];
  const filteredDropped = useMemo(() => {
    const q = dropQuery.trim().toLowerCase();
    if (!q) return dropped;
    return dropped.filter(
      (s) => s.toLowerCase().includes(q) || shortSampleName(displayMap, s).toLowerCase().includes(q)
    );
  }, [dropped, dropQuery, displayMap]);
  const visibleDropped = showAllDropped || dropQuery.trim() ? filteredDropped : filteredDropped.slice(0, 20);

  return (
    <aside className="inspector-pane" aria-label={`Details for locus ${locus.locus}`}>
      <div className="inspector-head">
        <div style={{ minWidth: 0, flex: 1 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
            <span className={`pill ${badgeCls}`}>{badgeLabel}</span>
            <span className="pill" style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
              <span className="fl-dot" style={{ width: 6, height: 6, background: poolColor }} />
              {locus.pool}
            </span>
            {positionLabel && (
              <span className="mono" style={{ fontSize: 11, color: "var(--fg-3)", marginLeft: "auto" }}>
                {positionLabel}
              </span>
            )}
          </div>
          <code className="inspector-title-id" style={{ display: "block", marginTop: 5 }} title={locus.locus}>
            {locus.locus}
          </code>
          {resistanceCodons && onOpenResistanceMarker && <ResistanceCodonsLine codons={resistanceCodons} onOpenMarker={onOpenResistanceMarker} />}
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: 2, flexShrink: 0 }}>
          {onPrev && (
            <button
              type="button"
              className="btn ghost sm"
              style={{ padding: 4 }}
              title="Previous locus (↑ / k)"
              aria-label="Previous locus"
              onClick={onPrev}
            >
              <ChevronUp size={14} />
            </button>
          )}
          {onNext && (
            <button
              type="button"
              className="btn ghost sm"
              style={{ padding: 4 }}
              title="Next locus (↓ / j)"
              aria-label="Next locus"
              onClick={onNext}
            >
              <ChevronDown size={14} />
            </button>
          )}
          <button
            type="button"
            className="btn ghost sm"
            style={{ padding: 4 }}
            title="Close inspector (Esc)"
            aria-label="Close inspector"
            onClick={onClose}
          >
            <X size={14} />
          </button>
        </div>
      </div>

      <div className="inspector-body">
        {locus.isSpeciesMarker && (
          <div className="inspector-note">{locus.statusReason}</div>
        )}

        <div className="inspector-summary-strip">
          <div className="inspector-stat">
            <span>{locus.effectiveScope === "passing" ? "Passing Cov." : "Coverage"}</span>
            <strong>
              {covNum}/{covDen} ({covPct}%)
            </strong>
          </div>
          <div className="inspector-stat">
            <span>Median Depth</span>
            <strong>{locus.medianDepth.toLocaleString()}×</strong>
          </div>
          <div className="inspector-stat">
            <span>Alleles</span>
            <strong>{locus.uniqueAlleles}</strong>
          </div>
          <div className="inspector-stat">
            <span>Zero-Cov</span>
            <strong>{dropped.length}</strong>
          </div>
        </div>

        {/* Typed Haplotypes (Core vs Exact) when rich annotation is available */}
        {locusHaps && locusHaps.length > 0 && (
          <>
            <div className="inspector-section-head">
              <span>
                Haplotypes ({hapMode === "core" ? `${coreGroups.length} core` : `${locusHaps.length} exact`})
              </span>
              <div style={{ display: "inline-flex", gap: 3 }}>
                <button
                  type="button"
                  className={`btn sm ${hapMode === "core" ? "primary" : "ghost"}`}
                  style={{ padding: "2px 7px", fontSize: 11 }}
                  onClick={() => setHapMode("core")}
                >
                  Core
                </button>
                <button
                  type="button"
                  className={`btn sm ${hapMode === "exact" ? "primary" : "ghost"}`}
                  style={{ padding: "2px 7px", fontSize: 11 }}
                  onClick={() => setHapMode("exact")}
                >
                  Exact
                </button>
              </div>
            </div>
            <div className="inspector-calls-wrap">
              <table className="inspector-calls-table">
                <thead>
                  <tr>
                    <th>{hapMode === "core" ? "Core Haplotype" : "Exact Haplotype"}</th>
                    <th>Variant Types</th>
                    <th className="num">Reads</th>
                  </tr>
                </thead>
                <tbody>
                  {hapMode === "core"
                    ? (showAllHaps ? coreGroups : coreGroups.slice(0, 12)).map((g) => (
                        <tr key={g.coreId}>
                          <td
                            style={{ fontFamily: "var(--f-mono)", fontSize: 11.5, maxWidth: 165, overflow: "hidden", textOverflow: "ellipsis" }}
                            title={g.coreVariants}
                          >
                            {g.corePseudocigar === "." ? "Ref (.)" : g.corePseudocigar}
                            {g.nExact > 1 && (
                              <span style={{ marginLeft: 5, fontSize: 10, color: "var(--fg-3)" }}>
                                ({g.nExact} ASVs)
                              </span>
                            )}
                          </td>
                          <td>
                            <div style={{ display: "flex", gap: 3, flexWrap: "wrap" }}>
                              {g.nSnp > 0 && <span className="pill" style={{ fontSize: 10, padding: "1px 5px" }}>{g.nSnp} SNP</span>}
                              {g.nIndelCore > 0 && <span className="pill warn" style={{ fontSize: 10, padding: "1px 5px" }}>{g.nIndelCore} INDEL</span>}
                              {g.nComplex > 0 && <span className="pill warn" style={{ fontSize: 10, padding: "1px 5px" }}>{g.nComplex} CPX</span>}
                              {g.nExact > 1 && g.collapsedRepeats > 0 && (
                                <span className="pill ok" style={{ fontSize: 10, padding: "1px 5px" }}>STR/HP collapsed</span>
                              )}
                              {g.nSnp === 0 && g.nIndelCore === 0 && g.nComplex === 0 && g.nExact === 1 && (
                                <span style={{ fontSize: 10.5, color: "var(--fg-3)" }}>Ref</span>
                              )}
                            </div>
                          </td>
                          <td className="num" style={{ fontFamily: "var(--f-mono)", fontSize: 11.5 }}>
                            {g.totalReads.toLocaleString()}
                          </td>
                        </tr>
                      ))
                    : (showAllHaps ? locusHaps : locusHaps.slice(0, 12)).map((h) => (
                        <tr key={h.hapId}>
                          <td
                            style={{ fontFamily: "var(--f-mono)", fontSize: 11.5, maxWidth: 165, overflow: "hidden", textOverflow: "ellipsis" }}
                            title={h.variants}
                          >
                            {h.pseudocigar === "." ? "Ref (.)" : h.pseudocigar}
                          </td>
                          <td>
                            <div style={{ display: "flex", gap: 3, flexWrap: "wrap" }}>
                              {h.nSnp > 0 && <span className="pill" style={{ fontSize: 10, padding: "1px 5px" }}>{h.nSnp} SNP</span>}
                              {h.nIndelCore > 0 && <span className="pill warn" style={{ fontSize: 10, padding: "1px 5px" }}>{h.nIndelCore} INDEL</span>}
                              {h.nHpIndel > 0 && <span className="pill brand" style={{ fontSize: 10, padding: "1px 5px" }}>{h.nHpIndel} HP</span>}
                              {h.nStrIndel > 0 && <span className="pill brand" style={{ fontSize: 10, padding: "1px 5px" }}>{h.nStrIndel} STR</span>}
                              {h.nComplex > 0 && <span className="pill warn" style={{ fontSize: 10, padding: "1px 5px" }}>{h.nComplex} CPX</span>}
                              {h.alnStatus !== "ok" && (
                                <span
                                  className={`pill ${h.alnStatus === "junction" ? "warn" : "err"}`}
                                  style={{ fontSize: 10, padding: "1px 5px" }}
                                >
                                  {h.alnStatus}
                                </span>
                              )}
                              {h.nSnp === 0 && h.nIndelCore === 0 && h.nHpIndel === 0 && h.nStrIndel === 0 && h.nComplex === 0 && h.alnStatus === "ok" && (
                                <span style={{ fontSize: 10.5, color: "var(--fg-3)" }}>Ref</span>
                              )}
                            </div>
                          </td>
                          <td className="num" style={{ fontFamily: "var(--f-mono)", fontSize: 11.5 }}>
                            {h.totalReads.toLocaleString()}
                          </td>
                        </tr>
                      ))}
                </tbody>
              </table>
            </div>
            {(hapMode === "core" ? coreGroups.length : locusHaps.length) > 12 && (
              <button
                type="button"
                className="inline-link"
                style={{ fontSize: 11.5, alignSelf: "flex-start" }}
                onClick={() => setShowAllHaps((v) => !v)}
              >
                {showAllHaps
                  ? "Show top 12"
                  : `Show all ${hapMode === "core" ? coreGroups.length : locusHaps.length} haplotypes`}
              </button>
            )}
          </>
        )}

        <div className="inspector-section-head">
          <span>Zero-Coverage Clinical Samples ({dropped.length})</span>
          {onViewDroppedInSamples && dropped.length > 0 && (
            <button
              type="button"
              className="inline-link"
              style={{ fontSize: 11.5, display: "inline-flex", alignItems: "center", gap: 3 }}
              onClick={() => onViewDroppedInSamples(dropped)}
            >
              Show in Samples <ArrowRight size={11} />
            </button>
          )}
        </div>

        {dropped.length === 0 ? (
          <div style={{ fontSize: 12, color: "var(--fg-3)" }}>
            Covered in all clinical samples (0 dropouts).
          </div>
        ) : (
          <>
            {dropped.length > 10 && (
              <input
                type="text"
                aria-label="Filter dropped samples"
                placeholder="Filter dropped sample…"
                value={dropQuery}
                onChange={(e) => setDropQuery(e.target.value)}
                style={{ width: "100%", padding: "5px 8px", fontSize: 11.5 }}
              />
            )}
            {filteredDropped.length === 0 ? (
              <div style={{ fontSize: 12, color: "var(--fg-3)" }}>No dropped samples match filter.</div>
            ) : (
              <>
                <div className="inspector-dropout-list">
                  {visibleDropped.map((s) => (
                    <button
                      key={s}
                      type="button"
                      className="inspector-dropout-item"
                      title={`Open ${s} in Samples & Calls`}
                      onClick={() => onInspectSample(s)}
                    >
                      {shortSampleName(displayMap, s)}
                    </button>
                  ))}
                </div>
                {!dropQuery.trim() && filteredDropped.length > 20 && (
                  <button
                    type="button"
                    className="inline-link"
                    style={{ fontSize: 11.5, alignSelf: "flex-start" }}
                    onClick={() => setShowAllDropped((v) => !v)}
                  >
                    {showAllDropped ? "Show top 20" : `Show all ${filteredDropped.length} samples`}
                  </button>
                )}
              </>
            )}
          </>
        )}
      </div>
    </aside>
  );
}

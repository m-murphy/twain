import { useEffect, useMemo, useState } from "react";
import { AlertTriangle, ChevronDown, ChevronRight, Download, RefreshCw, ShieldAlert, X } from "lucide-react";
import { usageAnalytics } from "../analytics";
import { triggerDownload } from "../lib/format";
import { shortSampleName, type SampleDisplayMap } from "../lib/sampleNames";
import { readRunOutputText } from "../storage/opfs";
import type { RunQcSummary, RunRecord } from "../types";

export interface ResistanceSummaryRow {
  sample: string;
  gene: string;
  geneId: string;
  aaPosition: number;
  refAa: string;
  sensitiveAa: string;
  genotype: string;
  status: "WT" | "MUT" | "MIXED" | "SYN" | "INDEL" | "FS" | "NO_CALL";
  aaCounts: string;
  totalReads: number;
  noCallReads: number;
  mutantWsaf: number;
  nTargets: number;
  targets: string;
  concordant: boolean;
  flags: string;
}

export interface NovelVariantSummary {
  key: string;
  gene: string;
  aaPosition: number;
  refAa: string;
  aa: string;
  effect: string;
  samples: Set<string>;
  totalReads: number;
}

export interface PhasedHaplotypeSummary {
  key: string;
  gene: string;
  target: string;
  positions: string;
  refMhap: string;
  mhap: string;
  effect: string;
  samples: Set<string>;
  chimeraSamples: Set<string>;
  totalReads: number;
}

interface MarkerPrevalenceRow {
  key: string;
  gene: string;
  geneId: string;
  aaPosition: number;
  refAa: string;
  sensitiveAa: string;
  genotyped: number;
  wt: number;
  mut: number;
  mixed: number;
  syn: number;
  indelOrFs: number;
  discordant: number;
  medianDepth: number;
  topMutants: Array<{ aa: string; count: number }>;
  rows: ResistanceSummaryRow[];
}

function parseResistanceSummaryTsv(text: string): ResistanceSummaryRow[] {
  const lines = text.trim().split(/\r?\n/);
  if (lines.length < 2) return [];
  const hdr = lines[0]!.split("\t");
  const idx = (k: string) => hdr.indexOf(k);
  const cSample = idx("sample");
  const cGene = idx("gene");
  const cGid = idx("gene_id");
  const cPos = idx("aa_position");
  const cRef = idx("ref_aa");
  const cSens = idx("sensitive_aa");
  const cGeno = idx("genotype");
  const cStatus = idx("status");
  const cCounts = idx("aa_counts");
  const cReads = idx("total_reads");
  const cNoCall = idx("no_call_reads");
  const cWsaf = idx("mutant_wsaf");
  const cNTargets = idx("n_targets");
  const cTargets = idx("targets");
  const cConc = idx("concordant");
  const cFlags = idx("flags");
  if (cSample < 0 || cGene < 0 || cPos < 0) return [];

  const out: ResistanceSummaryRow[] = [];
  for (let i = 1; i < lines.length; i++) {
    const f = lines[i]!.split("\t");
    if (f.length < 10) continue;
    out.push({
      sample: f[cSample] ?? "",
      gene: f[cGene] ?? "",
      geneId: f[cGid] ?? "",
      aaPosition: Number(f[cPos] ?? 0),
      refAa: f[cRef] ?? "",
      sensitiveAa: f[cSens] ?? f[cRef] ?? "",
      genotype: f[cGeno] ?? "",
      status: (f[cStatus] ?? "NO_CALL") as ResistanceSummaryRow["status"],
      aaCounts: f[cCounts] ?? ".",
      totalReads: Number(f[cReads] ?? 0),
      noCallReads: Number(f[cNoCall] ?? 0),
      mutantWsaf: Number(f[cWsaf] ?? 0),
      nTargets: Number(f[cNTargets] ?? 1),
      targets: f[cTargets] ?? "",
      concordant: (f[cConc] ?? "true") !== "false",
      flags: f[cFlags] ?? "",
    });
  }
  return out;
}

function parseNovelVariantsTsv(text: string, allowedSamples: Set<string>): NovelVariantSummary[] {
  const lines = text.trim().split(/\r?\n/);
  if (lines.length < 2) return [];
  const hdr = lines[0]!.split("\t");
  const idx = (k: string) => hdr.indexOf(k);
  const cSample = idx("sample");
  const cGene = idx("gene");
  const cPos = idx("aa_position");
  const cRef = idx("ref_aa");
  const cAa = idx("aa");
  const cEff = idx("effect");
  const cKnown = idx("known_marker");
  const cReads = idx("reads");
  const cStatus = idx("aln_status");
  const cFlags = idx("flags");
  if (cSample < 0 || cGene < 0 || cKnown < 0) return [];

  const map = new Map<string, NovelVariantSummary>();
  for (let i = 1; i < lines.length; i++) {
    const f = lines[i]!.split("\t");
    const sample = f[cSample] ?? "";
    if (!allowedSamples.has(sample)) continue;
    if ((f[cKnown] ?? "true") !== "false") continue;
    if ((f[cStatus] ?? "ok") !== "ok") continue;
    const flags = f[cFlags] ?? "";
    if (flags.includes("chimera") || flags.includes("cross_talk")) continue;
    const eff = f[cEff] ?? "";
    if (eff !== "nonsyn" && eff !== "stop" && eff !== "codon_indel" && eff !== "frameshift") continue;
    const gene = f[cGene] ?? "";
    const pos = Number(f[cPos] ?? 0);
    const refAa = f[cRef] ?? "";
    const aa = f[cAa] ?? "";
    const reads = Number(f[cReads] ?? 0);
    const key = `${gene}:${pos}:${refAa}>${aa}:${eff}`;
    let cur = map.get(key);
    if (!cur) {
      cur = { key, gene, aaPosition: pos, refAa, aa, effect: eff, samples: new Set(), totalReads: 0 };
      map.set(key, cur);
    }
    cur.samples.add(sample);
    cur.totalReads += reads;
  }
  return [...map.values()].sort(
    (a, b) => b.samples.size - a.samples.size || b.totalReads - a.totalReads || a.gene.localeCompare(b.gene)
  );
}

function parsePhasedHaplotypesTsv(text: string, allowedSamples: Set<string>): PhasedHaplotypeSummary[] {
  const lines = text.trim().split(/\r?\n/);
  if (lines.length < 2) return [];
  const hdr = lines[0]!.split("\t");
  const idx = (k: string) => hdr.indexOf(k);
  const cSample = idx("sample");
  const cGene = idx("gene");
  const cTarget = idx("target");
  const cPos = idx("positions");
  const cRef = idx("ref_mhap");
  const cMhap = idx("mhap");
  const cEff = idx("effect");
  const cReads = idx("reads");
  const cStatus = idx("aln_status");
  const cFlags = idx("flags");
  if (cSample < 0 || cGene < 0 || cPos < 0) return [];

  const map = new Map<string, PhasedHaplotypeSummary>();
  for (let i = 1; i < lines.length; i++) {
    const f = lines[i]!.split("\t");
    const sample = f[cSample] ?? "";
    if (!allowedSamples.has(sample)) continue;
    if ((f[cStatus] ?? "ok") !== "ok") continue;
    const positions = f[cPos] ?? "";
    if (!positions.includes("/")) continue; // Only multi-codon phased haplotypes
    const flags = f[cFlags] ?? "";
    if (flags.includes("cross_talk")) continue;
    const isChimera = flags.includes("chimera");
    const gene = f[cGene] ?? "";
    const target = f[cTarget] ?? "";
    const refMhap = f[cRef] ?? "";
    const mhap = f[cMhap] ?? "";
    const eff = f[cEff] ?? "";
    const reads = Number(f[cReads] ?? 0);
    const key = `${gene}|${target}|${positions}|${mhap}`;
    let cur = map.get(key);
    if (!cur) {
      cur = {
        key,
        gene,
        target,
        positions,
        refMhap,
        mhap,
        effect: eff,
        samples: new Set(),
        chimeraSamples: new Set(),
        totalReads: 0,
      };
      map.set(key, cur);
    }
    cur.samples.add(sample);
    if (isChimera) cur.chimeraSamples.add(sample);
    cur.totalReads += reads;
  }
  return [...map.values()].sort(
    (a, b) => a.gene.localeCompare(b.gene) || b.samples.size - a.samples.size || b.totalReads - a.totalReads
  );
}

const GENE_ORDER = ["k13", "crt", "mdr1", "dhfr", "dhps", "csp", "mdr2", "atp6", "cytb"];
function geneRank(g: string): number {
  const i = GENE_ORDER.indexOf(g.toLowerCase());
  return i >= 0 ? i : 100;
}

function medianNum(vals: number[]): number {
  if (vals.length === 0) return 0;
  const s = [...vals].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 === 0 ? Math.round((s[m - 1]! + s[m]!) / 2) : s[m]!;
}

interface ResistanceTabProps {
  run: RunRecord;
  qc: RunQcSummary;
  displayMap: SampleDisplayMap;
  busy: boolean;
  reannotating: boolean;
  onReannotate: () => void;
  onInspectSample: (sample: string) => void;
}

export function ResistanceTab({
  run,
  qc,
  displayMap,
  busy,
  reannotating,
  onReannotate,
  onInspectSample,
}: ResistanceTabProps) {
  const resEntry = useMemo(
    () => run.outputs.find((o) => o.fileName === "resistance_summary.tsv"),
    [run.outputs]
  );
  const varEntry = useMemo(
    () => run.outputs.find((o) => o.fileName === "aa_variants.tsv"),
    [run.outputs]
  );
  const hapEntry = useMemo(
    () => run.outputs.find((o) => o.fileName === "aa_haplotypes.tsv"),
    [run.outputs]
  );
  const aaCallsEntry = useMemo(
    () => run.outputs.find((o) => o.fileName === "aa_calls.tsv"),
    [run.outputs]
  );

  const hasRichOutputs = useMemo(
    () => run.outputs.some((o) => o.fileName === "haplotypes.tsv"),
    [run.outputs]
  );

  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [resText, setResText] = useState<string | null>(null);
  const [varText, setVarText] = useState<string | null>(null);
  const [hapText, setHapText] = useState<string | null>(null);

  const [geneFilter, setGeneFilter] = useState<string>("all");
  const [query, setQuery] = useState("");
  const [mutantsOnly, setMutantsOnly] = useState(false);
  const [includeControls, setIncludeControls] = useState(false);
  const [selectedMarkerKey, setSelectedMarkerKey] = useState<string | null>(null);
  const [showPhased, setShowPhased] = useState(false);
  const [showNovel, setShowNovel] = useState(false);

  useEffect(() => {
    let cancelled = false;
    // Clear previous run's state immediately so stale data is never shown while loading or on error.
    setResText(null);
    setVarText(null);
    setHapText(null);
    setLoadError(null);
    setSelectedMarkerKey(null);
    if (!resEntry) {
      setLoading(false);
      return;
    }
    setLoading(true);
    Promise.all([
      readRunOutputText(run.id, resEntry.opfsKey),
      varEntry ? readRunOutputText(run.id, varEntry.opfsKey) : Promise.resolve(""),
      hapEntry ? readRunOutputText(run.id, hapEntry.opfsKey) : Promise.resolve(""),
    ])
      .then(([rt, vt, ht]) => {
        if (cancelled) return;
        setResText(rt);
        setVarText(vt);
        setHapText(ht);
      })
      .catch((err) => {
        if (cancelled) return;
        setLoadError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [run.id, resEntry?.opfsKey, resEntry?.rawBytes, varEntry?.opfsKey, varEntry?.rawBytes, hapEntry?.opfsKey, hapEntry?.rawBytes]);

  const roleBySample = useMemo(() => {
    const m = new Map<string, string>();
    for (const s of qc.samples) m.set(s.sample, s.role);
    return m;
  }, [qc.samples]);

  const clinicalSampleCount = useMemo(
    () => qc.samples.filter((s) => s.role === "sample").length,
    [qc.samples]
  );
  const totalCohortCount = includeControls ? qc.samples.length : clinicalSampleCount;

  const allowedSamples = useMemo(() => {
    const set = new Set<string>();
    for (const s of qc.samples) {
      if (includeControls || s.role === "sample") set.add(s.sample);
    }
    return set;
  }, [qc.samples, includeControls]);

  const allRows = useMemo(
    () => (resText ? parseResistanceSummaryTsv(resText) : []),
    [resText]
  );

  const cohortRows = useMemo(
    () => allRows.filter((r) => allowedSamples.has(r.sample)),
    [allRows, allowedSamples]
  );

  const markerRows = useMemo<MarkerPrevalenceRow[]>(() => {
    const byKey = new Map<string, ResistanceSummaryRow[]>();
    for (const r of cohortRows) {
      const k = `${r.gene}:${r.aaPosition}`;
      const list = byKey.get(k);
      if (list) list.push(r);
      else byKey.set(k, [r]);
    }
    const out: MarkerPrevalenceRow[] = [];
    for (const [key, rows] of byKey) {
      const first = rows[0]!;
      let wt = 0;
      let mut = 0;
      let mixed = 0;
      let syn = 0;
      let indelOrFs = 0;
      let discordant = 0;
      const depths: number[] = [];
      const mutCounts = new Map<string, number>();

      for (const r of rows) {
        if (r.status === "NO_CALL") continue;
        depths.push(r.totalReads);
        if (!r.concordant) discordant += 1;
        if (r.status === "WT") wt += 1;
        else if (r.status === "SYN") syn += 1;
        else if (r.status === "MUT") mut += 1;
        else if (r.status === "MIXED") mixed += 1;
        else indelOrFs += 1;

        if (r.status === "MUT" || r.status === "MIXED" || r.status === "INDEL" || r.status === "FS") {
          for (const part of r.aaCounts.split(";")) {
            const [aa] = part.split(":");
            if (aa && aa !== r.sensitiveAa) {
              mutCounts.set(aa, (mutCounts.get(aa) ?? 0) + 1);
            }
          }
        }
      }
      const genotyped = wt + mut + mixed + syn + indelOrFs;
      const topMutants = [...mutCounts.entries()]
        .map(([aa, count]) => ({ aa, count }))
        .sort((a, b) => b.count - a.count);

      out.push({
        key,
        gene: first.gene,
        geneId: first.geneId,
        aaPosition: first.aaPosition,
        refAa: first.refAa,
        sensitiveAa: first.sensitiveAa,
        genotyped,
        wt,
        mut,
        mixed,
        syn,
        indelOrFs,
        discordant,
        medianDepth: medianNum(depths),
        topMutants,
        rows: [...rows].sort((a, b) => b.mutantWsaf - a.mutantWsaf || b.totalReads - a.totalReads),
      });
    }
    return out.sort(
      (a, b) =>
        geneRank(a.gene) - geneRank(b.gene) ||
        a.gene.localeCompare(b.gene) ||
        a.aaPosition - b.aaPosition
    );
  }, [cohortRows]);

  const genes = useMemo(() => {
    const s = new Set<string>();
    for (const m of markerRows) s.add(m.gene);
    return [...s].sort((a, b) => geneRank(a) - geneRank(b) || a.localeCompare(b));
  }, [markerRows]);

  const visibleMarkers = useMemo(() => {
    const q = query.trim().toLowerCase();
    return markerRows.filter((m) => {
      if (geneFilter !== "all" && m.gene !== geneFilter) return false;
      if (mutantsOnly && m.mut + m.mixed + m.indelOrFs === 0) return false;
      if (q) {
        const hay = `${m.gene} ${m.sensitiveAa}${m.aaPosition} ${m.refAa}${m.aaPosition} ${m.topMutants.map((x) => x.aa).join(" ")}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [markerRows, geneFilter, mutantsOnly, query]);

  const novelVariants = useMemo(
    () => (varText ? parseNovelVariantsTsv(varText, allowedSamples) : []),
    [varText, allowedSamples]
  );

  const phasedHaplotypes = useMemo(
    () => (hapText ? parsePhasedHaplotypesTsv(hapText, allowedSamples) : []),
    [hapText, allowedSamples]
  );

  const selectedMarker = useMemo(
    () => markerRows.find((m) => m.key === selectedMarkerKey) ?? null,
    [markerRows, selectedMarkerKey]
  );

  const totals = useMemo(() => {
    let genotypedCalls = 0;
    let mutMixedCalls = 0;
    let discordantCalls = 0;
    for (const m of markerRows) {
      genotypedCalls += m.genotyped;
      mutMixedCalls += m.mut + m.mixed + m.indelOrFs;
      discordantCalls += m.discordant;
    }
    return { genotypedCalls, mutMixedCalls, discordantCalls };
  }, [markerRows]);

  const handleDownloadOutput = async (entry: { fileName: string; opfsKey: string } | undefined) => {
    if (!entry) return;
    const text = await readRunOutputText(run.id, entry.opfsKey);
    triggerDownload(
      new Blob([text], { type: "text/tab-separated-values;charset=utf-8" }),
      `${run.name}_${entry.fileName}`
    );
    usageAnalytics.recordExport("resistance-output", "download");
  };

  if (!resEntry) {
    if (hasRichOutputs) {
      return (
        <div className="panel" style={{ padding: 28, display: "flex", flexDirection: "column", gap: 10, alignItems: "flex-start" }}>
          <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
            <ShieldAlert size={20} style={{ color: "var(--fg-3)" }} />
            <h3 style={{ margin: 0, fontSize: 16 }}>No Resistance Markers Covered by This Panel</h3>
          </div>
          <p style={{ margin: 0, color: "var(--fg-2)", fontSize: 13.5, maxWidth: 640, lineHeight: 1.55 }}>
            Rich variant annotations (<code>haplotypes.tsv</code> and <code>alleles.tsv</code>) are present for this run,
            but <strong>{run.panel.label}</strong> does not include any drug-resistance marker loci (for example,
            diversity-only panels or custom panels without genomic marker coordinates).
          </p>
        </div>
      );
    }
    return (
      <div className="panel" style={{ padding: 28, display: "flex", flexDirection: "column", gap: 12, alignItems: "flex-start" }}>
        <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
          <ShieldAlert size={20} style={{ color: "var(--brand)" }} />
          <h3 style={{ margin: 0, fontSize: 16 }}>Drug Resistance &amp; Rich Variant Annotations</h3>
        </div>
        <p style={{ margin: 0, color: "var(--fg-2)", fontSize: 13.5, maxWidth: 640, lineHeight: 1.55 }}>
          This run was annotated before rich variant typing and amino-acid calling were enabled. You can generate{" "}
          <code>haplotypes.tsv</code>, <code>aa_calls.tsv</code>, <code>resistance_summary.tsv</code>, and novel CDS
          mutation calls directly from the saved <code>calls.tsv</code> in ~1–2 seconds—no re-demuxing or Pass-2
          re-calling required.
        </p>
        <button
          type="button"
          className="btn primary"
          disabled={busy || reannotating}
          onClick={onReannotate}
        >
          <RefreshCw size={14} className={reannotating ? "spin" : undefined} />
          {reannotating ? "Annotating haplotypes & codons…" : "Generate Rich Annotations & Resistance Calls"}
        </button>
      </div>
    );
  }

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
      {loadError && (
        <div className="alert-banner warn" role="alert">
          <AlertTriangle size={14} />
          <span>Failed to read resistance outputs from OPFS: {loadError}</span>
        </div>
      )}
      {/* Quiet 4-card KPI strip */}
      <div className="kpi-grid" style={{ gridTemplateColumns: "repeat(auto-fit, minmax(170px, 1fr))" }}>
        <div className="kpi">
          <div className="kpi-label">Markers Covered</div>
          <div className="kpi-val">{markerRows.length}</div>
          <div className="kpi-sub">{genes.length} resistance genes</div>
        </div>
        <div className="kpi">
          <div className="kpi-label">Genotyped Calls</div>
          <div className="kpi-val">{totals.genotypedCalls.toLocaleString()}</div>
          <div className="kpi-sub">
            across {totalCohortCount} {includeControls ? "total samples" : "clinical samples"}
          </div>
        </div>
        <div className="kpi">
          <div className="kpi-label">Mutant / Mixed</div>
          <div className="kpi-val">{totals.mutMixedCalls.toLocaleString()}</div>
          <div className="kpi-sub">
            {totals.discordantCalls > 0
              ? `${totals.discordantCalls} multi-amplicon discordant`
              : "All multi-target calls concordant"}
          </div>
        </div>
        <div className="kpi">
          <div className="kpi-label">Novel CDS Variants</div>
          <div className="kpi-val">{novelVariants.length}</div>
          <div className="kpi-sub">nonsyn / stop / indel outside curated list</div>
        </div>
      </div>

      {/* Filter & Export toolbar */}
      <div className="panel" style={{ padding: "10px 14px", display: "flex", flexWrap: "wrap", gap: 10, alignItems: "center", justifyContent: "space-between" }}>
        <div style={{ display: "flex", flexWrap: "wrap", gap: 6, alignItems: "center" }}>
          <button
            type="button"
            className={`btn sm ${geneFilter === "all" ? "primary" : "ghost"}`}
            onClick={() => setGeneFilter("all")}
          >
            All ({markerRows.length})
          </button>
          {genes.map((g) => (
            <button
              key={g}
              type="button"
              className={`btn sm ${geneFilter === g ? "primary" : "ghost"}`}
              onClick={() => setGeneFilter(g)}
            >
              {g}
            </button>
          ))}
        </div>

        <div style={{ display: "flex", flexWrap: "wrap", gap: 10, alignItems: "center" }}>
          <input
            type="text"
            placeholder="Search codon (e.g. K76, C580)…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            style={{ width: 200, padding: "5px 9px", fontSize: 12.5 }}
          />
          <label style={{ display: "inline-flex", alignItems: "center", gap: 5, fontSize: 12.5, color: "var(--fg-2)", cursor: "pointer" }}>
            <input type="checkbox" checked={mutantsOnly} onChange={(e) => setMutantsOnly(e.target.checked)} />
            Mutant / mixed only
          </label>
          <label style={{ display: "inline-flex", alignItems: "center", gap: 5, fontSize: 12.5, color: "var(--fg-2)", cursor: "pointer" }}>
            <input type="checkbox" checked={includeControls} onChange={(e) => setIncludeControls(e.target.checked)} />
            Include controls
          </label>
          <button
            type="button"
            className="btn sm"
            onClick={() => void handleDownloadOutput(resEntry)}
          >
            <Download size={13} /> Summary TSV
          </button>
          {aaCallsEntry && (
            <button
              type="button"
              className="btn ghost sm"
              onClick={() => void handleDownloadOutput(aaCallsEntry)}
            >
              <Download size={13} /> AA Calls
            </button>
          )}
        </div>
      </div>

      {/* Main prevalence table + optional marker sample drill-down */}
      <div style={{ display: "grid", gridTemplateColumns: selectedMarker ? "minmax(0, 1.35fr) minmax(320px, 1fr)" : "1fr", gap: 14, alignItems: "start" }}>
        <div className="panel" style={{ overflow: "hidden" }}>
          {loading ? (
            <div style={{ padding: 24, fontSize: 13, color: "var(--fg-2)" }}>
              Loading resistance calls from OPFS…
            </div>
          ) : visibleMarkers.length === 0 ? (
            <div style={{ padding: 24, fontSize: 13, color: "var(--fg-3)" }}>
              No resistance markers match the active filter.
            </div>
          ) : (
            <div style={{ overflowX: "auto" }}>
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Marker</th>
                    <th className="num">Genotyped</th>
                    <th className="num">Med. Depth</th>
                    <th className="num">WT / Syn</th>
                    <th className="num">Mutant</th>
                    <th className="num">Mixed</th>
                    <th className="num">Non-WT %</th>
                    <th>Observed Mutations</th>
                  </tr>
                </thead>
                <tbody>
                  {visibleMarkers.map((m) => {
                    const mutMix = m.mut + m.mixed + m.indelOrFs;
                    const prevPct = m.genotyped > 0 ? (mutMix / m.genotyped) * 100 : 0;
                    const covPct = totalCohortCount > 0 ? (m.genotyped / totalCohortCount) * 100 : 0;
                    const isSelected = selectedMarkerKey === m.key;
                    return (
                      <tr
                        key={m.key}
                        onClick={() => setSelectedMarkerKey(isSelected ? null : m.key)}
                        style={{
                          cursor: "pointer",
                          background: isSelected ? "var(--brand-soft)" : undefined,
                        }}
                      >
                        <td style={{ fontFamily: "var(--f-mono)", fontWeight: 600 }}>
                          {m.gene} {m.sensitiveAa}
                          {m.aaPosition}
                          {m.refAa !== m.sensitiveAa && (
                            <span
                              title={`3D7 reference carries ${m.refAa}${m.aaPosition}; drug-sensitive WT is ${m.sensitiveAa}${m.aaPosition}`}
                              style={{
                                marginLeft: 6,
                                fontSize: 10.5,
                                fontWeight: 500,
                                padding: "1px 5px",
                                borderRadius: 4,
                                background: "var(--bg-sub)",
                                color: "var(--fg-2)",
                              }}
                            >
                              3D7={m.refAa}
                            </span>
                          )}
                          {m.discordant > 0 && (
                            <span
                              title={`${m.discordant} sample(s) had discordant calls between overlapping amplicons`}
                              style={{ marginLeft: 6, color: "var(--warn)", verticalAlign: "middle" }}
                            >
                              <AlertTriangle size={12} />
                            </span>
                          )}
                        </td>
                        <td className="num" style={{ color: covPct < 50 ? "var(--warn)" : undefined }}>
                          {m.genotyped} / {totalCohortCount}
                        </td>
                        <td className="num">{m.medianDepth.toLocaleString()}</td>
                        <td className="num">{m.wt + m.syn}</td>
                        <td className="num" style={{ fontWeight: m.mut > 0 ? 600 : undefined }}>
                          {m.mut}
                        </td>
                        <td className="num">{m.mixed}</td>
                        <td className="num" style={{ fontWeight: prevPct > 0 ? 600 : undefined }}>
                          {m.genotyped > 0 ? `${prevPct.toFixed(1)}%` : "—"}
                        </td>
                        <td style={{ fontFamily: "var(--f-mono)", fontSize: 12, color: "var(--fg-2)" }}>
                          {m.topMutants.length === 0
                            ? "—"
                            : m.topMutants
                                .slice(0, 3)
                                .map((t) => `${m.sensitiveAa}${m.aaPosition}${t.aa} (${t.count})`)
                                .join(", ")}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>

        {/* Selected marker drill-down panel */}
        {selectedMarker && (
          <aside className="panel" style={{ padding: 14, display: "flex", flexDirection: "column", gap: 10, maxHeight: 620, overflow: "hidden" }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
              <div>
                <div style={{ fontFamily: "var(--f-mono)", fontWeight: 700, fontSize: 14 }}>
                  {selectedMarker.gene} {selectedMarker.sensitiveAa}
                  {selectedMarker.aaPosition}
                </div>
                <div style={{ fontSize: 12, color: "var(--fg-2)" }}>
                  {selectedMarker.genotyped} / {totalCohortCount} genotyped ·{" "}
                  {selectedMarker.mut} mutant · {selectedMarker.mixed} mixed ·{" "}
                  {selectedMarker.wt + selectedMarker.syn} WT
                </div>
              </div>
              <button
                type="button"
                className="btn ghost sm"
                aria-label="Close marker details"
                onClick={() => setSelectedMarkerKey(null)}
              >
                <X size={14} />
              </button>
            </div>
            <div style={{ overflowY: "auto", flex: 1 }}>
              <table className="inspector-calls-table">
                <thead>
                  <tr>
                    <th>Sample</th>
                    <th>Call</th>
                    <th className="num">WSAF</th>
                    <th className="num">Reads</th>
                    <th>Counts</th>
                  </tr>
                </thead>
                <tbody>
                  {selectedMarker.rows.map((r) => {
                    const label = shortSampleName(displayMap, r.sample);
                    const role = roleBySample.get(r.sample);
                    return (
                      <tr key={`${r.sample}:${r.gene}:${r.aaPosition}`}>
                        <td>
                          <button
                            type="button"
                            className="inline-link"
                            style={{ fontFamily: "var(--f-mono)", fontSize: 11.5 }}
                            onClick={() => onInspectSample(r.sample)}
                          >
                            {label}
                          </button>
                          {role && role !== "sample" && (
                            <span style={{ marginLeft: 4, fontSize: 10, color: "var(--fg-3)" }}>({role})</span>
                          )}
                          {!r.concordant && (
                            <span
                              title={`Discordant across ${r.targets}`}
                              style={{ marginLeft: 4, color: "var(--warn)", fontSize: 10.5 }}
                            >
                              !
                            </span>
                          )}
                          {r.flags.includes("upstream_fs") && (
                            <span
                              className="pill warn"
                              title="Upstream in-exon frameshift detected on one or more contributing haplotypes"
                              style={{ marginLeft: 4, fontSize: 9.5, padding: "0 4px" }}
                            >
                              FS↑
                            </span>
                          )}
                        </td>
                        <td>
                          <span
                            className={`pill ${
                              r.status === "MUT" || r.status === "FS"
                                ? "err"
                                : r.status === "MIXED" || r.status === "INDEL"
                                  ? "warn"
                                  : r.status === "NO_CALL"
                                    ? ""
                                    : "ok"
                            }`}
                            style={{ fontFamily: "var(--f-mono)", fontSize: 11 }}
                          >
                            {r.genotype}
                          </span>
                        </td>
                        <td className="num" style={{ fontFamily: "var(--f-mono)", fontSize: 11.5 }}>
                          {(r.mutantWsaf * 100).toFixed(0)}%
                        </td>
                        <td className="num" style={{ fontFamily: "var(--f-mono)", fontSize: 11.5 }}>
                          {r.totalReads}
                        </td>
                        <td style={{ fontFamily: "var(--f-mono)", fontSize: 11, color: "var(--fg-2)" }}>
                          {r.aaCounts}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </aside>
        )}
      </div>

      {/* Collapsible Phased Multi-Codon Haplotypes */}
      {phasedHaplotypes.length > 0 && (
        <div className="panel" style={{ padding: "10px 14px" }}>
          <button
            type="button"
            className="inspector-collapse-toggle"
            style={{ width: "100%", justifyContent: "space-between", fontWeight: 600 }}
            onClick={() => setShowPhased((v) => !v)}
          >
            <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
              {showPhased ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
              Phased Multi-Codon Haplotypes ({phasedHaplotypes.length} distinct within-amplicon haplotypes)
            </span>
          </button>
          {showPhased && (
            <div style={{ overflowX: "auto", marginTop: 10 }}>
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Gene</th>
                    <th>Codons</th>
                    <th>Ref</th>
                    <th>Observed Haplotype</th>
                    <th className="num">Samples</th>
                    <th className="num">Total Reads</th>
                    <th>Notes</th>
                  </tr>
                </thead>
                <tbody>
                  {phasedHaplotypes.slice(0, 60).map((h) => (
                    <tr key={h.key}>
                      <td style={{ fontFamily: "var(--f-mono)", fontWeight: 600 }}>{h.gene}</td>
                      <td style={{ fontFamily: "var(--f-mono)", fontSize: 12 }}>{h.positions}</td>
                      <td style={{ fontFamily: "var(--f-mono)", fontSize: 12, color: "var(--fg-2)" }}>{h.refMhap}</td>
                      <td style={{ fontFamily: "var(--f-mono)", fontWeight: h.effect === "alt" ? 600 : 400 }}>{h.mhap}</td>
                      <td className="num">{h.samples.size}</td>
                      <td className="num">{h.totalReads.toLocaleString()}</td>
                      <td style={{ fontSize: 12 }}>
                        {h.chimeraSamples.size > 0 ? (
                          <span className="pill warn">chimera in {h.chimeraSamples.size}</span>
                        ) : (
                          <span style={{ color: "var(--fg-3)" }}>{h.effect}</span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* Collapsible Novel CDS Mutations */}
      {novelVariants.length > 0 && (
        <div className="panel" style={{ padding: "10px 14px" }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
            <button
              type="button"
              className="inspector-collapse-toggle"
              style={{ fontWeight: 600 }}
              onClick={() => setShowNovel((v) => !v)}
            >
              {showNovel ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
              <span>
                Novel CDS Mutations Outside Curated List ({novelVariants.length} distinct nonsyn/stop/indel variants)
              </span>
            </button>
            {varEntry && (
              <button
                type="button"
                className="btn ghost sm"
                onClick={() => void handleDownloadOutput(varEntry)}
              >
                <Download size={12} /> aa_variants.tsv
              </button>
            )}
          </div>
          {showNovel && (
            <div style={{ overflowX: "auto", marginTop: 10 }}>
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Gene</th>
                    <th>Mutation</th>
                    <th>Effect</th>
                    <th className="num">Samples</th>
                    <th className="num">Total Reads</th>
                  </tr>
                </thead>
                <tbody>
                  {novelVariants.slice(0, 80).map((v) => (
                    <tr key={v.key}>
                      <td style={{ fontFamily: "var(--f-mono)", fontWeight: 600 }}>{v.gene}</td>
                      <td style={{ fontFamily: "var(--f-mono)" }}>
                        {v.refAa}
                        {v.aaPosition}
                        {v.aa}
                      </td>
                      <td>
                        <span className={`pill ${v.effect === "stop" || v.effect === "frameshift" ? "err" : "warn"}`}>
                          {v.effect}
                        </span>
                      </td>
                      <td className="num">{v.samples.size}</td>
                      <td className="num">{v.totalReads.toLocaleString()}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

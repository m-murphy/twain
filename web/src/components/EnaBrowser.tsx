import { useEffect, useMemo, useRef, useState } from "react";
import { CheckCircle2, Globe, Loader2, Search } from "lucide-react";
import { classifyAccessions } from "../lib/ena/accessions";
import { resolveEnaAccessions, type EnaCatalog, type EnaRun } from "../lib/ena/catalog";
import { enaStagePayload } from "../lib/ena/staging";
import { CHEMISTRY_HINT_LABELS } from "../lib/ena/chemistry";
import { isAbortError } from "../lib/abort";
import { formatBytes } from "../lib/format";
import type { StagePayload } from "../sources/staging";

interface EnaBrowserProps {
  onStage(payload: StagePayload): void;
  stagedCount: number;
}

const pillStyle = { fontSize: 10.5, padding: "1px 6px" } as const;

function RunRow({ run }: { run: EnaRun }) {
  const ok = run.availability === "ok";
  const chemistry = run.chemistryHint ? CHEMISTRY_HINT_LABELS[run.chemistryHint] : "chemistry auto";
  const details = [run.sampleAlias || run.sampleTitle, run.instrumentModel, chemistry, run.libraryLayout, formatBytes(run.totalBytes)]
    .filter(Boolean)
    .join(" · ");
  return (
    <div className={`bs-dataset-row ${ok ? "" : "disabled"}`} style={{ cursor: "default" }}>
      <div className="bs-list-main">
        <span className="bs-dataset-name">{run.runAccession}</span>
        <span className="bs-list-sub">{details}</span>
        {!ok && <span className="bs-list-sub">{run.reason}</span>}
      </div>
      {ok ? (
        <span className="pill ok" style={pillStyle}>
          Paired
        </span>
      ) : (
        <span className="pill warn" style={pillStyle}>
          {run.availability === "single-end"
            ? "Single-end"
            : run.availability === "no-public-fastq"
              ? "No public FASTQ"
              : "Unexpected files"}
        </span>
      )}
    </div>
  );
}

export function EnaBrowser({ onStage, stagedCount }: EnaBrowserProps) {
  const [text, setText] = useState("");
  const [loading, setLoading] = useState(false);
  const [catalog, setCatalog] = useState<EnaCatalog | null>(null);
  const [error, setError] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => () => abortRef.current?.abort(), []);

  const typed = useMemo(() => classifyAccessions(text), [text]);
  const stageable = catalog?.runs.filter((r) => r.availability === "ok") ?? [];

  const lookUp = async () => {
    abortRef.current?.abort();
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    setLoading(true);
    setError(null);
    try {
      setCatalog(await resolveEnaAccessions(text, { signal: ctrl.signal }));
    } catch (err) {
      if (!isAbortError(err)) setError(`ENA lookup failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      if (abortRef.current === ctrl) setLoading(false);
    }
  };

  return (
    <div className="bs-panel">
      <div className="bs-header">
        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <Globe size={16} style={{ color: "var(--brand)" }} />
          <span style={{ fontWeight: 600, fontSize: 13.5 }}>Public archive (ENA / SRA)</span>
        </div>
        <span className="pill brand">No sign-in</span>
      </div>

      <div style={{ fontSize: 12.5, color: "var(--fg-2)", lineHeight: 1.5 }}>
        Paste ENA, SRA or DDBJ run accessions (<code>SRR…</code>, <code>ERR…</code>, <code>DRR…</code>). twain looks
        them up in the ENA Portal API and, when you start the run, downloads the public paired{" "}
        <code>.fastq.gz</code> files from <code>ftp.sra.ebi.ac.uk</code> straight into this browser. Data only flows in;
        nothing is uploaded.
      </div>

      <textarea
        className="bs-input"
        style={{ height: "auto", minHeight: 64, padding: "8px 10px", resize: "vertical" }}
        rows={3}
        value={text}
        onChange={(e) => setText(e.target.value)}
        placeholder="SRR11867614 SRR11867613"
        aria-label="ENA run accessions"
        spellCheck={false}
      />

      {typed.invalid.length > 0 && (
        <div className="bs-list-sub" style={{ color: "var(--warn)" }}>
          Not an accession, skipped: {typed.invalid.join(", ")}
        </div>
      )}

      <div className="bs-footer" style={{ paddingTop: 0 }}>
        <span className="bs-list-sub">
          {typed.accessions.length} accession{typed.accessions.length === 1 ? "" : "s"} recognised
        </span>
        <button
          type="button"
          className="btn"
          disabled={loading || typed.accessions.length === 0}
          onClick={() => void lookUp()}
        >
          {loading ? <Loader2 size={14} className="spin" /> : <Search size={14} />}
          {loading ? "Looking up…" : "Look up runs"}
        </button>
      </div>

      {error && <div className="alert-banner err">{error}</div>}

      {catalog && catalog.errors.length > 0 && (
        <div className="alert-banner err">
          {catalog.errors.map((e) => (
            <div key={e.accession}>{e.message}</div>
          ))}
        </div>
      )}

      {catalog && catalog.runs.length > 0 && (
        <>
          <div className="bs-list">
            {catalog.runs.map((r) => (
              <RunRow key={r.runAccession} run={r} />
            ))}
          </div>
          <div className="bs-footer">
            <div style={{ fontSize: 11.5, color: "var(--fg-2)" }}>
              {stagedCount > 0 ? (
                <span style={{ display: "inline-flex", alignItems: "center", gap: 5, color: "var(--ok)" }}>
                  <CheckCircle2 size={13} /> {stagedCount} paired samples staged below
                </span>
              ) : (
                `${stageable.length} of ${catalog.runs.length} runs can be staged`
              )}
            </div>
            <button
              type="button"
              className="btn primary"
              disabled={stageable.length === 0}
              onClick={() => onStage(enaStagePayload(catalog.runs))}
            >
              <Globe size={14} />
              Stage {stageable.length} run{stageable.length === 1 ? "" : "s"}
            </button>
          </div>
        </>
      )}
    </div>
  );
}

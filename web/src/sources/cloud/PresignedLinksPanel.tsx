import { useEffect, useMemo, useRef, useState } from "react";
import { CheckCircle2, Download, FileUp, Link2, Loader2 } from "lucide-react";
import { isOriginAllowed } from "../../lib/csp/allowed";
import { formatBytes, triggerDownload } from "../../lib/format";
import { isAbortError } from "../../lib/abort";
import { checkLinks, type LinkCheckResult } from "../../lib/cloud/linkCheck";
import {
  linksExpiringBeforeReach,
  REACH_FLOOR_MS,
  REACH_THROUGHPUT_BYTES_PER_SEC,
  type ReachWarning,
} from "../../lib/cloud/linkReach";
import {
  DELIVERY_MANIFEST_TEMPLATE_NAME,
  buildDeliveryManifestTemplate,
  parseDeliveryManifest,
  type DeliveryManifest,
} from "../../lib/cloud/deliveryManifest";
import type { FetchDiagnosis } from "../../lib/cloud/fetchDiagnosis";
import { manifestMetadataLayer, sampleSheetUrlLayer } from "../../lib/cloud/manifestLayers";
import { buildPresignedStage } from "../../lib/cloud/presignedStaging";
import { fetchRemoteText } from "../../lib/cloud/remoteText";
import { cloudStagingHandoff } from "../../lib/cloud/stagingHandoff";
import type { UrlListParseResult } from "../../lib/cloud/urlList";
import type { SampleSheetLayer } from "../../lib/sampleSheetMerge";
import { presignedLinkStore } from "../../lib/remote/presignedLinkStore";
import type { FastqSourceTabProps } from "../sourceTab";
import { CLOUD_SOURCE_LABEL } from "./cloudMode";
import { DiagnosisSummary, type DiagnosedItem } from "./DiagnosisSummary";
import { plural } from "../../lib/cloud/plural";

type CheckResult = Omit<LinkCheckResult, "id">;

/** Producer kind that receives this panel's layers (see `sampleSheet/producers/deliveryManifest.ts`). */
const MANIFEST_CONSUMER = "delivery-manifest";

type SheetState =
  | { status: "loading" }
  | { status: "ok"; text: string }
  | { status: "failed"; diagnosis: FetchDiagnosis }
  | { status: "too-large" };

const FORMAT_LABELS: Record<DeliveryManifest["format"], string> = {
  tsv: "TSV manifest",
  csv: "CSV manifest",
  json: "JSON manifest",
  "url-list": "Link list",
};

function originOf(uri: string): string {
  try {
    return new URL(uri).origin;
  } catch {
    return uri;
  }
}

/** "40 min", "3 h", "2 d". */
function formatSpan(ms: number): string {
  const mins = Math.round(ms / 60_000);
  if (mins < 90) return `${mins} min`;
  const hours = mins / 60;
  if (hours < 48) return `${Math.round(hours)} h`;
  return `${Math.round(hours / 24)} d`;
}

function formatExpiry(r: CheckResult, now: number): string | null {
  if (r.expiry === undefined) return null;
  return r.expiry <= now ? "expired" : `expires in ${formatSpan(r.expiry - now)}`;
}

const REACH_ASSUMPTION = `${formatBytes(REACH_THROUGHPUT_BYTES_PER_SEC)}/s after ${formatSpan(REACH_FLOOR_MS)} to start`;

function reachWarningText(w: ReachWarning, now: number): string {
  return `${w.name}: expires in ${formatSpan(w.expiry - now)}, reached in about ${formatSpan(w.reachMs)}`;
}

function skippedSummary(list: UrlListParseResult): string | null {
  if (list.skippedCount === 0) return null;
  const notFastq = list.skipped.filter((s) => s.reason === "not-fastq").map((s) => s.label!);
  const parts = [`Skipped ${plural(list.skippedCount, "line")} (blank, comments, text without a link`];
  if (notFastq.length > 0) parts.push(`, non-FASTQ: ${notFastq.join(", ")}`);
  return `${parts.join("")}).`;
}

function ManifestProblems({ manifest }: { manifest: DeliveryManifest }) {
  // URL lists keep their own banners below; this lists manifest rows.
  if (manifest.format === "url-list" || manifest.problems.length === 0) return null;
  return (
    <div className="alert-banner warn">
      <div>
        <b>
          {plural(manifest.problems.length, "manifest problem")}; the other rows still stage.
        </b>
        <ul className="cloud-problems">
          {manifest.problems.map((p, i) => (
            <li key={i}>
              {p.row > 0 && <span className="cloud-mono">{manifest.format === "json" ? `Entry ${p.row}` : `Row ${p.row}`}: </span>}
              {p.message}
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}

function SheetStatus({ manifest, sheet }: { manifest: DeliveryManifest; sheet: SheetState | null }) {
  if (!manifest.sampleSheet || !sheet) return null;
  const name = manifest.sampleSheet.fileName;
  if (sheet.status === "loading") {
    return (
      <div className="cloud-hint">
        <Loader2 size={12} className="spin" /> Fetching sample sheet {name}…
      </div>
    );
  }
  if (sheet.status === "ok") {
    return (
      <div className="cloud-hint">
        Sample sheet <span className="cloud-mono">{name}</span> fetched; it is offered for review in Sample sheets after
        staging.
      </div>
    );
  }
  if (sheet.status === "too-large") {
    return <div className="alert-banner warn">Sample sheet {name} is over 5 MB, so it was skipped. Check the link.</div>;
  }
  return null; // Failures are listed with the link diagnoses.
}

function MateStatus({
  name,
  result,
  now,
  expiresFirst,
}: {
  name: string;
  result: CheckResult | undefined;
  now: number;
  /** The link expires before the run is estimated to reach it. */
  expiresFirst: boolean;
}) {
  const expiry = result ? formatExpiry(result, now) : null;
  let pill: { cls: string; text: string };
  if (!result) pill = { cls: "", text: "checking…" };
  else if (result.diagnosis) pill = { cls: "err", text: result.diagnosis.title };
  else if (expiresFirst) pill = { cls: "warn", text: "may expire first" };
  else pill = { cls: "ok", text: "ok" };
  return (
    <div className="cloud-mate">
      <span className="bs-dataset-name" title={name}>
        {name}
      </span>
      <span className="bs-dataset-size">{result ? (result.size === null ? "size unknown" : formatBytes(result.size)) : ""}</span>
      {expiry && <span className="bs-dataset-size">{expiry}</span>}
      <span className={`pill ${pill.cls}`}>{pill.text}</span>
    </div>
  );
}

/** Presigned links mode: paste → parse and pair → link check with diagnostics → stage. */
export function PresignedLinksPanel({ onStage, onError, stagedCount }: FastqSourceTabProps) {
  const [text, setText] = useState("");
  const [manifestName, setManifestName] = useState<string | null>(null);
  const [parsed, setParsed] = useState<DeliveryManifest | null>(null);
  const [sheet, setSheet] = useState<SheetState | null>(null);
  const [results, setResults] = useState<Map<string, CheckResult>>(new Map());
  const [checking, setChecking] = useState(false);
  const [checkedAt, setCheckedAt] = useState(() => Date.now());
  const [excluded, setExcluded] = useState<Array<{ sample: string; files: string[] }>>([]);
  const abortRef = useRef<AbortController | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  useEffect(() => () => abortRef.current?.abort(), []);

  const runCheck = async (source: string) => {
    abortRef.current?.abort();
    const ctl = new AbortController();
    abortRef.current = ctl;
    onError(null);
    setExcluded([]);

    const manifest = parseDeliveryManifest(source);
    setParsed(manifest);
    setResults(new Map());
    setSheet(manifest.sampleSheet ? { status: "loading" } : null);
    const links = manifest.pairs.flatMap((p) => [p.r1, p.r2]);
    if (links.length === 0 && !manifest.sampleSheet) return;

    // CSP blocks that the registry check misses still surface as violation events.
    const violations = new Set<string>();
    const onViolation = (e: SecurityPolicyViolationEvent) => violations.add(originOf(e.blockedURI));
    document.addEventListener("securitypolicyviolation", onViolation);
    setChecking(true);
    const sheetFetch = manifest.sampleSheet
      ? fetchRemoteText(
          { url: manifest.sampleSheet.url, name: manifest.sampleSheet.fileName },
          {
            isAllowed: (url) => isOriginAllowed(url),
            cspViolationObserved: (url) => violations.has(originOf(url)),
            signal: ctl.signal,
          }
        ).then((r) => {
          if (ctl.signal.aborted) return;
          if (r.kind === "ok") setSheet({ status: "ok", text: r.text });
          else if (r.kind === "too-large") setSheet({ status: "too-large" });
          else setSheet({ status: "failed", diagnosis: r.diagnosis });
        })
      : Promise.resolve();
    try {
      const linkCheck = checkLinks(
        links.map((l, i) => ({ id: String(i), url: l.url, name: l.fileName })),
        {
          isAllowed: (url) => isOriginAllowed(url),
          cspViolationObserved: (url) => violations.has(originOf(url)),
          signal: ctl.signal,
          onResult: ({ id, ...r }) => {
            const link = links[Number(id)]!;
            setResults((prev) => new Map(prev).set(link.url, r));
          },
        }
      );
      await Promise.all([linkCheck, sheetFetch]);
      setCheckedAt(Date.now());
    } catch (err) {
      if (!isAbortError(err)) onError("The link check failed unexpectedly. Try again.");
    } finally {
      document.removeEventListener("securitypolicyviolation", onViolation);
      if (abortRef.current === ctl) setChecking(false);
    }
  };

  const summary = useMemo(() => {
    if (!parsed) return null;
    const pairs = parsed.pairs;
    const ready = pairs.filter((p) => {
      const a = results.get(p.r1.url);
      const b = results.get(p.r2.url);
      return a && b && !a.diagnosis && !b.diagnosis;
    });
    const knownBytes = ready.reduce(
      (acc, p) => acc + (results.get(p.r1.url)?.size ?? 0) + (results.get(p.r2.url)?.size ?? 0),
      0
    );
    const unknownSizes = ready.some((p) => results.get(p.r1.url)?.size == null || results.get(p.r2.url)?.size == null);
    const failures: DiagnosedItem[] = pairs
      .flatMap((p) => [p.r1, p.r2])
      .flatMap((l) => {
        const d = results.get(l.url)?.diagnosis;
        return d ? [{ name: l.fileName, diagnosis: d }] : [];
      });
    if (sheet?.status === "failed" && parsed.sampleSheet) {
      failures.push({ name: parsed.sampleSheet.fileName, diagnosis: sheet.diagnosis });
    }
    // Only pairs that will stage are queued, in staging order.
    const reachWarnings = linksExpiringBeforeReach(
      ready.map((p) =>
        [p.r1, p.r2].map((l) => {
          const r = results.get(l.url);
          return { name: l.fileName, bytes: r?.size ?? null, ...(r?.expiry !== undefined ? { expiry: r.expiry } : {}) };
        })
      ),
      checkedAt
    );
    const expiresFirst = new Set(reachWarnings.map((w) => (w.mate === 0 ? ready[w.pair]?.r1.url : ready[w.pair]?.r2.url)));
    return { ready, knownBytes, unknownSizes, failures, reachWarnings, expiresFirst };
  }, [parsed, results, sheet, checkedAt]);

  const stage = () => {
    if (!parsed) return;
    const result = buildPresignedStage(parsed.pairs, results, presignedLinkStore);
    setExcluded(result.excluded);
    if (result.pairs.length === 0) {
      onError("No pair passed the link check. Fix the problems listed below, then check again.");
      return;
    }
    // Hand the manifest's sample-sheet layers to the delivery-manifest producer before staging.
    const samples = result.pairs.map((p) => p.sample);
    const layers: SampleSheetLayer[] = [];
    const meta = manifestMetadataLayer(parsed.metadata, manifestName ?? "Delivery manifest", samples);
    if (meta) layers.push(meta);
    if (sheet?.status === "ok" && parsed.sampleSheet) {
      const sheetLayer = sampleSheetUrlLayer(sheet.text, parsed.sampleSheet);
      if (sheetLayer) layers.push(sheetLayer);
    }
    cloudStagingHandoff.set(MANIFEST_CONSUMER, samples, layers);
    onStage({
      pairs: result.pairs,
      sourceLabel: CLOUD_SOURCE_LABEL,
      inputSourceHints: { mode: "presigned-links", ...(manifestName ? { manifest: manifestName } : {}) },
    });
  };

  const list = parsed?.urlList;
  const skipped = list ? skippedSummary(list) : null;
  const insecure = list?.rejected.filter((r) => r.reason === "insecure") ?? [];
  const invalid = list?.rejected.filter((r) => r.reason === "invalid") ?? [];
  const duplicates = list?.rejected.filter((r) => r.reason === "duplicate") ?? [];

  const reset = () => {
    abortRef.current?.abort();
    setText("");
    setManifestName(null);
    setParsed(null);
    setSheet(null);
    setResults(new Map());
    setExcluded([]);
  };

  const loadManifest = async (file: File) => {
    try {
      const content = await file.text();
      setText(content);
      setManifestName(file.name);
      await runCheck(content);
    } catch {
      onError(`Couldn't read ${file.name}.`);
    }
  };

  return (
    <div className="bs-panel">
      <div className="bs-header">
        <div style={{ fontWeight: 550, fontSize: 14 }}>
          <Link2 size={14} style={{ verticalAlign: -2 }} /> Paste presigned links or upload a manifest
        </div>
        {stagedCount > 0 && <span className="pill ok">{plural(stagedCount, "pair")} staged</span>}
      </div>
      <div className="cloud-hint">
        One HTTPS link per line, or paste the whole delivery email. twain pairs <code>*_R1</code> / <code>*_R2</code>{" "}
        files by name, checks every link, and keeps the links in memory only. Reloading the page forgets them. A
        delivery manifest (TSV, CSV or JSON with <code>sample</code>, R1 and R2 link columns) sets sample names and
        metadata such as wells, plates, roles and densities.
      </div>
      <textarea
        className="cloud-textarea"
        value={text}
        onChange={(e) => {
          setText(e.target.value);
          setManifestName(null);
        }}
        placeholder={"https://bucket.s3.amazonaws.com/run1/S1_L001_R1_001.fastq.gz?X-Amz-...\nhttps://bucket.s3.amazonaws.com/run1/S1_L001_R2_001.fastq.gz?X-Amz-..."}
        spellCheck={false}
        autoComplete="off"
        rows={6}
        aria-label="Presigned links"
      />
      <div className="bs-select-bar">
        <div className="cloud-hint">
          {parsed &&
            (parsed.urlList
              ? `${plural(parsed.urlList.links.length, "FASTQ link")} · ${plural(parsed.pairs.length, "pair")}`
              : `${manifestName ?? FORMAT_LABELS[parsed.format]} · ${plural(parsed.pairs.length, "pair")}${
                  parsed.metadata.length > 0 ? ` · metadata for ${plural(parsed.metadata.length, "sample")}` : ""
                }`)}
        </div>
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
          <button
            type="button"
            className="btn sm ghost"
            title="Download a TSV manifest template"
            onClick={() =>
              triggerDownload(
                new Blob([buildDeliveryManifestTemplate()], { type: "text/tab-separated-values" }),
                DELIVERY_MANIFEST_TEMPLATE_NAME
              )
            }
          >
            <Download size={13} /> Template
          </button>
          <button type="button" className="btn sm" disabled={checking} onClick={() => fileRef.current?.click()}>
            <FileUp size={13} /> Upload manifest
          </button>
          <input
            ref={fileRef}
            type="file"
            accept=".tsv,.csv,.json,.txt"
            style={{ display: "none" }}
            onChange={(e) => {
              const file = e.target.files?.[0];
              e.target.value = "";
              if (file) void loadManifest(file);
            }}
          />
          {text && (
            <button type="button" className="btn sm ghost" onClick={reset}>
              Clear
            </button>
          )}
          <button type="button" className="btn primary" disabled={!text.trim() || checking} onClick={() => void runCheck(text)}>
            {checking ? <Loader2 size={14} className="spin" /> : <CheckCircle2 size={14} />} {parsed ? "Check again" : "Check links"}
          </button>
        </div>
      </div>

      {parsed && <ManifestProblems manifest={parsed} />}
      {parsed && <SheetStatus manifest={parsed} sheet={sheet} />}
      {skipped && <div className="cloud-hint">{skipped}</div>}
      {insecure.length > 0 && (
        <div className="alert-banner err">
          <div>
            <b>Rejected {plural(insecure.length, "plain http:// link")}.</b> twain only downloads over HTTPS so your data is
            never sent unencrypted. Ask your provider for HTTPS links:{" "}
            <span className="cloud-mono">{insecure.map((r) => r.label).join(", ")}</span>
          </div>
        </div>
      )}
      {invalid.length > 0 && (
        <div className="alert-banner err">
          <div>
            Couldn't read {plural(invalid.length, "link")} on line{invalid.length === 1 ? "" : "s"}{" "}
            {invalid.map((r) => r.line).join(", ")}.
          </div>
        </div>
      )}
      {duplicates.length > 0 && (
        <div className="cloud-hint">Ignored {plural(duplicates.length, "duplicate link")}: {duplicates.map((r) => r.label).join(", ")}.</div>
      )}
      {parsed && (parsed.orphans.length > 0 || parsed.unpaired.length > 0) && (
        <div className="alert-banner warn">
          <div>
            {parsed.orphans.length > 0 && (
              <div>
                <b>Missing mate</b> for {plural(parsed.orphans.length, "file")}; ask your provider for the other read:{" "}
                <span className="cloud-mono">{parsed.orphans.join(", ")}</span>
              </div>
            )}
            {parsed.unpaired.length > 0 && (
              <div>
                <b>No R1/R2 in the name</b>, not staged: <span className="cloud-mono">{parsed.unpaired.join(", ")}</span>
              </div>
            )}
          </div>
        </div>
      )}

      {parsed && parsed.pairs.length > 0 && (
        <div className="bs-list cloud-results">
          {parsed.pairs.map((p) => (
            <div key={p.sample} className="cloud-pair">
              <div className="bs-list-title">{p.sample}</div>
              <MateStatus
                name={p.r1.fileName}
                result={results.get(p.r1.url)}
                now={checkedAt}
                expiresFirst={summary?.expiresFirst.has(p.r1.url) ?? false}
              />
              <MateStatus
                name={p.r2.fileName}
                result={results.get(p.r2.url)}
                now={checkedAt}
                expiresFirst={summary?.expiresFirst.has(p.r2.url) ?? false}
              />
            </div>
          ))}
        </div>
      )}

      {summary && summary.reachWarnings.length > 0 && (
        <div className="alert-banner warn">
          <div>
            <b>
              {plural(summary.reachWarnings.length, "link")} may expire before the run reaches{" "}
              {summary.reachWarnings.length === 1 ? "it" : "them"}.
            </b>{" "}
            twain estimates when each pair is reached from the data queued ahead of it, at a conservative {REACH_ASSUMPTION}.
            Request fresh links or stage a smaller batch first:
            <ul className="cloud-problems">
              {summary.reachWarnings.map((w) => (
                <li key={`${w.pair}:${w.mate}`}>{reachWarningText(w, checkedAt)}</li>
              ))}
            </ul>
          </div>
        </div>
      )}
      {summary && <DiagnosisSummary items={summary.failures} access="read-only" />}
      {excluded.length > 0 && (
        <div className="cloud-hint">
          Not staged ({plural(excluded.length, "sample")} with a failing link): {excluded.map((e) => e.sample).join(", ")}.
        </div>
      )}

      {summary && !checking && parsed && parsed.pairs.length > 0 && (
        <div className="bs-footer">
          <span className="cloud-hint">
            {plural(summary.ready.length, "pair")} ready
            {summary.ready.length > 0 &&
              ` · ${formatBytes(summary.knownBytes)}${summary.unknownSizes ? " known (some sizes unknown; ETA uses known sizes)" : ""}`}
          </span>
          <button type="button" className="btn primary" disabled={summary.ready.length === 0} onClick={stage}>
            Stage {plural(summary.ready.length, "pair")}
          </button>
        </div>
      )}
    </div>
  );
}

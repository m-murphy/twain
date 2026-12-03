import { useEffect, useMemo, useRef, useState } from "react";
import { CheckCircle2, Link2, Loader2 } from "lucide-react";
import { isOriginAllowed } from "../../lib/csp/allowed";
import { formatBytes } from "../../lib/format";
import { isAbortError } from "../../lib/abort";
import { checkLinks, type LinkCheckResult } from "../../lib/cloud/linkCheck";
import { pairParsedLinks, buildPresignedStage, type LinkCheckResults, type PresignedLinkPlan } from "../../lib/cloud/presignedStaging";
import { parseUrlList, type UrlListParseResult } from "../../lib/cloud/urlList";
import { presignedLinkStore } from "../../lib/remote/presignedLinkStore";
import type { FastqSourceTabProps } from "../sourceTab";
import { CLOUD_SOURCE_LABEL } from "./cloudMode";
import { DiagnosisSummary, type DiagnosedItem } from "./DiagnosisSummary";

type CheckResult = Omit<LinkCheckResult, "id">;

interface Parsed {
  list: UrlListParseResult;
  plan: PresignedLinkPlan;
}

function originOf(uri: string): string {
  try {
    return new URL(uri).origin;
  } catch {
    return uri;
  }
}

function formatExpiry(r: CheckResult, now: number): string | null {
  if (r.expiry === undefined) return null;
  const mins = Math.round((r.expiry - now) / 60_000);
  if (mins <= 0) return "expired";
  if (mins < 90) return `expires in ${mins} min`;
  const hours = mins / 60;
  if (hours < 48) return `expires in ${Math.round(hours)} h`;
  return `expires in ${Math.round(hours / 24)} d`;
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

function skippedSummary(list: UrlListParseResult): string | null {
  if (list.skippedCount === 0) return null;
  const notFastq = list.skipped.filter((s) => s.reason === "not-fastq").map((s) => s.label!);
  const parts = [`Skipped ${plural(list.skippedCount, "line")} (blank, comments, text without a link`];
  if (notFastq.length > 0) parts.push(`, non-FASTQ: ${notFastq.join(", ")}`);
  return `${parts.join("")}).`;
}

function MateStatus({ name, result, now }: { name: string; result: CheckResult | undefined; now: number }) {
  const expiry = result ? formatExpiry(result, now) : null;
  let pill: { cls: string; text: string };
  if (!result) pill = { cls: "", text: "checking…" };
  else if (result.diagnosis) pill = { cls: "err", text: result.diagnosis.title };
  else if (result.expiryStatus === "soon") pill = { cls: "warn", text: "expires soon" };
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
  const [parsed, setParsed] = useState<Parsed | null>(null);
  const [results, setResults] = useState<Map<string, CheckResult>>(new Map());
  const [checking, setChecking] = useState(false);
  const [checkedAt, setCheckedAt] = useState(() => Date.now());
  const [excluded, setExcluded] = useState<Array<{ sample: string; files: string[] }>>([]);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => () => abortRef.current?.abort(), []);

  const runCheck = async () => {
    abortRef.current?.abort();
    const ctl = new AbortController();
    abortRef.current = ctl;
    onError(null);
    setExcluded([]);

    const list = parseUrlList(text);
    const plan = pairParsedLinks(list.links);
    setParsed({ list, plan });
    setResults(new Map());
    const links = plan.pairs.flatMap((p) => [p.r1, p.r2]);
    if (links.length === 0) return;

    // CSP blocks that the registry check misses still surface as violation events.
    const violations = new Set<string>();
    const onViolation = (e: SecurityPolicyViolationEvent) => violations.add(originOf(e.blockedURI));
    document.addEventListener("securitypolicyviolation", onViolation);
    setChecking(true);
    try {
      await checkLinks(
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
      setCheckedAt(Date.now());
    } catch (err) {
      if (!isAbortError(err)) onError("The link check failed unexpectedly. Try again.");
    } finally {
      document.removeEventListener("securitypolicyviolation", onViolation);
      if (abortRef.current === ctl) setChecking(false);
    }
  };

  const allResults: LinkCheckResults = results;
  const summary = useMemo(() => {
    if (!parsed) return null;
    const pairs = parsed.plan.pairs;
    const ready = pairs.filter((p) => {
      const a = allResults.get(p.r1.url);
      const b = allResults.get(p.r2.url);
      return a && b && !a.diagnosis && !b.diagnosis;
    });
    const knownBytes = ready.reduce(
      (acc, p) => acc + (allResults.get(p.r1.url)?.size ?? 0) + (allResults.get(p.r2.url)?.size ?? 0),
      0
    );
    const unknownSizes = ready.some((p) => allResults.get(p.r1.url)?.size == null || allResults.get(p.r2.url)?.size == null);
    const failures: DiagnosedItem[] = pairs
      .flatMap((p) => [p.r1, p.r2])
      .flatMap((l) => {
        const d = allResults.get(l.url)?.diagnosis;
        return d ? [{ name: l.fileName, diagnosis: d }] : [];
      });
    const soon = pairs
      .flatMap((p) => [p.r1, p.r2])
      .filter((l) => {
        const r = allResults.get(l.url);
        return r && !r.diagnosis && r.expiryStatus === "soon";
      })
      .map((l) => l.fileName);
    return { ready, knownBytes, unknownSizes, failures, soon };
  }, [parsed, allResults]);

  const stage = () => {
    if (!parsed) return;
    const result = buildPresignedStage(parsed.plan.pairs, results, presignedLinkStore);
    setExcluded(result.excluded);
    if (result.pairs.length === 0) {
      onError("No pair passed the link check. Fix the problems listed below, then check again.");
      return;
    }
    onStage({ pairs: result.pairs, sourceLabel: CLOUD_SOURCE_LABEL, inputSourceHints: { mode: "presigned-links" } });
  };

  const skipped = parsed ? skippedSummary(parsed.list) : null;
  const insecure = parsed?.list.rejected.filter((r) => r.reason === "insecure") ?? [];
  const invalid = parsed?.list.rejected.filter((r) => r.reason === "invalid") ?? [];
  const duplicates = parsed?.list.rejected.filter((r) => r.reason === "duplicate") ?? [];

  return (
    <div className="bs-panel">
      <div className="bs-header">
        <div style={{ fontWeight: 550, fontSize: 14 }}>
          <Link2 size={14} style={{ verticalAlign: -2 }} /> Paste presigned links
        </div>
        {stagedCount > 0 && <span className="pill ok">{plural(stagedCount, "pair")} staged</span>}
      </div>
      <div className="cloud-hint">
        One HTTPS link per line, or paste the whole delivery email. twain pairs <code>*_R1</code> / <code>*_R2</code>{" "}
        files by name, checks every link, and keeps the links in memory only. Reloading the page forgets them.
      </div>
      <textarea
        className="cloud-textarea"
        value={text}
        onChange={(e) => setText(e.target.value)}
        placeholder={"https://bucket.s3.amazonaws.com/run1/S1_L001_R1_001.fastq.gz?X-Amz-...\nhttps://bucket.s3.amazonaws.com/run1/S1_L001_R2_001.fastq.gz?X-Amz-..."}
        spellCheck={false}
        autoComplete="off"
        rows={6}
        aria-label="Presigned links"
      />
      <div className="bs-select-bar">
        <div className="cloud-hint">
          {parsed &&
            `${plural(parsed.list.links.length, "FASTQ link")} · ${plural(parsed.plan.pairs.length, "pair")}`}
        </div>
        <div style={{ display: "flex", gap: 8 }}>
          {text && (
            <button
              type="button"
              className="btn sm ghost"
              onClick={() => {
                abortRef.current?.abort();
                setText("");
                setParsed(null);
                setResults(new Map());
                setExcluded([]);
              }}
            >
              Clear
            </button>
          )}
          <button type="button" className="btn primary" disabled={!text.trim() || checking} onClick={() => void runCheck()}>
            {checking ? <Loader2 size={14} className="spin" /> : <CheckCircle2 size={14} />} {parsed ? "Check again" : "Check links"}
          </button>
        </div>
      </div>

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
      {parsed && (parsed.plan.orphans.length > 0 || parsed.plan.unpaired.length > 0) && (
        <div className="alert-banner warn">
          <div>
            {parsed.plan.orphans.length > 0 && (
              <div>
                <b>Missing mate</b> for {plural(parsed.plan.orphans.length, "file")}; ask your provider for the other read:{" "}
                <span className="cloud-mono">{parsed.plan.orphans.join(", ")}</span>
              </div>
            )}
            {parsed.plan.unpaired.length > 0 && (
              <div>
                <b>No R1/R2 in the name</b>, not staged: <span className="cloud-mono">{parsed.plan.unpaired.join(", ")}</span>
              </div>
            )}
          </div>
        </div>
      )}

      {parsed && parsed.plan.pairs.length > 0 && (
        <div className="bs-list cloud-results">
          {parsed.plan.pairs.map((p) => (
            <div key={p.sample} className="cloud-pair">
              <div className="bs-list-title">{p.sample}</div>
              <MateStatus name={p.r1.fileName} result={results.get(p.r1.url)} now={checkedAt} />
              <MateStatus name={p.r2.fileName} result={results.get(p.r2.url)} now={checkedAt} />
            </div>
          ))}
        </div>
      )}

      {summary && summary.soon.length > 0 && (
        <div className="alert-banner warn">
          <div>
            <b>{plural(summary.soon.length, "link")} expire within 2 hours.</b> A long run may not reach them before they stop
            working. Request fresh links or stage a smaller batch first:{" "}
            <span className="cloud-mono">{summary.soon.join(", ")}</span>
          </div>
        </div>
      )}
      {summary && <DiagnosisSummary items={summary.failures} access="read-only" />}
      {excluded.length > 0 && (
        <div className="cloud-hint">
          Not staged ({plural(excluded.length, "sample")} with a failing link): {excluded.map((e) => e.sample).join(", ")}.
        </div>
      )}

      {summary && !checking && parsed && parsed.plan.pairs.length > 0 && (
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

import { useMemo, useRef, useState } from "react";
import { FileText, ListChecks, Loader2, X } from "lucide-react";
import { isAbortError } from "../../lib/abort";
import { formatBytes } from "../../lib/format";
import type { S3Connection, S3Object } from "../../lib/s3/client";
import { companionSheetStore } from "../../lib/s3/companionStore";
import { s3CredentialSession } from "../../lib/s3/credentialSession";
import { credentialFailureReason } from "../../lib/s3/errors";
import { isFastqKey, prefixLabel, type PrefixListing } from "../../lib/s3/prefixBrowser";
import {
  buildS3StagePairs,
  filterObjects,
  listFastqsRecursive,
  planS3Selection,
  stagePrefixFor,
  suggestRunName,
} from "../../lib/s3/selection";
import type { FastqSourceTabProps } from "../sourceTab";
import { CLOUD_SOURCE_LABEL } from "./cloudMode";
import { S3PrefixBrowser } from "./S3PrefixBrowser";

/** Object rows rendered at once (the listing itself can be larger). */
const MAX_ROWS = 1000;

const plural = (n: number, word: string) => `${n.toLocaleString()} ${word}${n === 1 ? "" : "s"}`;

export interface S3SelectableBrowserProps extends Pick<FastqSourceTabProps, "onStage" | "onError"> {
  connectionId: string;
  connection: S3Connection;
  prefix: string;
  onNavigate(prefix: string): void;
}

/**
 * The prefix browser with FASTQ selection: checkboxes on FASTQ objects (others greyed), a text or
 * glob filter, "Select all paired FASTQs (recursive)", pair/orphan/size totals, and Stage. The
 * selection is kept across folders, so a delivery can be picked from several prefixes.
 */
export function S3SelectableBrowser({ connectionId, connection, prefix, onNavigate, onStage, onError }: S3SelectableBrowserProps) {
  const [selected, setSelected] = useState<ReadonlyMap<string, S3Object>>(new Map());
  const [filter, setFilter] = useState("");
  const [scan, setScan] = useState<{ scanned: number } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const scanRef = useRef<AbortController | null>(null);

  const plan = useMemo(() => planS3Selection([...selected.values()]), [selected]);

  const update = (fn: (next: Map<string, S3Object>) => void) =>
    setSelected((prev) => {
      const next = new Map(prev);
      fn(next);
      return next;
    });

  const toggle = (o: S3Object) =>
    update((next) => {
      if (next.has(o.key)) next.delete(o.key);
      else next.set(o.key, o);
    });

  const visibleFastqs = (listing: PrefixListing) => filterObjects(listing.objects, filter, listing.prefix).filter((o) => isFastqKey(o.key));

  async function selectRecursive() {
    const client = s3CredentialSession.getClient(connectionId);
    if (!client) return;
    scanRef.current?.abort();
    const ctl = new AbortController();
    scanRef.current = ctl;
    setScan({ scanned: 0 });
    setNotice(null);
    onError(null);
    try {
      const result = await listFastqsRecursive(client, prefix, {
        signal: ctl.signal,
        onProgress: (scanned) => !ctl.signal.aborted && setScan({ scanned }),
      });
      if (ctl.signal.aborted) return;
      const found = planS3Selection(filterObjects(result.objects, filter, prefix));
      update((next) => {
        for (const p of found.pairs) {
          next.set(p.r1.key, p.r1);
          next.set(p.r2.key, p.r2);
        }
      });
      const where = prefix ? `under ${prefix}` : "in the bucket";
      setNotice(
        `Selected ${plural(found.pairs.length, "pair")} ${where}${filter.trim() ? ` matching “${filter.trim()}”` : ""}.` +
          (result.complete ? "" : " The scan stopped early because the prefix is very large; pick a deeper prefix to see everything.")
      );
    } catch (err) {
      if (ctl.signal.aborted || isAbortError(err)) return;
      const reason = credentialFailureReason(err);
      if (reason) s3CredentialSession.markNeedsReconnect(connectionId, reason);
      onError(`Couldn't list ${prefix || "the bucket"}: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      if (scanRef.current === ctl) {
        scanRef.current = null;
        setScan(null);
      }
    }
  }

  function stage() {
    if (plan.pairs.length === 0) {
      onError("Select at least one R1/R2 FASTQ pair to stage.");
      return;
    }
    const keys = plan.pairs.flatMap((p) => [p.r1.key, p.r2.key]);
    const stagePrefix = stagePrefixFor(prefix, keys);
    try {
      const pairs = buildS3StagePairs(plan, { connectionId, connection, prefix: stagePrefix });
      onError(null);
      // The s3-companion producer looks for a sample sheet next to these FASTQs once they are staged.
      companionSheetStore.prepare({
        connectionId,
        connection,
        stagePrefix,
        stagedSampleIds: pairs.map((p) => p.sample),
      });
      onStage({
        pairs,
        sourceLabel: CLOUD_SOURCE_LABEL,
        suggestedRunName: suggestRunName(stagePrefix) ?? connection.bucket,
        inputSourceHints: { mode: "s3-bucket" },
      });
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    }
  }

  const toolbar = (listing: PrefixListing | null) => (
    <div className="bs-filter-row">
      <input
        type="text"
        className="bs-input"
        style={{ flex: 1, minWidth: 160 }}
        value={filter}
        onChange={(e) => setFilter(e.target.value)}
        placeholder="Filter: text, or a glob such as *_R1*.fastq.gz or plate1/*"
        aria-label="Filter objects by text or glob"
        spellCheck={false}
        autoComplete="off"
      />
      <button
        type="button"
        className="btn sm"
        disabled={!listing || visibleFastqs(listing).length === 0}
        onClick={() => listing && update((next) => visibleFastqs(listing).forEach((o) => next.set(o.key, o)))}
        title="Select the FASTQs shown in this folder"
      >
        Select shown
      </button>
      {scan ? (
        <button type="button" className="btn sm" onClick={() => scanRef.current?.abort()}>
          <Loader2 size={13} className="spin" /> {plural(scan.scanned, "object")} scanned · Cancel
        </button>
      ) : (
        <button
          type="button"
          className="btn sm"
          onClick={() => void selectRecursive()}
          title="List every subfolder and select each complete R1/R2 pair (the filter applies)"
        >
          <ListChecks size={13} /> Select all paired FASTQs (recursive)
        </button>
      )}
    </div>
  );

  const renderObjects = (listing: PrefixListing) => {
    const shown = filterObjects(listing.objects, filter, listing.prefix);
    const hidden = listing.objects.length - shown.length;
    return (
      <>
        {shown.slice(0, Math.max(0, MAX_ROWS - listing.folders.length)).map((o) => {
          const fastq = isFastqKey(o.key);
          const checked = selected.has(o.key);
          return (
            <label
              key={o.key}
              className={`bs-dataset-row ${fastq ? "" : "s3-object disabled"} ${checked ? "checked" : ""}`}
              title={fastq ? undefined : "Not a FASTQ file"}
            >
              <input type="checkbox" checked={checked} disabled={!fastq} onChange={() => toggle(o)} />
              <FileText size={13} aria-hidden />
              <span className="bs-dataset-name">{prefixLabel(o.key, listing.prefix)}</span>
              <span className="bs-dataset-size">{formatBytes(o.size)}</span>
            </label>
          );
        })}
        {hidden > 0 && <div className="bs-empty">{plural(hidden, "object")} hidden by the filter.</div>}
      </>
    );
  };

  const outside = [...selected.keys()].filter((k) => !k.startsWith(prefix)).length;

  const footer = () => (
    <>
      {notice && <div className="cloud-hint">{notice}</div>}
      {(plan.orphans.length > 0 || plan.unpaired.length > 0 || plan.duplicates.length > 0) && (
        <div className="alert-banner warn">
          <div>
            {plan.orphans.length > 0 && (
              <div>
                <b>Missing mate</b> for {plural(plan.orphans.length, "file")}, not staged:{" "}
                <span className="cloud-mono">{plan.orphans.join(", ")}</span>
              </div>
            )}
            {plan.unpaired.length > 0 && (
              <div>
                <b>No R1/R2 in the name</b>, not staged: <span className="cloud-mono">{plan.unpaired.join(", ")}</span>
              </div>
            )}
            {plan.duplicates.length > 0 && (
              <div>
                <b>Sample name already selected from another folder</b>, not staged:{" "}
                <span className="cloud-mono">{plan.duplicates.join(", ")}</span>
              </div>
            )}
          </div>
        </div>
      )}
      <div className="bs-footer">
        <span className="cloud-hint">
          {selected.size === 0
            ? "Select FASTQs, or use “Select all paired FASTQs”."
            : `${plural(plan.pairs.length, "pair")} · ${formatBytes(plan.pairedBytes)}` +
              (plan.orphans.length ? ` · ${plural(plan.orphans.length, "orphan")}` : "") +
              (outside ? ` · ${outside.toLocaleString()} selected outside this folder` : "")}
        </span>
        <span style={{ display: "inline-flex", gap: 6 }}>
          {selected.size > 0 && (
            <button
              type="button"
              className="btn sm ghost"
              onClick={() => {
                setSelected(new Map());
                setNotice(null);
              }}
            >
              <X size={13} /> Clear
            </button>
          )}
          <button type="button" className="btn primary" disabled={plan.pairs.length === 0 || scan !== null} onClick={stage}>
            Stage {plural(plan.pairs.length, "pair")}
          </button>
        </span>
      </div>
    </>
  );

  return (
    <S3PrefixBrowser
      connectionId={connectionId}
      bucket={connection.bucket}
      prefix={prefix}
      onNavigate={onNavigate}
      toolbar={toolbar}
      renderObjects={renderObjects}
      footer={footer}
    />
  );
}

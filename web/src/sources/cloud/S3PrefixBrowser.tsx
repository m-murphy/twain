import { useEffect, useState, type ReactNode } from "react";
import { ChevronRight, CornerLeftUp, FileText, Folder, Loader2, RefreshCw } from "lucide-react";
import { formatBytes } from "../../lib/format";
import { breadcrumbsFor, isFastqKey, parsePrefixInput, prefixLabel, type PrefixListing } from "../../lib/s3/prefixBrowser";
import { DiagnosisSummary } from "./DiagnosisSummary";
import { useS3PrefixListing } from "./useS3PrefixListing";

/** Rows rendered at once; the running count still covers the whole listing. */
const MAX_ROWS = 1000;

export interface S3PrefixBrowserProps {
  connectionId: string;
  bucket: string;
  prefix: string;
  onNavigate(prefix: string): void;
  /**
   * Renders the object rows. Defaults to a read-only list (FASTQs normal, others greyed); ticket 07
   * passes a selectable list here.
   */
  renderObjects?: (listing: PrefixListing) => ReactNode;
  /** Rendered just above the list (the filter and select controls in ticket 07). */
  toolbar?: (listing: PrefixListing | null, loading: boolean) => ReactNode;
  /** Rendered under the list (selection totals and the Stage button in ticket 07). */
  footer?: (listing: PrefixListing | null, loading: boolean) => ReactNode;
}

const plural = (n: number, word: string) => `${n.toLocaleString()} ${word}${n === 1 ? "" : "s"}`;

/** Folder-style browser for one prefix: breadcrumbs, jump-to-prefix, transparent pagination. */
export function S3PrefixBrowser({ connectionId, bucket, prefix, onNavigate, renderObjects, toolbar, footer }: S3PrefixBrowserProps) {
  const [reloadKey, setReloadKey] = useState(0);
  const [jump, setJump] = useState(prefix);
  const [jumpError, setJumpError] = useState<string | null>(null);
  const { listing, loading, diagnosis } = useS3PrefixListing(connectionId, prefix, reloadKey);
  const crumbs = breadcrumbsFor(bucket, prefix);
  const parent = crumbs.length > 1 ? crumbs[crumbs.length - 2]!.prefix : null;

  useEffect(() => {
    setJump(prefix);
    setJumpError(null);
  }, [prefix]);

  function submitJump() {
    const r = parsePrefixInput(jump, bucket);
    if (!r.ok) {
      setJumpError(r.error);
      return;
    }
    setJumpError(null);
    if (r.prefix === prefix) setReloadKey((k) => k + 1);
    else onNavigate(r.prefix);
  }

  const count = listing ? listing.folders.length + listing.objects.length : 0;

  return (
    <div className="s3-browser">
      <nav className="s3-crumbs" aria-label="Prefix">
        {crumbs.map((c, i) => (
          <span key={c.prefix} className="s3-crumb">
            {i > 0 && <ChevronRight size={12} aria-hidden />}
            {i === crumbs.length - 1 ? (
              <span className="s3-crumb-current">{c.label}</span>
            ) : (
              <button type="button" className="inline-link" onClick={() => onNavigate(c.prefix)}>
                {c.label}
              </button>
            )}
          </span>
        ))}
      </nav>

      <form
        className="bs-filter-row"
        onSubmit={(e) => {
          e.preventDefault();
          submitJump();
        }}
      >
        <input
          type="text"
          className="bs-input"
          style={{ flex: 1, minWidth: 180 }}
          value={jump}
          onChange={(e) => setJump(e.target.value)}
          placeholder={`prefix/ or s3://${bucket}/prefix/`}
          aria-label="Jump to prefix"
          spellCheck={false}
          autoComplete="off"
        />
        <button type="submit" className="btn sm">
          Go
        </button>
        <button type="button" className="btn sm ghost" onClick={() => setReloadKey((k) => k + 1)} title="Refresh" aria-label="Refresh">
          <RefreshCw size={13} />
        </button>
      </form>
      {jumpError && <div className="alert-banner err">{jumpError}</div>}

      <div className="cloud-hint" aria-live="polite">
        {loading ? (
          <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
            <Loader2 size={12} className="spin" /> Listing… {count > 0 && `${plural(count, "item")} so far`}
          </span>
        ) : listing ? (
          <>
            {plural(listing.folders.length, "folder")} · {plural(listing.objects.length, "object")}
            {!listing.complete && " (stopped early: this folder is very large; jump to a deeper prefix)"}
          </>
        ) : null}
      </div>

      {diagnosis && <DiagnosisSummary items={[{ name: prefix ? `s3://${bucket}/${prefix}` : `s3://${bucket}`, diagnosis }]} access="read-only" />}

      {toolbar?.(listing, loading)}

      {listing && (
        <div className="bs-list s3-list">
          {parent !== null && (
            <button type="button" className="bs-list-row" onClick={() => onNavigate(parent)}>
              <CornerLeftUp size={14} aria-hidden />
              <span className="bs-list-main">
                <span className="bs-list-title">..</span>
              </span>
            </button>
          )}
          {listing.folders.slice(0, MAX_ROWS).map((f) => (
            <button key={f} type="button" className="bs-list-row" onClick={() => onNavigate(f)}>
              <Folder size={14} style={{ color: "var(--brand)" }} aria-hidden />
              <span className="bs-list-main">
                <span className="bs-list-title">{prefixLabel(f, prefix)}</span>
              </span>
            </button>
          ))}
          {renderObjects ? renderObjects(listing) : <ObjectRows listing={listing} limit={Math.max(0, MAX_ROWS - listing.folders.length)} />}
          {count === 0 && !loading && <div className="bs-empty">This prefix is empty.</div>}
          {count > MAX_ROWS && <div className="bs-empty">Showing the first {MAX_ROWS.toLocaleString()} of {count.toLocaleString()} items.</div>}
        </div>
      )}

      {footer?.(listing, loading)}
    </div>
  );
}

function ObjectRows({ listing, limit }: { listing: PrefixListing; limit: number }) {
  return (
    <>
      {listing.objects.slice(0, limit).map((o) => {
        const fastq = isFastqKey(o.key);
        return (
          <div key={o.key} className={`bs-dataset-row s3-object ${fastq ? "" : "disabled"}`} title={fastq ? undefined : "Not a FASTQ file"}>
            <FileText size={13} aria-hidden />
            <span className="bs-dataset-name">{prefixLabel(o.key, listing.prefix)}</span>
            <span className="bs-dataset-size">{formatBytes(o.size)}</span>
          </div>
        );
      })}
    </>
  );
}

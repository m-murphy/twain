import { useEffect, useState, type ReactNode } from "react";
import { ChevronRight, CornerLeftUp, Folder, Loader2, RefreshCw } from "lucide-react";
import { breadcrumbsFor, parsePrefixInput, prefixLabel, type PrefixListing } from "../../lib/s3/prefixBrowser";
import { DiagnosisSummary } from "./DiagnosisSummary";
import { useS3PrefixListing } from "./useS3PrefixListing";
import { plural } from "../../lib/cloud/plural";

/** Rows rendered at once; the running count still covers the whole listing. */
const MAX_ROWS = 1000;

export interface S3PrefixBrowserProps {
  connectionId: string;
  bucket: string;
  prefix: string;
  onNavigate(prefix: string): void;
  /** Renders the object rows (folders are rendered by the browser itself). */
  renderObjects: (listing: PrefixListing) => ReactNode;
  /** Rendered just above the list, e.g. filter and select controls. */
  toolbar?: (listing: PrefixListing | null, loading: boolean) => ReactNode;
  /** Rendered under the list, e.g. selection totals and the Stage button. */
  footer?: (listing: PrefixListing | null, loading: boolean) => ReactNode;
}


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
          {renderObjects(listing)}
          {count === 0 && !loading && <div className="bs-empty">This prefix is empty.</div>}
          {count > MAX_ROWS && <div className="bs-empty">Showing the first {MAX_ROWS.toLocaleString()} of {count.toLocaleString()} items.</div>}
        </div>
      )}

      {footer?.(listing, loading)}
    </div>
  );
}

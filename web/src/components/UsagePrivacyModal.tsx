import { useEffect, useRef, useState } from "react";
import { CloudOff, Eye, RefreshCw, ShieldCheck, X } from "lucide-react";
import { useUsageTransparency, type UsageStatus } from "../analytics";

interface UsagePrivacyModalProps {
  open: boolean;
  onClose: () => void;
}

function statusMeta(status: UsageStatus): { label: string; pillClass: string; detail: string } {
  if (status.state === "on") {
    return {
      label: "Active",
      pillClass: "ok",
      detail: `Sending anonymous usage counts to ${status.destination}.`,
    };
  }
  switch (status.reason) {
    case "opted-out":
      return {
        label: "Turned off",
        pillClass: "",
        detail: "You opted out in this browser. No usage records are sent or queued.",
      };
    case "global-privacy-control":
      return {
        label: "Off (GPC)",
        pillClass: "",
        detail: "Your browser sends the Global Privacy Control signal, so usage counts stay off.",
      };
    case "do-not-track":
      return {
        label: "Off (DNT)",
        pillClass: "",
        detail: "Your browser sends Do Not Track, so usage counts stay off.",
      };
    case "invalid-destination":
      return {
        label: "Off (Invalid URL)",
        pillClass: "warn",
        detail: "This build has an invalid analytics endpoint configured, so nothing is sent.",
      };
    case "not-configured":
      return {
        label: "Off (Not configured)",
        pillClass: "",
        detail: "This build does not configure a usage receiver, so nothing leaves your browser.",
      };
  }
}

const FOCUSABLE_SELECTOR =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

function UsagePrivacyDialogContent({ onClose }: { onClose: () => void }) {
  const { status, online, entries, queuedCount, queuedRecords, currentSession, setEnabled, flushNow } =
    useUsageTransparency();
  const [inspectTab, setInspectTab] = useState<"session" | "log" | "queue">("session");
  const dialogRef = useRef<HTMLDivElement>(null);
  const closeBtnRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    const previouslyFocused =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    closeBtnRef.current?.focus();

    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        onClose();
        return;
      }
      if (e.key === "Tab" && dialogRef.current) {
        const focusables = Array.from(
          dialogRef.current.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR),
        );
        if (focusables.length === 0) return;
        const first = focusables[0]!;
        const last = focusables[focusables.length - 1]!;
        if (e.shiftKey && document.activeElement === first) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault();
          first.focus();
        }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      previouslyFocused?.focus();
    };
  }, [onClose]);

  const meta = statusMeta(status);
  const canToggle =
    status.state === "on" || (status.state === "off" && status.reason === "opted-out");

  return (
    <div
      className="modal-backdrop"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        ref={dialogRef}
        className="modal-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="usage-privacy-title"
        style={{ maxWidth: 680 }}
      >
        <div className="modal-header">
          <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <ShieldCheck size={17} aria-hidden="true" style={{ color: "var(--brand)" }} />
            <div id="usage-privacy-title" style={{ fontWeight: 650, fontSize: 15 }}>
              Privacy &amp; Anonymous Usage Counts
            </div>
            <span className={`pill ${meta.pillClass}`}>{meta.label}</span>
          </div>
          <button
            ref={closeBtnRef}
            type="button"
            className="btn ghost sm"
            onClick={onClose}
            aria-label="Close"
          >
            <X size={15} aria-hidden="true" />
          </button>
        </div>

        <div className="modal-body" style={{ gap: 14 }}>
          <div className="usage-toggle-row">
            <div style={{ minWidth: 0 }}>
              <div style={{ fontWeight: 600, fontSize: 13 }}>Share anonymous usage counts</div>
              <div style={{ fontSize: 12, color: "var(--fg-2)", marginTop: 2 }}>{meta.detail}</div>
            </div>
            {canToggle && (
              <button
                type="button"
                aria-pressed={status.state === "on"}
                className={`btn sm ${status.state === "on" ? "" : "primary"}`}
                onClick={() => setEnabled(status.state !== "on")}
                style={{ flexShrink: 0 }}
              >
                {status.state === "on" ? "Turn off" : "Turn on"}
              </button>
            )}
          </div>

          <div className="usage-columns">
            <div className="usage-info-box">
              <div className="usage-info-title">What is counted</div>
              <ul>
                <li>App visits, installed PWA mode, and version</li>
                <li>Run outcomes (completed, failed, cancelled) &amp; run kind (new, re-call, re-annotate)</li>
                <li>Built-in panel IDs (custom panels recorded only as <code>custom</code>)</li>
                <li>Input source category (local, BaseSpace, etc.) &amp; sequencing platform class</li>
                <li>Aggregate sample, read-pair, locus, call, and runtime totals (completed new runs only)</li>
                <li>Tabs viewed, export formats used, and closed-list error codes</li>
                <li>Country code derived by Cloudflare at the edge (stored only as daily country counts; offline-queued records are dated and geolocated when synced online)</li>
              </ul>
            </div>

            <div className="usage-info-box">
              <div className="usage-info-title">What is never collected</div>
              <ul>
                <li>No FASTQ files, DNA sequences, alleles, or QC tables</li>
                <li>No sample names, run names, file names, or custom panel names</li>
                <li>No cookies, browser fingerprints, user IDs, or session IDs</li>
                <li>No IP addresses stored or logged (Cloudflare Workers Logs kept off)</li>
                <li>No BaseSpace / Google tokens, URLs, or free-text error messages</li>
                <li>Server-side allowlist drops any unexpected key or value</li>
              </ul>
            </div>
          </div>

          {queuedCount > 0 && (
            <div className="alert-banner info" style={{ justifyContent: "space-between", alignItems: "center" }}>
              <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                <CloudOff size={14} aria-hidden="true" />
                <strong>{queuedCount}</strong> sanitized record{queuedCount === 1 ? "" : "s"} queued while
                offline (will send automatically when back online).
              </span>
              {status.state === "on" && online && (
                <button type="button" className="btn sm" onClick={flushNow}>
                  <RefreshCw size={12} aria-hidden="true" /> Send now
                </button>
              )}
            </div>
          )}

          <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 8 }}>
              <div style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 12.5, fontWeight: 600 }}>
                <Eye size={14} aria-hidden="true" style={{ color: "var(--fg-2)" }} />
                Inspect exact payloads
              </div>
              <div role="tablist" aria-label="Payload inspector tabs" style={{ display: "inline-flex", gap: 4 }}>
                <button
                  type="button"
                  role="tab"
                  aria-selected={inspectTab === "session"}
                  className={`btn sm ${inspectTab === "session" ? "primary" : "ghost"}`}
                  onClick={() => setInspectTab("session")}
                >
                  Current session
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={inspectTab === "log"}
                  className={`btn sm ${inspectTab === "log" ? "primary" : "ghost"}`}
                  onClick={() => setInspectTab("log")}
                >
                  Activity ({entries.length})
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={inspectTab === "queue"}
                  className={`btn sm ${inspectTab === "queue" ? "primary" : "ghost"}`}
                  onClick={() => setInspectTab("queue")}
                >
                  Offline queue ({queuedCount})
                </button>
              </div>
            </div>

            {inspectTab === "session" && (
              <pre className="usage-json-pre">{JSON.stringify(currentSession, null, 2)}</pre>
            )}

            {inspectTab === "log" && (
              entries.length === 0 ? (
                <div style={{ fontSize: 12, color: "var(--fg-3)", padding: "8px 0" }}>
                  No records emitted yet in this page load.
                </div>
              ) : (
                <div className="usage-log-list">
                  {entries.map((entry) => (
                    <div key={entry.id} className="usage-log-item">
                      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 4 }}>
                        <code style={{ fontSize: 11.5 }}>{entry.record.kind}</code>
                        <span
                          className={`pill ${
                            entry.delivery === "sent"
                              ? "ok"
                              : entry.delivery === "queued"
                                ? "warn"
                                : ""
                          }`}
                        >
                          {entry.delivery}
                        </span>
                      </div>
                      <pre className="usage-json-pre">{JSON.stringify(entry.record, null, 2)}</pre>
                    </div>
                  ))}
                </div>
              )
            )}

            {inspectTab === "queue" && (
              queuedRecords.length === 0 ? (
                <div style={{ fontSize: 12, color: "var(--fg-3)", padding: "8px 0" }}>
                  Offline queue is empty.
                </div>
              ) : (
                <pre className="usage-json-pre">{JSON.stringify(queuedRecords, null, 2)}</pre>
              )
            )}
          </div>
        </div>

        <div className="modal-footer">
          <span style={{ fontSize: 11.5, color: "var(--fg-3)" }}>
            Honors Global Privacy Control &amp; Do Not Track automatically.
          </span>
          <button type="button" className="btn sm" onClick={onClose}>
            Close
          </button>
        </div>
      </div>
    </div>
  );
}

export function UsagePrivacyModal({ open, onClose }: UsagePrivacyModalProps) {
  if (!open) return null;
  return <UsagePrivacyDialogContent onClose={onClose} />;
}

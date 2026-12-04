import {
  Clock,
  Database,
  Moon,
  PanelLeftClose,
  PanelLeftOpen,
  Plus,
  ShieldCheck,
  Sun,
  X,
} from "lucide-react";
import { formatBytes } from "../lib/format";
import { BUILD_INFO, formatBuildTag, formatBuildTimestamp } from "../lib/version";
import { checkpointStatusLabel, type ClassifiedCheckpoint } from "../lib/runRecovery";
import type { ActiveRunProgress, QueuedRunSummary, RunRecord } from "../types";

export type AppRoute =
  /** `params` carries a deep link's query (for example `source=ena&acc=…`) for a source tab to read. */
  | { kind: "new-run"; params?: Readonly<Record<string, string>> }
  | { kind: "running" }
  | { kind: "run"; runId: string }
  /** A paused, interrupted or unreadable run checkpoint's resume card. */
  | { kind: "checkpoint"; runId: string }
  | { kind: "library" };

interface SidebarProps {
  open: boolean;
  collapsed: boolean;
  route: AppRoute;
  runs: RunRecord[];
  activeRun: ActiveRunProgress | null;
  queuedRuns: QueuedRunSummary[];
  /** Stored run checkpoints; the ones running in this tab are left out of the group. */
  checkpoints: ClassifiedCheckpoint[];
  storageUsageBytes: number;
  theme: "light" | "dark";
  updateAvailable: boolean;
  onNavigate: (r: AppRoute) => void;
  onRemoveQueued: (queueId: string) => void;
  onToggleTheme: () => void;
  onToggleCollapse: () => void;
  onOpenPrivacy: () => void;
}

export function Sidebar({
  open,
  collapsed,
  route,
  runs,
  activeRun,
  queuedRuns,
  checkpoints,
  storageUsageBytes,
  theme,
  updateAvailable,
  onNavigate,
  onRemoveQueued,
  onToggleTheme,
  onToggleCollapse,
  onOpenPrivacy,
}: SidebarProps) {
  // Never render the desktop icon-only rail inside an open mobile slide-over drawer.
  const rail = collapsed && !open;
  return (
    <aside className={`sidebar ${open ? "open" : ""} ${rail ? "collapsed" : ""}`}>
      <div className="brand">
        <div className="brand-left">
          <img src="/favicon.svg" alt="twain" width={24} height={24} />
          {!rail && (
            <div>
              <div className="brand-name">twain</div>
              <div className="brand-host">twain.eppi.center</div>
            </div>
          )}
        </div>
        <button
          type="button"
          className="btn ghost sm sidebar-collapse-btn"
          style={{ padding: 4 }}
          onClick={onToggleCollapse}
          title={rail ? "Expand sidebar (⌘\\)" : "Collapse sidebar (⌘\\)"}
          aria-label={rail ? "Expand sidebar" : "Collapse sidebar"}
        >
          {rail ? <PanelLeftOpen size={14} /> : <PanelLeftClose size={14} />}
        </button>
      </div>

      <button
        className="btn-new-run"
        title="New Run"
        onClick={() => onNavigate({ kind: "new-run" })}
      >
        <Plus size={15} />
        {!rail && <span>New Run</span>}
      </button>

      {(() => {
        const shown = checkpoints.filter((c) => c.state !== "running-here");
        if (shown.length === 0) return null;
        return (
          <div className="nav-section">
            {!rail && (
              <div className="nav-section-title">
                <span>Paused &amp; interrupted</span>
                <span>{shown.length}</span>
              </div>
            )}
            {shown.map((c) => {
              const { chip, progress } = checkpointStatusLabel(c);
              const name = c.checkpoint?.runName ?? c.runId;
              const isActive = route.kind === "checkpoint" && route.runId === c.runId;
              const dot = c.state === "running-elsewhere" ? "running" : c.state === "unreadable" ? "fail" : "warn";
              return (
                <button
                  key={c.runId}
                  className={`nav-item ${isActive ? "active" : ""}`}
                  title={`${name} (${chip}${progress ? `, ${progress}` : ""})`}
                  onClick={() => onNavigate({ kind: "checkpoint", runId: c.runId })}
                >
                  <span className="nav-item-main">
                    <span className={`status-dot ${dot}`} />
                    {!rail && <span className="nav-title">{name}</span>}
                  </span>
                  {!rail && (
                    <span className="nav-meta">
                      {chip}
                      {progress ? ` · ${progress}` : ""}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        );
      })()}

      <div className="nav-section">
        {!rail && (
          <div className="nav-section-title">
            <span>Runs</span>
            {runs.length > 0 && <span>{runs.length}</span>}
          </div>
        )}

        {activeRun && (
          <button
            className={`nav-item ${route.kind === "running" ? "active" : ""}`}
            title={`${activeRun.runName} (${activeRun.percent}%)`}
            onClick={() => onNavigate({ kind: "running" })}
          >
            <span className="nav-item-main">
              <span className="status-dot running" />
              {!rail && <span className="nav-title">{activeRun.runName}</span>}
            </span>
            {!rail && <span className="nav-meta">{activeRun.percent}%</span>}
          </button>
        )}

        {!rail &&
          queuedRuns.map((q) => (
            <div
              key={q.queueId}
              className="nav-item"
              style={{ cursor: "pointer" }}
              title={q.needsInput ? `${q.runName} (Queued, needs you to resume it)` : `${q.runName} (Queued)`}
              onClick={() =>
                onNavigate(q.needsInput && q.runId ? { kind: "checkpoint", runId: q.runId } : { kind: "running" })
              }
            >
              <span className="nav-item-main">
                <Clock size={12} style={{ color: "var(--fg-3)", flexShrink: 0 }} />
                <span className="nav-title">
                  {q.kind === "recall" ? `Re-call: ${q.runName}` : q.runName}
                </span>
              </span>
              <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                <span className="nav-meta">{q.needsInput ? "Queued · needs you" : "Queued"}</span>
                <button
                  type="button"
                  className="btn ghost sm"
                  style={{ padding: 2 }}
                  title="Remove from queue"
                  onClick={(e) => {
                    e.stopPropagation();
                    onRemoveQueued(q.queueId);
                  }}
                >
                  <X size={11} />
                </button>
              </span>
            </div>
          ))}

        {!rail && runs.length === 0 && !activeRun && queuedRuns.length === 0 && (
          <div style={{ padding: "8px 9px", fontSize: 12, color: "var(--fg-3)" }}>
            No saved runs yet
          </div>
        )}

        {runs.map((r) => {
          const isActive = route.kind === "run" && route.runId === r.id;
          const hasDupName = runs.filter((o) => o.name === r.name).length > 1;
          const timeTag = hasDupName
            ? new Date(r.createdAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
            : null;
          return (
            <button
              key={r.id}
              className={`nav-item ${isActive ? "active" : ""}`}
              title={`${r.name} (${r.sampleNames.length} samples · ${r.qc.verdict})`}
              onClick={() => onNavigate({ kind: "run", runId: r.id })}
            >
              <span className="nav-item-main">
                <span className={`status-dot ${r.qc.verdict}`} />
                {!rail && (
                  <span className="nav-title">
                    {r.name}
                    {timeTag && (
                      <span style={{ color: "var(--fg-3)", fontWeight: 400, marginLeft: 5, fontSize: 11 }}>
                        {timeTag}
                      </span>
                    )}
                  </span>
                )}
              </span>
              {!rail && <span className="nav-meta">{r.sampleNames.length}</span>}
            </button>
          );
        })}
      </div>

      <div className="sidebar-footer">
        <button
          className={`nav-item ${route.kind === "library" ? "active" : ""}`}
          title={
            updateAvailable
              ? `Panels, Priors & App (${formatBuildTag(BUILD_INFO)} — update available)`
              : `Panels, Priors & App (${formatBuildTag(BUILD_INFO)})`
          }
          onClick={() => onNavigate({ kind: "library" })}
        >
          <span className="nav-item-main">
            <Database size={14} />
            {!rail && <span className="nav-title">Panels &amp; Priors</span>}
          </span>
          {!rail && updateAvailable && <span className="status-dot running" title="Update available" />}
        </button>

        <div className="sidebar-meta-row">
          {!rail && (
            <button
              type="button"
              className="btn ghost sm"
              style={{ padding: "2px 4px", fontSize: 11, color: "var(--fg-3)", minWidth: 0, overflow: "hidden", textOverflow: "ellipsis" }}
              title={`twain ${formatBuildTag(BUILD_INFO)} · built ${formatBuildTimestamp(BUILD_INFO.buildTime)} · ${formatBytes(storageUsageBytes)} stored`}
              onClick={() => onNavigate({ kind: "library" })}
            >
              <span>
                {formatBytes(storageUsageBytes)} · {formatBuildTag(BUILD_INFO).split(" · ")[0]}
              </span>
              {updateAvailable && <span className="sidebar-update-pill" style={{ marginLeft: 4 }}>Update</span>}
            </button>
          )}
          <div className="sidebar-footer-actions">
            <button
              type="button"
              className="btn ghost sm"
              style={{ padding: "3px 6px" }}
              onClick={onOpenPrivacy}
              title="Privacy & anonymous usage counts"
              aria-label="Privacy and anonymous usage counts"
            >
              <ShieldCheck size={13} aria-hidden="true" />
            </button>
            <button
              className="btn ghost sm"
              style={{ padding: "3px 6px", flexShrink: 0 }}
              onClick={onToggleTheme}
              title={`Switch to ${theme === "dark" ? "light" : "dark"} mode`}
              aria-label={`Switch to ${theme === "dark" ? "light" : "dark"} mode`}
            >
              {theme === "dark" ? <Sun size={13} aria-hidden="true" /> : <Moon size={13} aria-hidden="true" />}
            </button>
          </div>
        </div>
      </div>
    </aside>
  );
}

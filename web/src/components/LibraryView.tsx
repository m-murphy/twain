import { useMemo, useRef, useState } from "react";
import { CloudDownload, Download, HardDrive, Info, Layers, RefreshCw, ShieldCheck, Trash2, Upload } from "lucide-react";
import { usageAnalytics, useUsageTransparency } from "../analytics";
import { canRunBeUsedAsPrior } from "../engine/runner";
import { formatBytes, formatRelativeTime, triggerDownload } from "../lib/format";
import {
  BUILD_INFO,
  commitUrl,
  compareUrl,
  formatBuildTag,
  formatBuildTimestamp,
  isRemoteBuildNewer,
  type AppUpdateState,
} from "../lib/version";
import { PANEL_PRESETS } from "../panels/catalog";
import { readPriorSnapshotText, type TwainStorageBreakdown } from "../storage/opfs";
import type { CustomPanelRecord, PriorDbRecord, RunRecord } from "../types";

interface LibraryViewProps {
  priors: PriorDbRecord[];
  customPanels: CustomPanelRecord[];
  runs: RunRecord[];
  storage: TwainStorageBreakdown;
  updateState: AppUpdateState;
  busy: boolean;
  onCheckForUpdates: () => void;
  onApplyUpdate: () => void;
  onUploadPrior: (file: File) => Promise<PriorDbRecord>;
  onBuildPriorFromRuns: (runIds: string[], customName?: string) => Promise<PriorDbRecord>;
  onDeletePrior: (prior: PriorDbRecord) => Promise<void>;
  onSaveCustomPanel: (name: string, ampliconInfo: string, referenceFasta: string) => Promise<CustomPanelRecord>;
  onDeleteCustomPanel: (id: string) => Promise<void>;
  onPruneRunEvidence: (runId: string) => Promise<void>;
  onDeleteRun: (runId: string) => Promise<void>;
  onPruneAllEvidence: () => Promise<void>;
  onSweepOrphans: () => Promise<void>;
  onRequestPersist: () => Promise<void>;
  onClearAllData: () => Promise<void>;
  /** Opens "Import run from Google Drive…"; absent when Google isn't configured for this build. */
  onImportFromDrive?: () => void;
  onOpenPrivacy: () => void;
}

export function LibraryView({
  priors,
  customPanels,
  runs,
  storage,
  updateState,
  busy,
  onCheckForUpdates,
  onApplyUpdate,
  onUploadPrior,
  onBuildPriorFromRuns,
  onDeletePrior,
  onSaveCustomPanel,
  onDeleteCustomPanel,
  onPruneRunEvidence,
  onDeleteRun,
  onPruneAllEvidence,
  onSweepOrphans,
  onRequestPersist,
  onClearAllData,
  onImportFromDrive,
  onOpenPrivacy,
}: LibraryViewProps) {
  const priorRef = useRef<HTMLInputElement>(null);
  const [showAddPanel, setShowAddPanel] = useState(false);
  const [panelName, setPanelName] = useState("");
  const [ampFile, setAmpFile] = useState<File | null>(null);
  const [fastaFile, setFastaFile] = useState<File | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [working, setWorking] = useState(false);
  const [confirmWipe, setConfirmWipe] = useState(false);
  const [showBuildPrior, setShowBuildPrior] = useState(false);
  const [buildRunIds, setBuildRunIds] = useState<string[]>([]);
  const [buildPriorName, setBuildPriorName] = useState("");
  const { status: usageStatus, queuedCount: usageQueuedCount, setEnabled: setUsageEnabled } =
    useUsageTransparency();

  const eligibleRuns = useMemo(() => runs.filter(canRunBeUsedAsPrior), [runs]);

  const handleBuildPrior = async () => {
    if (buildRunIds.length === 0) {
      setError("Select at least one run to build a prior snapshot.");
      return;
    }
    setError(null);
    setWorking(true);
    try {
      await onBuildPriorFromRuns(buildRunIds, buildPriorName.trim() || undefined);
      setShowBuildPrior(false);
      setBuildRunIds([]);
      setBuildPriorName("");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to build prior from runs");
    } finally {
      setWorking(false);
    }
  };

  const handleDownloadPrior = async (p: PriorDbRecord) => {
    try {
      const text = await readPriorSnapshotText(p.contentHash);
      triggerDownload(
        new Blob([text], { type: "text/tab-separated-values" }),
        p.fileName || `${p.name}.db.tsv`
      );
      usageAnalytics.recordAction("prior-downloaded");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to export prior snapshot");
    }
  };

  const otherOriginBytes = Math.max(0, storage.originUsageBytes - storage.twainTotalBytes);
  const barTotal = Math.max(1, storage.twainTotalBytes);

  const handlePriorFile = async (f: File) => {
    setError(null);
    setWorking(true);
    try {
      await onUploadPrior(f);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to import db.tsv");
    } finally {
      setWorking(false);
    }
  };

  const handleAddPanel = async () => {
    if (!ampFile || !fastaFile) {
      setError("Select both amplicon_info.tsv and reference.fasta.");
      return;
    }
    setError(null);
    setWorking(true);
    try {
      const [ampText, fastaText] = await Promise.all([ampFile.text(), fastaFile.text()]);
      await onSaveCustomPanel(panelName.trim() || ampFile.name.replace(/\.[^.]+$/, ""), ampText, fastaText);
      setShowAddPanel(false);
      setPanelName("");
      setAmpFile(null);
      setFastaFile(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to save custom panel");
    } finally {
      setWorking(false);
    }
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 18 }}>
      <div>
        <div className="page-title">Panels, Priors &amp; Storage</div>
        <div className="page-sub">
          Everything runs and saves locally in your browser via OPFS and IndexedDB.
        </div>
      </div>

      {error && <div className="alert-banner err">{error}</div>}

      {/* App Version & Offline PWA */}
      <div className="card" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
        <div className="card-head" style={{ marginBottom: 0 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <Info size={15} style={{ color: "var(--fg-2)" }} />
            <div className="card-title">App Version &amp; Offline PWA</div>
            {updateState.updateAvailable ? (
              <span className="pill brand">Update available</span>
            ) : updateState.lastCheckedAt && !updateState.checkError ? (
              <span className="pill ok">Up to date</span>
            ) : null}
            <span className={`pill ${updateState.swActive || updateState.offlineReady ? "ok" : ""}`}>
              {updateState.swWaiting
                ? "Update cached"
                : updateState.swActive || updateState.offlineReady
                  ? "Offline ready"
                  : "No service worker"}
            </span>
          </div>
          <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
            {updateState.updateAvailable && (
              <button
                type="button"
                className="btn primary sm"
                disabled={busy}
                onClick={onApplyUpdate}
                title={busy ? "Wait for the active run to finish before reloading" : "Activate the newer build and reload"}
              >
                Update &amp; Reload
              </button>
            )}
            <button
              type="button"
              className="btn sm"
              disabled={updateState.checking || !updateState.online}
              onClick={onCheckForUpdates}
            >
              <RefreshCw size={13} className={updateState.checking ? "spin" : undefined} />
              {updateState.checking ? "Checking…" : "Check for updates"}
            </button>
          </div>
        </div>

        <div className="version-grid">
          <div className="version-item">
            <div className="version-label">Webapp</div>
            <div className="version-val">
              <code>v{BUILD_INFO.appVersion}</code>
              {" · "}
              {commitUrl(BUILD_INFO) ? (
                <a
                  href={commitUrl(BUILD_INFO)!}
                  target="_blank"
                  rel="noreferrer"
                  style={{ color: "var(--brand)", textDecoration: "none", fontFamily: "var(--f-mono)" }}
                >
                  {BUILD_INFO.shortCommit}
                  {BUILD_INFO.dirty ? "*" : ""}
                </a>
              ) : (
                <code>{BUILD_INFO.shortCommit}</code>
              )}
            </div>
          </div>

          <div className="version-item">
            <div className="version-label">Engine</div>
            <div className="version-val">
              <code>twain v{BUILD_INFO.engineVersion}</code>
            </div>
          </div>

          <div className="version-item">
            <div className="version-label">Built</div>
            <div className="version-val">{formatBuildTimestamp(BUILD_INFO.buildTime)}</div>
          </div>

          <div className="version-item">
            <div className="version-label">Runtime</div>
            <div className="version-val">
              {updateState.standalone ? "Installed PWA" : "Browser tab"} ·{" "}
              {updateState.online ? "Online" : "Offline"}
            </div>
          </div>
        </div>

        {updateState.updateAvailable && updateState.remoteBuild && isRemoteBuildNewer(BUILD_INFO, updateState.remoteBuild) && (
          <div style={{ fontSize: 12, color: "var(--brand)" }}>
            Latest deployed build: <strong>{formatBuildTag(updateState.remoteBuild)}</strong> (built{" "}
            {formatBuildTimestamp(updateState.remoteBuild.buildTime)})
            {compareUrl(BUILD_INFO, updateState.remoteBuild) && (
              <>
                {" · "}
                <a
                  href={compareUrl(BUILD_INFO, updateState.remoteBuild)!}
                  target="_blank"
                  rel="noreferrer"
                  style={{ color: "inherit", textDecoration: "underline" }}
                >
                  View commits on GitHub
                </a>
              </>
            )}
          </div>
        )}

        <div style={{ fontSize: 12, color: "var(--fg-2)" }}>
          Checks automatically on startup, when returning to this window, and every 15 minutes while online. Updates
          stage in the background and never interrupt an active run.
          {updateState.lastCheckedAt && (
            <span style={{ color: "var(--fg-3)" }}>
              {" "}
              · Last checked {formatRelativeTime(updateState.lastCheckedAt)}
              {updateState.checkError ? ` (${updateState.checkError})` : ""}
            </span>
          )}
        </div>
      </div>

      {/* Privacy & Anonymous Usage Counts */}
      <div className="card" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
        <div className="card-head" style={{ marginBottom: 0 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <ShieldCheck size={15} style={{ color: "var(--fg-2)" }} />
            <div className="card-title">Privacy &amp; Anonymous Usage Counts</div>
            <span className={`pill ${usageStatus.state === "on" ? "ok" : ""}`}>
              {usageStatus.state === "on"
                ? "Active"
                : usageStatus.reason === "opted-out"
                  ? "Turned off"
                  : usageStatus.reason === "global-privacy-control"
                    ? "Off (GPC)"
                    : usageStatus.reason === "do-not-track"
                      ? "Off (DNT)"
                      : "Off"}
            </span>
            {usageQueuedCount > 0 && (
              <span className="pill warn">{usageQueuedCount} queued offline</span>
            )}
          </div>
          <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
            {(usageStatus.state === "on" || usageStatus.reason === "opted-out") && (
              <button
                type="button"
                aria-pressed={usageStatus.state === "on"}
                className="btn sm"
                onClick={() => setUsageEnabled(usageStatus.state !== "on")}
              >
                {usageStatus.state === "on" ? "Turn off" : "Turn on"}
              </button>
            )}
            <button type="button" className="btn sm" onClick={onOpenPrivacy}>
              Inspect payloads…
            </button>
          </div>
        </div>
        <div style={{ fontSize: 12, color: "var(--fg-2)" }}>
          {usageStatus.state === "on"
            ? `Sends aggregate usage counts (panels, sample & read totals, exports, and country — never FASTQs, sequences, sample names, or cookies) to ${usageStatus.destination}.`
            : usageStatus.reason === "not-configured"
              ? "This build has no usage receiver configured. Nothing leaves your browser."
              : usageStatus.reason === "opted-out"
                ? "Anonymous usage counts are turned off in this browser."
                : "Anonymous usage counts are off due to your browser privacy signal or build configuration."}
        </div>
      </div>

      {/* Storage Manager */}
      <div className="card" style={{ display: "flex", flexDirection: "column", gap: 14 }}>
        <div className="card-head" style={{ marginBottom: 0 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <HardDrive size={15} style={{ color: "var(--fg-2)" }} />
            <div className="card-title">Local Storage</div>
            <span className={`pill ${storage.persisted ? "ok" : ""}`}>
              {storage.persisted ? "Persistent" : "Standard"}
            </span>
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
            <span style={{ fontFamily: "var(--f-mono)", fontSize: 12.5, fontWeight: 600 }}>
              {formatBytes(storage.twainTotalBytes)} used by twain
              {storage.quotaBytes > 0 ? (
                <span style={{ fontWeight: 400, color: "var(--fg-2)" }}>
                  {" "}
                  · {formatBytes(storage.quotaBytes)} available
                </span>
              ) : null}
            </span>
            {onImportFromDrive && (
              <button
                type="button"
                className="btn sm"
                disabled={busy}
                title={
                  busy
                    ? "Wait for the active run to finish before importing"
                    : "Add a run exported with “Save to Google Drive…” on another device"
                }
                onClick={onImportFromDrive}
              >
                <CloudDownload size={13} /> Import run from Google Drive…
              </button>
            )}
          </div>
        </div>

        {/* Breakdown bar */}
        <div>
          <div className="funnel-bar" style={{ marginBottom: 8 }}>
            {storage.twainTotalBytes === 0 ? (
              <div style={{ width: "100%", background: "var(--bg-sub)" }} />
            ) : (
              <>
                {storage.outputsBytes > 0 && (
                  <div
                    style={{ width: `${(storage.outputsBytes / barTotal) * 100}%`, background: "var(--brand)" }}
                    title={`Call outputs: ${formatBytes(storage.outputsBytes)}`}
                  />
                )}
                {storage.evidenceBytes > 0 && (
                  <div
                    style={{ width: `${(storage.evidenceBytes / barTotal) * 100}%`, background: "var(--ok)" }}
                    title={`Pass-1 evidence caches: ${formatBytes(storage.evidenceBytes)}`}
                  />
                )}
                {storage.priorsBytes > 0 && (
                  <div
                    style={{ width: `${(storage.priorsBytes / barTotal) * 100}%`, background: "var(--warn)" }}
                    title={`Saved prior DBs: ${formatBytes(storage.priorsBytes)}`}
                  />
                )}
                {storage.checkpointBytes > 0 && (
                  <div
                    style={{ width: `${(storage.checkpointBytes / barTotal) * 100}%`, background: "var(--fg-3)" }}
                    title={`Paused & interrupted runs: ${formatBytes(storage.checkpointBytes)}`}
                  />
                )}
                {storage.orphanedBytes > 0 && (
                  <div
                    style={{ width: `${(storage.orphanedBytes / barTotal) * 100}%`, background: "var(--err)" }}
                    title={`Orphaned scratch: ${formatBytes(storage.orphanedBytes)}`}
                  />
                )}
              </>
            )}
          </div>
          <div className="funnel-legend">
            <span className="fl-item">
              <span className="fl-dot" style={{ background: "var(--brand)" }} />
              Call outputs {formatBytes(storage.outputsBytes)}
            </span>
            <span className="fl-item">
              <span className="fl-dot" style={{ background: "var(--ok)" }} />
              Pass-1 caches {formatBytes(storage.evidenceBytes)}
            </span>
            <span className="fl-item">
              <span className="fl-dot" style={{ background: "var(--warn)" }} />
              Prior DBs {formatBytes(storage.priorsBytes)}
            </span>
            {storage.checkpointBytes > 0 && (
              <span className="fl-item">
                <span className="fl-dot" style={{ background: "var(--fg-3)" }} />
                Paused &amp; interrupted runs {formatBytes(storage.checkpointBytes)}
              </span>
            )}
            {storage.orphanedBytes > 0 && (
              <span className="fl-item">
                <span className="fl-dot" style={{ background: "var(--err)" }} />
                Orphaned scratch {formatBytes(storage.orphanedBytes)}
              </span>
            )}
          </div>
        </div>

        {/* Per-run storage breakdown */}
        {runs.length > 0 && (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Run</th>
                  <th className="num">Samples</th>
                  <th className="num">Outputs</th>
                  <th className="num">Pass-1 Cache</th>
                  <th style={{ textAlign: "right" }}>Actions</th>
                </tr>
              </thead>
              <tbody>
                {runs.map((r) => {
                  const outBytes = r.outputs.reduce((a, o) => a + o.compressedBytes, 0);
                  return (
                    <tr key={r.id}>
                      <td style={{ fontWeight: 550 }}>{r.name}</td>
                      <td className="num">{r.sampleNames.length}</td>
                      <td className="num">{formatBytes(outBytes)}</td>
                      <td className="num">
                        {r.hasEvidenceCache ? formatBytes(r.evidenceBytes) : <span style={{ color: "var(--fg-3)" }}>Pruned</span>}
                      </td>
                      <td style={{ textAlign: "right" }}>
                        <div style={{ display: "inline-flex", gap: 4 }}>
                          {r.hasEvidenceCache && (
                            <button
                              type="button"
                              className="btn ghost sm"
                              disabled={busy}
                              title="Delete Pass-1 blobs (keeps all call tables & QC; disables Re-call)"
                              onClick={() => void onPruneRunEvidence(r.id)}
                            >
                              Prune cache
                            </button>
                          )}
                          <button
                            type="button"
                            className="btn danger sm"
                            disabled={busy}
                            title="Delete run and all stored outputs"
                            onClick={() => void onDeleteRun(r.id)}
                          >
                            <Trash2 size={13} />
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}

        {/* Storage actions */}
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, flexWrap: "wrap" }}>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            {!storage.persisted && (
              <button type="button" className="btn sm" onClick={() => void onRequestPersist()}>
                <ShieldCheck size={13} /> Request persistent storage
              </button>
            )}
            <button
              type="button"
              className="btn sm"
              disabled={busy || storage.evidenceBytes === 0}
              onClick={() => void onPruneAllEvidence()}
            >
              Prune Pass-1 caches ({formatBytes(storage.evidenceBytes)})
            </button>
            {storage.orphanedBytes > 0 && (
              <button
                type="button"
                className="btn sm"
                disabled={busy}
                onClick={() => void onSweepOrphans()}
              >
                Clean orphaned scratch ({formatBytes(storage.orphanedBytes)})
              </button>
            )}
          </div>

          {storage.twainTotalBytes > 0 || runs.length > 0 || priors.length > 0 || customPanels.length > 0 ? (
            confirmWipe ? (
              <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
                <span style={{ fontSize: 12, color: "var(--err)" }}>Delete all twain data?</span>
                <button
                  type="button"
                  className="btn sm"
                  style={{ background: "var(--err)", borderColor: "var(--err)", color: "#fff" }}
                  disabled={busy}
                  onClick={() => {
                    setConfirmWipe(false);
                    void onClearAllData();
                  }}
                >
                  Confirm wipe
                </button>
                <button type="button" className="btn sm" onClick={() => setConfirmWipe(false)}>
                  Cancel
                </button>
              </div>
            ) : (
              <button
                type="button"
                className="btn danger sm"
                disabled={busy}
                onClick={() => setConfirmWipe(true)}
              >
                Clear all twain data
              </button>
            )
          ) : null}
        </div>

        {otherOriginBytes > 10 * 1024 * 1024 && (
          <div style={{ fontSize: 11.5, color: "var(--fg-3)", borderTop: "1px solid var(--bd)", paddingTop: 10 }}>
            Note: Your browser also reports {formatBytes(otherOriginBytes)} from other apps or caches sharing this origin
            ({window.location.origin}) — that is outside <code>twain</code> and untouched by these controls.
          </div>
        )}
      </div>

      {/* Prior DBs */}
      <div className="card">
        <div className="card-head">
          <div className="card-title">Saved Allele Prior DBs (<code>db.tsv</code>)</div>
          <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
            {eligibleRuns.length > 0 && (
              <button
                type="button"
                className={`btn sm ${showBuildPrior ? "primary" : ""}`}
                disabled={working}
                onClick={() => {
                  setShowBuildPrior((v) => !v);
                  if (!showBuildPrior && buildRunIds.length === 0) {
                    setBuildRunIds(eligibleRuns.map((r) => r.id));
                  }
                }}
              >
                <Layers size={13} /> Build from Runs
              </button>
            )}
            <button type="button" className="btn sm" disabled={working} onClick={() => priorRef.current?.click()}>
              <Upload size={13} /> Upload db.tsv
            </button>
          </div>
          <input
            ref={priorRef}
            type="file"
            accept=".tsv,.txt"
            style={{ display: "none" }}
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) void handlePriorFile(f);
              e.target.value = "";
            }}
          />
        </div>

        {showBuildPrior && eligibleRuns.length > 0 && (
          <div className="adv-panel" style={{ marginTop: 0, marginBottom: 14, gap: 10 }}>
            <div style={{ fontSize: 12.5, fontWeight: 600 }}>
              Build reusable allele prior snapshot from completed runs
            </div>
            <div className="prior-run-picker">
              {eligibleRuns.map((r) => {
                const checked = buildRunIds.includes(r.id);
                return (
                  <label key={r.id} className={`prior-run-row ${checked ? "checked" : ""}`}>
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={() =>
                        setBuildRunIds((prev) =>
                          prev.includes(r.id) ? prev.filter((x) => x !== r.id) : [...prev, r.id]
                        )
                      }
                    />
                    <span style={{ fontWeight: 500, flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                      {r.name}
                    </span>
                    <span className="pill" style={{ fontSize: 10.5, padding: "1px 6px" }}>
                      {r.sampleNames.length} samples
                    </span>
                    <span className="pill" style={{ fontSize: 10.5, padding: "1px 6px" }}>
                      {r.panel.label}
                    </span>
                  </label>
                );
              })}
            </div>
            <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
              <input
                type="text"
                placeholder="Optional snapshot name (auto-named if blank)…"
                value={buildPriorName}
                onChange={(e) => setBuildPriorName(e.target.value)}
                style={{ flex: "1 1 220px", padding: "6px 9px", fontSize: 12.5 }}
              />
              <button
                type="button"
                className="btn primary sm"
                disabled={working || buildRunIds.length === 0}
                onClick={() => void handleBuildPrior()}
              >
                {working ? "Compiling…" : `Compile Prior (${buildRunIds.length})`}
              </button>
              <button
                type="button"
                className="btn ghost sm"
                onClick={() => setShowBuildPrior(false)}
              >
                Cancel
              </button>
            </div>
          </div>
        )}

        {priors.length === 0 ? (
          <div style={{ fontSize: 12.5, color: "var(--fg-2)" }}>
            No allele prior snapshots saved yet. Build one from your completed runs above or upload any{" "}
            <code>twain db-build</code> / <code>db-merge</code> <code>db.tsv</code> file.
          </div>
        ) : (
          priors.map((p) => (
            <div key={p.id} className="lib-row">
              <div>
                <div style={{ fontWeight: 550 }}>{p.name}</div>
                <div style={{ fontSize: 12, color: "var(--fg-2)" }}>
                  {p.rowCount.toLocaleString()} alleles · {formatBytes(p.byteSize)} ({formatBytes(p.compressedBytes)} stored)
                  {p.runs.length > 0 ? ` · ${p.runs.length} run${p.runs.length === 1 ? "" : "s"}` : ""} · sha256:{p.contentHash.slice(0, 8)} ·{" "}
                  {formatRelativeTime(p.createdAt)}
                </div>
              </div>
              <div style={{ display: "flex", gap: 4 }}>
                <button
                  type="button"
                  className="btn ghost sm"
                  onClick={() => void handleDownloadPrior(p)}
                  title="Download compiled db.tsv snapshot"
                >
                  <Download size={14} />
                </button>
                <button
                  type="button"
                  className="btn danger sm"
                  disabled={busy}
                  onClick={() => void onDeletePrior(p)}
                  title="Remove prior snapshot"
                >
                  <Trash2 size={14} />
                </button>
              </div>
            </div>
          ))
        )}
      </div>

      {/* Embedded & Custom Panels */}
      <div className="card">
        <div className="card-head">
          <div className="card-title">MADHatTeR &amp; Companion Panels</div>
          <button type="button" className="btn sm" onClick={() => setShowAddPanel((v) => !v)}>
            + Custom Panel
          </button>
        </div>

        {showAddPanel && (
          <div className="adv-panel" style={{ marginBottom: 14, marginTop: 0 }}>
            <div className="field">
              <label>Panel name</label>
              <input
                type="text"
                placeholder="e.g. Custom Panel v1"
                value={panelName}
                onChange={(e) => setPanelName(e.target.value)}
              />
            </div>
            <div className="form-grid-2">
              <div className="field">
                <label>amplicon_info.tsv</label>
                <input type="file" accept=".tsv,.txt" onChange={(e) => setAmpFile(e.target.files?.[0] ?? null)} />
              </div>
              <div className="field">
                <label>reference.fasta</label>
                <input type="file" accept=".fasta,.fa,.fna" onChange={(e) => setFastaFile(e.target.files?.[0] ?? null)} />
              </div>
            </div>
            <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
              <button type="button" className="btn sm" onClick={() => setShowAddPanel(false)}>
                Cancel
              </button>
              <button type="button" className="btn primary sm" disabled={working} onClick={() => void handleAddPanel()}>
                Save Panel
              </button>
            </div>
          </div>
        )}

        {customPanels.map((cp) => (
          <div key={cp.id} className="lib-row">
            <div>
              <div style={{ fontWeight: 550 }}>
                {cp.name} <span className="pill brand" style={{ marginLeft: 6 }}>Custom</span>
              </div>
              <div style={{ fontSize: 12, color: "var(--fg-2)" }}>
                {cp.targetCount} targets · added {formatRelativeTime(cp.createdAt)}
              </div>
            </div>
            <button type="button" className="btn danger sm" onClick={() => void onDeleteCustomPanel(cp.id)}>
              <Trash2 size={14} />
            </button>
          </div>
        ))}

        {PANEL_PRESETS.map((p) => (
          <div key={p.id} className="lib-row">
            <div>
              <div style={{ fontWeight: 550 }}>{p.label}</div>
              <div style={{ fontSize: 12, color: "var(--fg-2)" }}>{p.description}</div>
            </div>
            <span className="pill ok">Embedded</span>
          </div>
        ))}
      </div>
    </div>
  );
}

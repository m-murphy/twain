import { useEffect, useMemo, useState } from "react";
import {
  ArrowLeft,
  CheckCircle2,
  Cloud,
  Folder,
  Loader2,
  Lock,
  LogOut,
  RefreshCw,
  Search,
  Unlock,
} from "lucide-react";
import {
  applyBaseSpaceGrant,
  authorizeBaseSpace,
  BASESPACE_REGIONS,
  clearBaseSpaceSession,
  consumeRedirectOAuthHash,
  fetchCurrentUser,
  fetchDatasetFastqFiles,
  listProjectFastqDatasets,
  listProjects,
  loadBaseSpaceSession,
  resolveCustomBaseSpaceDomain,
  saveBaseSpaceSession,
  type BaseSpaceDataset,
  type BaseSpaceProject,
  type BaseSpaceSession,
} from "../lib/basespace";
import { formatBytes } from "../lib/format";
import type { BaseSpaceRemoteFastq } from "../types";

interface BaseSpaceBrowserProps {
  onStageFiles: (files: BaseSpaceRemoteFastq[], suggestedRunName?: string) => void;
  stagedCount: number;
}

function formatShortDate(iso: string): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
}

export function BaseSpaceBrowser({ onStageFiles, stagedCount }: BaseSpaceBrowserProps) {
  const [session, setSession] = useState<BaseSpaceSession | null>(() => loadBaseSpaceSession());
  const [regionId, setRegionId] = useState<string>(() => loadBaseSpaceSession()?.regionId ?? "us");
  const [customHost, setCustomHost] = useState<string>("");
  const [connecting, setConnecting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Projects state
  const [projects, setProjects] = useState<BaseSpaceProject[]>([]);
  const [loadingProjects, setLoadingProjects] = useState(false);
  const [projectQuery, setProjectQuery] = useState("");
  const [selectedProject, setSelectedProject] = useState<BaseSpaceProject | null>(null);

  // Datasets state (inside selected project)
  const [authorizingProject, setAuthorizingProject] = useState(false);
  const [datasets, setDatasets] = useState<BaseSpaceDataset[]>([]);
  const [loadingDatasets, setLoadingDatasets] = useState(false);
  const [datasetLoadStatus, setDatasetLoadStatus] = useState("");
  const [datasetQuery, setDatasetQuery] = useState("");
  const [appSessionFilter, setAppSessionFilter] = useState<string>("all");
  const [selectedDatasetIds, setSelectedDatasetIds] = useState<Set<string>>(new Set());

  // Staging files state
  const [staging, setStaging] = useState(false);
  const [stagingProgress, setStagingProgress] = useState("");

  // Handle same-tab redirect fallback (#bs_oauth=...) if a popup was redirected directly
  useEffect(() => {
    const redirectPayload = consumeRedirectOAuthHash();
    if (!redirectPayload) return;
    if (!redirectPayload.ok) {
      setError(redirectPayload.error);
      return;
    }
    const { accessToken, apiBase, scope } = redirectPayload.result;
    const matchedRegion = BASESPACE_REGIONS.find((r) => r.apiBase === apiBase);
    const webBase = matchedRegion?.webBase ?? apiBase.replace("://api.", "://");
    if (/^read (project|run) \d+$/i.test(scope.trim())) {
      // Incremental per-project or per-run grant: add it to the existing sign-in.
      const existing = loadBaseSpaceSession();
      const updated = existing && applyBaseSpaceGrant(existing, scope, accessToken);
      if (updated) {
        saveBaseSpaceSession(updated);
        setSession(updated);
      }
      return;
    }
    setConnecting(true);
    void fetchCurrentUser(apiBase, accessToken)
      .then((user) => {
        const next: BaseSpaceSession = {
          regionId: matchedRegion?.id ?? "custom",
          webBase,
          apiBase,
          browseToken: accessToken,
          user,
          projectTokens: {},
          runTokens: {},
        };
        saveBaseSpaceSession(next);
        setSession(next);
      })
      .catch((err) => setError(err instanceof Error ? err.message : "Failed to load BaseSpace user."))
      .finally(() => setConnecting(false));
  }, []);

  const loadProjectsForSession = async (sess: BaseSpaceSession) => {
    setLoadingProjects(true);
    setError(null);
    try {
      const list = await listProjects(sess.apiBase, sess.browseToken);
      setProjects(list);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Failed to list BaseSpace projects.";
      setError(msg);
      if (msg.toLowerCase().includes("expired") || msg.toLowerCase().includes("unauthorized")) {
        clearBaseSpaceSession();
        setSession(null);
      }
    } finally {
      setLoadingProjects(false);
    }
  };

  useEffect(() => {
    if (session && projects.length === 0 && !loadingProjects) {
      void loadProjectsForSession(session);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session?.browseToken]);

  const handleConnect = async () => {
    setError(null);
    let webBase: string;
    let apiBase: string;
    if (regionId === "custom") {
      const resolved = resolveCustomBaseSpaceDomain(customHost);
      if (!resolved) {
        setError("Enter a valid BaseSpace domain ending in .basespace.illumina.com.");
        return;
      }
      webBase = resolved.webBase;
      apiBase = resolved.apiBase;
    } else {
      const reg = BASESPACE_REGIONS.find((r) => r.id === regionId) ?? BASESPACE_REGIONS[0]!;
      webBase = reg.webBase;
      apiBase = reg.apiBase;
    }

    setConnecting(true);
    try {
      const auth = await authorizeBaseSpace({
        scope: "browse global",
        webBase,
        apiBase,
      });
      const user = await fetchCurrentUser(auth.apiBase, auth.accessToken);
      const next: BaseSpaceSession = {
        regionId,
        webBase,
        apiBase: auth.apiBase,
        browseToken: auth.accessToken,
        user,
        projectTokens: {},
        runTokens: {},
      };
      saveBaseSpaceSession(next);
      setSession(next);
      setSelectedProject(null);
      setDatasets([]);
      await loadProjectsForSession(next);
    } catch (err) {
      setError(err instanceof Error ? err.message : "BaseSpace sign-in failed.");
    } finally {
      setConnecting(false);
    }
  };

  const handleDisconnect = () => {
    clearBaseSpaceSession();
    setSession(null);
    setProjects([]);
    setSelectedProject(null);
    setDatasets([]);
    setSelectedDatasetIds(new Set());
    setError(null);
  };

  const loadDatasetsForProject = async (sess: BaseSpaceSession, proj: BaseSpaceProject, projectToken: string) => {
    setLoadingDatasets(true);
    setDatasetLoadStatus("Loading FASTQ datasets…");
    setError(null);
    try {
      const list = await listProjectFastqDatasets(sess.apiBase, projectToken, proj.id, (loaded, total) => {
        setDatasetLoadStatus(
          total ? `Loading FASTQ datasets (${loaded} / ${total})…` : `Loading FASTQ datasets (${loaded})…`
        );
      });
      setDatasets(list);
      setAppSessionFilter("all");
      setDatasetQuery("");
      // Pre-select all non-archived, non-Undetermined datasets if reasonably sized
      const preselect = list
        .filter((d) => !d.isArchived && !/^undetermined/i.test(d.name))
        .map((d) => d.id);
      setSelectedDatasetIds(new Set(preselect));
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Failed to list project FASTQ datasets.";
      setError(msg);
      if (msg.toLowerCase().includes("denied") || msg.toLowerCase().includes("expired")) {
        const nextTokens = { ...sess.projectTokens };
        delete nextTokens[proj.id];
        const updated = { ...sess, projectTokens: nextTokens };
        saveBaseSpaceSession(updated);
        setSession(updated);
      }
    } finally {
      setLoadingDatasets(false);
      setDatasetLoadStatus("");
    }
  };

  const handleSelectProject = (proj: BaseSpaceProject) => {
    if (!session) return;
    setSelectedProject(proj);
    setDatasets([]);
    setSelectedDatasetIds(new Set());
    setError(null);
    const existingToken = session.projectTokens[proj.id];
    if (existingToken) {
      void loadDatasetsForProject(session, proj, existingToken);
    }
  };

  const handleAuthorizeProject = async () => {
    if (!session || !selectedProject) return;
    setAuthorizingProject(true);
    setError(null);
    try {
      const auth = await authorizeBaseSpace({
        scope: `read project ${selectedProject.id}`,
        webBase: session.webBase,
        apiBase: session.apiBase,
      });
      const updated: BaseSpaceSession = {
        ...session,
        projectTokens: {
          ...session.projectTokens,
          [selectedProject.id]: auth.accessToken,
        },
      };
      saveBaseSpaceSession(updated);
      setSession(updated);
      await loadDatasetsForProject(updated, selectedProject, auth.accessToken);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Project authorization failed.");
    } finally {
      setAuthorizingProject(false);
    }
  };

  const filteredProjects = useMemo(() => {
    const q = projectQuery.trim().toLowerCase();
    if (!q) return projects;
    return projects.filter(
      (p) => p.name.toLowerCase().includes(q) || p.ownerName.toLowerCase().includes(q) || p.id.includes(q)
    );
  }, [projects, projectQuery]);

  const appSessions = useMemo(() => {
    const map = new Map<string, { id: string; name: string; count: number }>();
    for (const d of datasets) {
      const key = d.appSessionId ?? "__none__";
      const label = d.appSessionName ?? "Other / Uploaded FASTQs";
      const existing = map.get(key);
      if (existing) existing.count += 1;
      else map.set(key, { id: key, name: label, count: 1 });
    }
    return [...map.values()].sort((a, b) => b.count - a.count);
  }, [datasets]);

  const visibleDatasets = useMemo(() => {
    const q = datasetQuery.trim().toLowerCase();
    return datasets.filter((d) => {
      if (appSessionFilter !== "all" && (d.appSessionId ?? "__none__") !== appSessionFilter) return false;
      if (q && !d.name.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [datasets, datasetQuery, appSessionFilter]);

  const selectedVisibleCount = useMemo(
    () => visibleDatasets.filter((d) => selectedDatasetIds.has(d.id)).length,
    [visibleDatasets, selectedDatasetIds]
  );

  const selectedTotalBytes = useMemo(() => {
    let sum = 0;
    for (const d of datasets) {
      if (selectedDatasetIds.has(d.id)) sum += d.totalSize;
    }
    return sum;
  }, [datasets, selectedDatasetIds]);

  const toggleDataset = (id: string) => {
    setSelectedDatasetIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const selectAllVisible = (excludeUndetermined = false) => {
    setSelectedDatasetIds((prev) => {
      const next = new Set(prev);
      for (const d of visibleDatasets) {
        if (d.isArchived) continue;
        if (excludeUndetermined && /^undetermined/i.test(d.name)) {
          next.delete(d.id);
        } else {
          next.add(d.id);
        }
      }
      return next;
    });
  };

  const clearVisibleSelection = () => {
    setSelectedDatasetIds((prev) => {
      const next = new Set(prev);
      for (const d of visibleDatasets) next.delete(d.id);
      return next;
    });
  };

  const handleStageSelected = async () => {
    if (!session || !selectedProject) return;
    const projectToken = session.projectTokens[selectedProject.id];
    if (!projectToken) {
      setError("Authorize read access to this project first.");
      return;
    }
    const ids = [...selectedDatasetIds];
    if (ids.length === 0) {
      setError("Select at least one FASTQ dataset.");
      return;
    }

    setStaging(true);
    setError(null);
    setStagingProgress(`Fetching FASTQ metadata (0 / ${ids.length})…`);
    try {
      const files = await fetchDatasetFastqFiles(
        session.apiBase,
        projectToken,
        ids,
        (done, total) => setStagingProgress(`Fetching FASTQ metadata (${done} / ${total})…`),
        8,
        {
          projectId: selectedProject.id,
          appSessionIds: Object.fromEntries(datasets.map((d) => [d.id, d.appSessionId])),
        }
      );
      if (files.length === 0) {
        setError("No .fastq.gz files were found inside the selected datasets.");
        return;
      }
      const cleanProj = selectedProject.name.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^_+|_+$/g, "");
      onStageFiles(files, cleanProj || undefined);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to fetch FASTQ file list from BaseSpace.");
    } finally {
      setStaging(false);
      setStagingProgress("");
    }
  };

  // --- View 1: Disconnected ---
  if (!session) {
    return (
      <div className="bs-panel">
        <div className="bs-header">
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <Cloud size={16} style={{ color: "var(--brand)" }} />
            <span style={{ fontWeight: 600, fontSize: 13.5 }}>Connect Illumina BaseSpace</span>
          </div>
          <span className="pill brand">Read-only OAuth</span>
        </div>

        <div style={{ fontSize: 12.5, color: "var(--fg-2)", lineHeight: 1.5 }}>
          Sign in with your BaseSpace Sequence Hub account to browse projects and stream paired{" "}
          <code>.fastq.gz</code> files directly from Illumina S3 into local WebAssembly.
        </div>

        <div className="bs-connect-row">
          <select
            value={regionId}
            onChange={(e) => setRegionId(e.target.value)}
            disabled={connecting}
            aria-label="BaseSpace region"
          >
            {BASESPACE_REGIONS.map((r) => (
              <option key={r.id} value={r.id}>
                {r.label}
              </option>
            ))}
            <option value="custom">Custom / Enterprise Domain…</option>
          </select>

          <button
            type="button"
            className="btn primary"
            onClick={() => void handleConnect()}
            disabled={connecting}
            style={{ whiteSpace: "nowrap" }}
          >
            {connecting ? <Loader2 size={14} className="spin" /> : <Cloud size={14} />}
            {connecting ? "Waiting for BaseSpace…" : "Sign in with BaseSpace"}
          </button>
        </div>

        {regionId === "custom" && (
          <input
            type="text"
            className="bs-input"
            value={customHost}
            onChange={(e) => setCustomHost(e.target.value)}
            placeholder="your-org.basespace.illumina.com"
            disabled={connecting}
          />
        )}

        {error && <div className="alert-banner err" style={{ marginTop: 4 }}>{error}</div>}
      </div>
    );
  }

  const projectToken = selectedProject ? session.projectTokens[selectedProject.id] : undefined;

  // --- View 2 / 3: Connected (Project list or Dataset picker) ---
  return (
    <div className="bs-panel">
      <div className="bs-header">
        <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
          <Cloud size={15} style={{ color: "var(--brand)", flexShrink: 0 }} />
          <span style={{ fontWeight: 600, fontSize: 13, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
            {session.user.name}
          </span>
          {session.user.isWorkgroup && <span className="pill brand">Workgroup</span>}
          {session.user.email && (
            <span style={{ fontSize: 11.5, color: "var(--fg-2)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
              {session.user.email}
            </span>
          )}
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
          {!selectedProject && (
            <button
              type="button"
              className="btn sm ghost"
              onClick={() => void loadProjectsForSession(session)}
              disabled={loadingProjects}
              title="Refresh projects"
            >
              <RefreshCw size={12} className={loadingProjects ? "spin" : ""} />
            </button>
          )}
          <button
            type="button"
            className="btn sm ghost"
            onClick={handleDisconnect}
            title="Disconnect BaseSpace"
          >
            <LogOut size={12} /> Sign out
          </button>
        </div>
      </div>

      {!selectedProject ? (
        <>
          <div className="bs-search-wrap">
            <Search size={13} style={{ color: "var(--fg-3)", flexShrink: 0 }} />
            <input
              type="text"
              value={projectQuery}
              onChange={(e) => setProjectQuery(e.target.value)}
              placeholder={`Search ${projects.length} BaseSpace projects…`}
            />
          </div>

          {loadingProjects ? (
            <div className="bs-empty">
              <Loader2 size={15} className="spin" /> Loading BaseSpace projects…
            </div>
          ) : filteredProjects.length === 0 ? (
            <div className="bs-empty">
              {projects.length === 0
                ? "No BaseSpace projects found for this account/workgroup."
                : "No projects match that search."}
            </div>
          ) : (
            <div className="bs-list">
              {filteredProjects.map((p) => {
                const unlocked = Boolean(session.projectTokens[p.id]);
                return (
                  <button
                    key={p.id}
                    type="button"
                    className="bs-list-row"
                    onClick={() => handleSelectProject(p)}
                  >
                    <Folder size={14} style={{ color: "var(--brand)", flexShrink: 0 }} />
                    <div className="bs-list-main">
                      <span className="bs-list-title">{p.name}</span>
                      <span className="bs-list-sub">
                        {p.ownerName ? `${p.ownerName} · ` : ""}
                        {formatBytes(p.totalSize)}
                        {p.dateModified ? ` · ${formatShortDate(p.dateModified)}` : ""}
                      </span>
                    </div>
                    {unlocked ? (
                      <span className="pill ok" style={{ fontSize: 10.5, padding: "1px 6px" }} title="Read access granted this session">
                        <Unlock size={10} /> Ready
                      </span>
                    ) : (
                      <span className="pill" style={{ fontSize: 10.5, padding: "1px 6px" }}>
                        Open
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          )}
        </>
      ) : (
        <>
          <div className="bs-subbar">
            <button
              type="button"
              className="btn sm"
              onClick={() => {
                setSelectedProject(null);
                setDatasets([]);
                setError(null);
              }}
              disabled={staging || authorizingProject}
            >
              <ArrowLeft size={12} /> Projects
            </button>
            <div style={{ fontWeight: 600, fontSize: 13, flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
              {selectedProject.name}
            </div>
            {projectToken && (
              <button
                type="button"
                className="btn sm ghost"
                onClick={() => void loadDatasetsForProject(session, selectedProject, projectToken)}
                disabled={loadingDatasets || staging}
                title="Refresh datasets"
              >
                <RefreshCw size={12} className={loadingDatasets ? "spin" : ""} />
              </button>
            )}
          </div>

          {!projectToken ? (
            <div className="bs-auth-gate">
              <Lock size={16} style={{ color: "var(--brand)" }} />
              <div style={{ fontWeight: 600, fontSize: 13 }}>Authorize read-only access to this project</div>
              <div style={{ fontSize: 12, color: "var(--fg-2)", maxWidth: 420 }}>
                BaseSpace scopes file downloads per project. Approve read-only access to{" "}
                <strong>{selectedProject.name}</strong> to list and stream its FASTQ datasets.
              </div>
              <button
                type="button"
                className="btn primary"
                onClick={() => void handleAuthorizeProject()}
                disabled={authorizingProject}
              >
                {authorizingProject ? <Loader2 size={14} className="spin" /> : <Unlock size={14} />}
                {authorizingProject ? "Waiting for BaseSpace…" : `Authorize "${selectedProject.name}"`}
              </button>
            </div>
          ) : loadingDatasets ? (
            <div className="bs-empty">
              <Loader2 size={15} className="spin" /> {datasetLoadStatus || "Loading FASTQ datasets…"}
            </div>
          ) : datasets.length === 0 ? (
            <div className="bs-empty">
              No FASTQ datasets (<code>illumina.fastq.v1.8</code>) were found in this project.
            </div>
          ) : (
            <>
              <div className="bs-filter-row">
                <div className="bs-search-wrap" style={{ flex: 1 }}>
                  <Search size={13} style={{ color: "var(--fg-3)", flexShrink: 0 }} />
                  <input
                    type="text"
                    value={datasetQuery}
                    onChange={(e) => setDatasetQuery(e.target.value)}
                    placeholder={`Filter ${datasets.length} FASTQ datasets…`}
                    disabled={staging}
                  />
                </div>
                {appSessions.length > 1 && (
                  <select
                    value={appSessionFilter}
                    onChange={(e) => setAppSessionFilter(e.target.value)}
                    disabled={staging}
                    style={{ maxWidth: 240 }}
                    title="Filter by BaseSpace FASTQ Generation / BCL Convert run"
                  >
                    <option value="all">All runs ({datasets.length})</option>
                    {appSessions.map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.name} ({s.count})
                      </option>
                    ))}
                  </select>
                )}
              </div>

              <div className="bs-select-bar">
                <span style={{ fontSize: 11.5, color: "var(--fg-2)" }}>
                  {selectedDatasetIds.size} of {datasets.length} selected ({formatBytes(selectedTotalBytes)})
                  {visibleDatasets.length !== datasets.length
                    ? ` · ${selectedVisibleCount} in view`
                    : ""}
                </span>
                <div style={{ display: "flex", gap: 10, fontSize: 11.5 }}>
                  <button
                    type="button"
                    className="inline-link"
                    onClick={() => selectAllVisible(true)}
                    disabled={staging}
                  >
                    Select samples
                  </button>
                  <button
                    type="button"
                    className="inline-link"
                    onClick={() => selectAllVisible(false)}
                    disabled={staging}
                  >
                    All
                  </button>
                  <button
                    type="button"
                    className="inline-link"
                    onClick={clearVisibleSelection}
                    disabled={staging}
                  >
                    Clear
                  </button>
                </div>
              </div>

              <div className="bs-list">
                {visibleDatasets.map((d) => {
                  const checked = selectedDatasetIds.has(d.id);
                  return (
                    <label
                      key={d.id}
                      className={`bs-dataset-row ${checked ? "checked" : ""} ${d.isArchived ? "disabled" : ""}`}
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={d.isArchived || staging}
                        onChange={() => toggleDataset(d.id)}
                      />
                      <span className="bs-dataset-name" title={d.name}>
                        {d.name}
                      </span>
                      {d.isArchived && (
                        <span className="pill warn" style={{ fontSize: 10, padding: "1px 5px" }}>
                          Archived
                        </span>
                      )}
                      <span className="bs-dataset-size">{formatBytes(d.totalSize)}</span>
                    </label>
                  );
                })}
              </div>

              <div className="bs-footer">
                <div style={{ fontSize: 11.5, color: "var(--fg-2)" }}>
                  {stagingProgress ? (
                    <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                      <Loader2 size={12} className="spin" /> {stagingProgress}
                    </span>
                  ) : stagedCount > 0 ? (
                    <span style={{ display: "inline-flex", alignItems: "center", gap: 5, color: "var(--ok)" }}>
                      <CheckCircle2 size={13} /> {stagedCount} paired samples staged below
                    </span>
                  ) : (
                    "FASTQs stream directly from S3 into local WASM when you start the run."
                  )}
                </div>
                <button
                  type="button"
                  className="btn primary"
                  disabled={staging || selectedDatasetIds.size === 0}
                  onClick={() => void handleStageSelected()}
                >
                  {staging ? <Loader2 size={14} className="spin" /> : <Cloud size={14} />}
                  {staging
                    ? "Loading files…"
                    : `Stage ${selectedDatasetIds.size} dataset${selectedDatasetIds.size === 1 ? "" : "s"}`}
                </button>
              </div>
            </>
          )}
        </>
      )}

      {error && <div className="alert-banner err" style={{ marginTop: 4 }}>{error}</div>}
    </div>
  );
}

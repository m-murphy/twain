import { Component, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Menu } from "lucide-react";
import { registerSW } from "virtual:pwa-register";
import { LibraryView } from "./components/LibraryView";
import { NewRunView, type RunSubmission } from "./components/NewRunView";
import { RunDetailView } from "./components/RunDetailView";
import { RunProgressView } from "./components/RunProgressView";
import { Sidebar, type AppRoute } from "./components/Sidebar";
import { UsageNoticeBar } from "./components/UsageNoticeBar";
import { UsagePrivacyModal } from "./components/UsagePrivacyModal";
import {
  classifyInputSources,
  classifyPanel,
  usageAnalytics,
} from "./analytics";
import {
  compilePriorFromRuns,
  executeNewRun,
  executeReannotateRun,
  executeRecallRun,
  projectRunExport,
  type PausedState,
  type ProjectRunOptions,
} from "./engine/runner";
import { invalidateQueryCache } from "./engine/queryWorker";
import { isAbortError } from "./lib/abort";
import { inspectPriorDb } from "./lib/priorDb";
import { computeRunQc, reapplyQcThresholds } from "./lib/qc";
import {
  clearRunOverride,
  deleteResistanceProfile,
  duplicateResistanceProfile,
  getAllResistanceProfiles,
  loadResistanceProfileStore,
  pruneRunOverrides,
  renameResistanceProfile,
  resetResistanceProfile,
  resolveRunResistance,
  saveResistanceProfile,
  saveResistanceProfileAsNew,
  saveResistanceProfileStore,
  selectResistanceProfile,
  setDefaultResistanceProfile,
  updateResistanceSettings,
  type ResistanceProfileStore,
} from "./lib/resistanceProfiles";
import type { ResistanceProfileActions } from "./components/ResistanceProfilePopover";
import {
  BUILTIN_EXPORT_PROFILES,
  createCustomExportProfile,
  getAllExportProfiles,
  loadExportProfileStore,
  normalizeExportSettings,
  saveExportProfileStore,
  type ExportProfile,
  type ExportProfileSettings,
  type ExportProfileStore,
} from "./lib/exportProfiles";
import {
  BUILTIN_QC_PROFILES,
  getActiveProfile,
  getAllProfiles,
  getEffectiveThresholds,
  loadQcProfileStore,
  normalizeQcThresholds,
  saveQcProfileStore,
  type QcProfile,
  type QcProfileStore,
  type QcThresholds,
} from "./lib/qcThresholds";
import { attachSampleSheetToRun } from "./sampleSheet/attachToRun";
import {
  DEFAULT_RUN_VIEW,
  appStateEquals,
  parseAppLocation,
  syncBrowserHistory,
  type AppUrlState,
  type RunViewState,
} from "./lib/urlState";
import {
  BUILD_INFO,
  compareUrl,
  fetchRemoteBuildInfo,
  formatBuildTag,
  isRemoteBuildNewer,
  isStandalonePwa,
  type AppUpdateState,
} from "./lib/version";
import {
  buildCustomPanelPayload,
  buildEmbeddedPanel,
  normalizeCustomAmpliconInfo,
  resolvePresetPanel,
  type MergedPanelPayload,
} from "./panels/catalog";
import {
  clearAllTwainDb,
  deleteCustomPanelRecord,
  deletePriorRecord,
  deleteRunRecord,
  listCustomPanels,
  listPriors,
  listRuns,
  saveCustomPanelRecord,
  savePriorRecord,
  saveRun,
} from "./storage/db";
import {
  clearAllTwainOpfs,
  deletePriorSnapshot,
  deleteRunEvidence,
  deleteRunFiles,
  inspectTwainStorage,
  readRunOutputText,
  requestPersistentStorage,
  sweepOrphanedTwainStorage,
  writePriorSnapshot,
  type TwainStorageBreakdown,
} from "./storage/opfs";
import {
  isRemoteFastq,
  type ActiveRunProgress,
  type CustomPanelRecord,
  type ExportReceipt,
  type MatchedFastqPair,
  type PriorDbRecord,
  type QueuedRunSummary,
  type RunOptions,
  type RunRecord,
  type SampleMeta,
  type SampleRole,
  type SampleSheetSourceRef,
} from "./types";

type QueuedJob =
  | {
      queueId: string;
      kind: "new-run";
      runName: string;
      pairs: MatchedFastqPair[];
      panel: MergedPanelPayload;
      prior: PriorDbRecord | null;
      sampleMeta: Record<string, SampleMeta>;
      sampleSheetSources?: SampleSheetSourceRef[];
      options: RunOptions;
    }
  | {
      queueId: string;
      kind: "recall";
      runId: string;
      runName: string;
      sampleCount: number;
      panelLabel: string;
      priorId: string | null;
      priorLabel: string;
      options: RunOptions;
    };

function getInitialTheme(): "light" | "dark" {
  const saved = localStorage.getItem("twain-theme");
  if (saved === "light" || saved === "dark") return saved;
  return window.matchMedia?.("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

interface ViewErrorBoundaryProps {
  resetKey: string;
  onResetToNewRun: () => void;
  children: ReactNode;
}

class ViewErrorBoundary extends Component<ViewErrorBoundaryProps, { error: Error | null }> {
  override state: { error: Error | null } = { error: null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  override componentDidCatch() {
    usageAnalytics.recordError("view-crash");
  }

  override componentDidUpdate(prevProps: ViewErrorBoundaryProps) {
    if (prevProps.resetKey !== this.props.resetKey && this.state.error) {
      this.setState({ error: null });
    }
  }

  override render() {
    if (this.state.error) {
      return (
        <div className="card" style={{ maxWidth: 560, margin: "28px auto" }}>
          <div className="page-title" style={{ marginBottom: 6 }}>
            Couldn&apos;t render this view
          </div>
          <div className="page-sub" style={{ marginBottom: 14 }}>
            {this.state.error.message || "Unexpected rendering error."}
          </div>
          <div style={{ display: "flex", gap: 8 }}>
            <button
              type="button"
              className="btn primary sm"
              onClick={() => {
                this.setState({ error: null });
                this.props.onResetToNewRun();
              }}
            >
              Go to New Run
            </button>
            <button
              type="button"
              className="btn sm"
              onClick={() => window.location.reload()}
            >
              Reload
            </button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

export function App() {
  const [theme, setTheme] = useState<"light" | "dark">(getInitialTheme);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [privacyModalOpen, setPrivacyModalOpen] = useState(false);
  const [initialRouteResolved, setInitialRouteResolved] = useState(false);
  const [sidebarCollapsed, setSidebarCollapsed] = useState<boolean>(() => {
    try {
      return localStorage.getItem("twain-sidebar-collapsed") === "true";
    } catch {
      return false;
    }
  });
  const [runs, setRuns] = useState<RunRecord[]>([]);
  const [priors, setPriors] = useState<PriorDbRecord[]>([]);
  const [customPanels, setCustomPanels] = useState<CustomPanelRecord[]>([]);
  const [qcProfileStore, setQcProfileStore] = useState<QcProfileStore>(loadQcProfileStore);

  const qcProfiles = useMemo(() => getAllProfiles(qcProfileStore), [qcProfileStore]);
  const activeQcProfile = useMemo(() => getActiveProfile(qcProfileStore), [qcProfileStore]);
  const qcThresholds = useMemo(() => getEffectiveThresholds(qcProfileStore), [qcProfileStore]);

  const [exportProfileStore, setExportProfileStore] = useState<ExportProfileStore>(() => loadExportProfileStore());
  const exportProfiles = useMemo(() => getAllExportProfiles(exportProfileStore), [exportProfileStore]);

  useEffect(() => {
    saveExportProfileStore(exportProfileStore);
  }, [exportProfileStore]);

  // Runs with verdicts dynamically evaluated against the active global QC profile (keeps Sidebar dots in sync!)
  const evaluatedRuns = useMemo(
    () =>
      runs.map((r) => ({
        ...r,
        qc: reapplyQcThresholds(r.qc, qcThresholds, r.sampleMeta, r.options.negativePatterns),
      })),
    [runs, qcThresholds]
  );

  useEffect(() => {
    saveQcProfileStore(qcProfileStore);
  }, [qcProfileStore]);

  const [resistanceStore, setResistanceStore] = useState<ResistanceProfileStore>(loadResistanceProfileStore);
  const resistanceStoreRef = useRef(resistanceStore);
  resistanceStoreRef.current = resistanceStore;
  useEffect(() => {
    saveResistanceProfileStore(resistanceStore);
  }, [resistanceStore]);
  const initialParsed = useMemo(
    () => parseAppLocation(window.location.hash, window.history.state),
    []
  );
  const [navState, setNavState] = useState<AppUrlState>(initialParsed.state);
  const [historyDepth, setHistoryDepth] = useState<number>(initialParsed.depth);
  const route = navState.route;
  const runView = navState.runView;

  const [activeRun, setActiveRun] = useState<ActiveRunProgress | null>(null);
  const [reannotatingRunId, setReannotatingRunId] = useState<string | null>(null);
  const [queue, setQueue] = useState<QueuedJob[]>([]);
  const [drainTick, setDrainTick] = useState(0);
  const [storageInfo, setStorageInfo] = useState<TwainStorageBreakdown>({
    outputsBytes: 0,
    evidenceBytes: 0,
    priorsBytes: 0,
    orphanedBytes: 0,
    twainTotalBytes: 0,
    originUsageBytes: 0,
    quotaBytes: 0,
    persisted: false,
  });
  const [toastMsg, setToastMsg] = useState<string | null>(null);
  const [updateState, setUpdateState] = useState<AppUpdateState>(() => ({
    offlineReady: false,
    swActive: typeof navigator !== "undefined" && Boolean(navigator.serviceWorker?.controller),
    swWaiting: false,
    remoteBuild: null,
    updateAvailable: false,
    checking: false,
    lastCheckedAt: null,
    checkError: null,
    online: typeof navigator !== "undefined" ? navigator.onLine : true,
    standalone: isStandalonePwa(),
  }));

  const abortRef = useRef<AbortController | null>(null);
  /** Set while the active run waits for the user to re-authorise a remote provider. */
  const [pausedRun, setPausedRun] = useState<PausedState | null>(null);
  const runningRef = useRef(false);
  const runsRef = useRef<RunRecord[]>(runs);
  const priorsRef = useRef<PriorDbRecord[]>(priors);
  const routeRef = useRef<AppRoute>(route);
  const navStateRef = useRef<AppUrlState>(navState);
  const historyDepthRef = useRef<number>(historyDepth);
  const queueLenRef = useRef(0);
  const toastTimer = useRef<number | null>(null);
  const swRegRef = useRef<ServiceWorkerRegistration | null>(null);
  const updateSWRef = useRef<((reloadPage?: boolean) => Promise<void>) | null>(null);
  const checkingUpdateRef = useRef(false);
  const lastUpdateCheckRef = useRef(0);

  runsRef.current = runs;
  priorsRef.current = priors;
  routeRef.current = route;
  navStateRef.current = navState;
  historyDepthRef.current = historyDepth;
  queueLenRef.current = queue.length;

  const commitNav = useCallback(
    (next: AppUrlState, mode: "push" | "replace" | "none" = "push") => {
      setNavState(next);
      if (mode === "none") return;
      const nextDepth = mode === "push" ? historyDepthRef.current + 1 : historyDepthRef.current;
      const changed = syncBrowserHistory(next, mode, nextDepth);
      if (mode === "push" && changed) {
        setHistoryDepth(nextDepth);
      }
    },
    []
  );

  const navigateRoute = useCallback(
    (nextRoute: AppRoute, mode: "push" | "replace" = "push") => {
      commitNav({ route: nextRoute, runView: { ...DEFAULT_RUN_VIEW } }, mode);
    },
    [commitNav]
  );

  const updateRunView = useCallback(
    (nextRunView: RunViewState, mode: "push" | "replace" | "none" = "push") => {
      commitNav({ route: navStateRef.current.route, runView: nextRunView }, mode);
    },
    [commitNav]
  );

  // Sync with browser Back / Forward buttons and manual hash edits
  useEffect(() => {
    const onPopOrHash = () => {
      const parsed = parseAppLocation(window.location.hash, window.history.state);
      setNavState((prev) => (appStateEquals(prev, parsed.state) ? prev : parsed.state));
      setHistoryDepth(parsed.depth);
    };
    window.addEventListener("popstate", onPopOrHash);
    window.addEventListener("hashchange", onPopOrHash);
    return () => {
      window.removeEventListener("popstate", onPopOrHash);
      window.removeEventListener("hashchange", onPopOrHash);
    };
  }, []);

  const notify = useCallback((msg: string) => {
    setToastMsg(msg);
    if (toastTimer.current) window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToastMsg(null), 3200);
  }, []);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    localStorage.setItem("twain-theme", theme);
  }, [theme]);

  useEffect(() => {
    try {
      localStorage.setItem("twain-sidebar-collapsed", String(sidebarCollapsed));
    } catch {
      // ignore
    }
  }, [sidebarCollapsed]);

  // Global ⌘\ / Ctrl+\ shortcut to toggle collapsible sidebar rail
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === "\\") {
        e.preventDefault();
        setSidebarCollapsed((c) => !c);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const refreshStorage = useCallback(
    async (explicitRuns?: RunRecord[], explicitPriors?: PriorDbRecord[]) => {
      const rList = explicitRuns ?? runsRef.current;
      const pList = explicitPriors ?? priorsRef.current;
      const info = await inspectTwainStorage(
        rList.map((r) => r.id),
        pList.map((p) => p.contentHash)
      );
      setStorageInfo(info);
    },
    []
  );

  const checkForUpdates = useCallback(
    async (manual = false) => {
      if (checkingUpdateRef.current) return;
      if (typeof navigator !== "undefined" && !navigator.onLine) {
        setUpdateState((prev) => ({
          ...prev,
          online: false,
          checkError: "Offline",
        }));
        if (manual) notify("Offline — reconnect to check for updates");
        return;
      }

      checkingUpdateRef.current = true;
      lastUpdateCheckRef.current = Date.now();
      setUpdateState((prev) => ({ ...prev, checking: true, checkError: null, online: true }));

      try {
        const [, remote] = await Promise.all([
          swRegRef.current?.update().catch(() => undefined),
          fetchRemoteBuildInfo().catch(() => null),
        ]);

        const swWaiting = Boolean(swRegRef.current?.waiting);
        const swActive = Boolean(
          swRegRef.current?.active ||
            (typeof navigator !== "undefined" && navigator.serviceWorker?.controller)
        );
        const remoteIsNewer = remote ? isRemoteBuildNewer(BUILD_INFO, remote) : false;

        let foundUpdate = false;
        setUpdateState((prev) => {
          const nextSwWaiting = prev.swWaiting || swWaiting;
          const nextUpdateAvailable = prev.updateAvailable || nextSwWaiting || remoteIsNewer;
          foundUpdate = nextUpdateAvailable;
          return {
            ...prev,
            swActive,
            swWaiting: nextSwWaiting,
            remoteBuild: remote ?? prev.remoteBuild,
            updateAvailable: nextUpdateAvailable,
            checking: false,
            lastCheckedAt: Date.now(),
            checkError: remote ? null : "Could not fetch version manifest",
          };
        });

        if (manual) {
          if (foundUpdate) {
            notify(
              remote && remoteIsNewer
                ? `Update available: ${formatBuildTag(remote)}`
                : "A newer version of twain is ready to reload"
            );
          } else if (!remote) {
            notify("Could not check for updates right now");
          } else {
            notify(`Up to date (${formatBuildTag(BUILD_INFO)})`);
          }
        }
      } finally {
        checkingUpdateRef.current = false;
      }
    },
    [notify]
  );

  const applyUpdate = useCallback(async () => {
    if (runningRef.current || queueLenRef.current > 0) {
      notify("Wait for the active run to finish before reloading");
      return;
    }
    usageAnalytics.recordAction("update-applied");
    usageAnalytics.flushSession({ preferBeacon: true });
    if (updateSWRef.current) {
      await updateSWRef.current(true);
      return;
    }
    if (swRegRef.current) {
      try {
        await swRegRef.current.update();
      } catch {
        // ignore
      }
      if (swRegRef.current.waiting) {
        let reloaded = false;
        const doReload = () => {
          if (reloaded) return;
          reloaded = true;
          window.location.reload();
        };
        navigator.serviceWorker?.addEventListener("controllerchange", doReload, { once: true });
        swRegRef.current.waiting.postMessage({ type: "SKIP_WAITING" });
        window.setTimeout(doReload, 1500);
        return;
      }
    }
    window.location.reload();
  }, [notify]);

  // Initialize anonymous usage counts (opt-out, offline-queued, honors GPC/DNT)
  useEffect(() => {
    usageAnalytics.init();
  }, []);

  // Track which top-level views and run tabs users visit (wait until initial route settles)
  useEffect(() => {
    if (!initialRouteResolved) return;
    if (route.kind === "run") {
      usageAnalytics.recordView(`run:${runView.tab}`);
    } else {
      usageAnalytics.recordView(route.kind);
    }
  }, [initialRouteResolved, route.kind, runView.tab]);

  useEffect(() => {
    void (async () => {
      try {
        const [r, p, cp] = await Promise.all([listRuns(), listPriors(), listCustomPanels()]);
        setResistanceStore((prev) => pruneRunOverrides(prev, r.map((run) => run.id)));
        setRuns(r);
        setPriors(p);
        setCustomPanels(cp);
        const current = parseAppLocation(window.location.hash, window.history.state);
        if (!current.hasExplicitHash) {
          const defaultRoute: AppRoute = r.length > 0 ? { kind: "run", runId: r[0]!.id } : { kind: "new-run" };
          navigateRoute(defaultRoute, "replace");
        } else if (
          current.state.route.kind === "run" &&
          !r.some((run) => run.id === (current.state.route as { kind: "run"; runId: string }).runId)
        ) {
          const fallback: AppRoute = r.length > 0 ? { kind: "run", runId: r[0]!.id } : { kind: "new-run" };
          navigateRoute(fallback, "replace");
        } else if (current.state.route.kind === "running" && !runningRef.current) {
          const fallback: AppRoute = r.length > 0 ? { kind: "run", runId: r[0]!.id } : { kind: "new-run" };
          navigateRoute(fallback, "replace");
        } else {
          // Ensure initial history entry has canonical depth/state
          syncBrowserHistory(current.state, "replace", current.depth);
        }
        await refreshStorage(r, p);
      } catch (err) {
        usageAnalytics.recordError("storage-init-failed");
        notify(err instanceof Error ? err.message : "Failed to initialize local storage");
      } finally {
        setInitialRouteResolved(true);
      }
    })();

    const updateSW = registerSW({
      onRegisteredSW(_swUrl, registration) {
        swRegRef.current = registration ?? null;
        setUpdateState((prev) => ({
          ...prev,
          swActive: Boolean(registration?.active || navigator.serviceWorker?.controller),
          swWaiting: prev.swWaiting || Boolean(registration?.waiting),
          updateAvailable: prev.updateAvailable || Boolean(registration?.waiting),
        }));
        void checkForUpdates(false);
      },
      onNeedRefresh() {
        updateSWRef.current = updateSW;
        setUpdateState((prev) => ({
          ...prev,
          swWaiting: true,
          updateAvailable: true,
        }));
        void fetchRemoteBuildInfo()
          .then((remote) => {
            if (remote) {
              setUpdateState((prev) => ({ ...prev, remoteBuild: remote }));
            }
          })
          .catch(() => undefined);
      },
      onOfflineReady() {
        setUpdateState((prev) => ({ ...prev, offlineReady: true, swActive: true }));
      },
    });

    // Fallback initial check if no SW registers (e.g. dev mode or SW disabled)
    const initialTimer = window.setTimeout(() => {
      if (lastUpdateCheckRef.current === 0) {
        void checkForUpdates(false);
      }
    }, 1500);

    const onVisibility = () => {
      if (document.visibilityState === "visible" && Date.now() - lastUpdateCheckRef.current > 60_000) {
        void checkForUpdates(false);
      }
    };
    const onOnline = () => {
      setUpdateState((prev) => ({ ...prev, online: true, checkError: null }));
      void checkForUpdates(false);
    };
    const onOffline = () => {
      setUpdateState((prev) => ({ ...prev, online: false }));
    };

    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("online", onOnline);
    window.addEventListener("offline", onOffline);
    const intervalId = window.setInterval(() => {
      if (document.visibilityState === "visible" && navigator.onLine) {
        void checkForUpdates(false);
      }
    }, 15 * 60_000);

    return () => {
      window.clearTimeout(initialTimer);
      window.clearInterval(intervalId);
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("online", onOnline);
      window.removeEventListener("offline", onOffline);
    };
  }, [notify, refreshStorage, navigateRoute, checkForUpdates]);

  const resolvePanelForRun = useCallback(
    (run: RunRecord): MergedPanelPayload => {
      if (run.panel.isCustom) {
        const found = customPanels.find((c) => c.id === run.panel.id);
        if (!found) {
          throw new Error(`Custom panel '${run.panel.label}' is no longer in local storage.`);
        }
        return buildCustomPanelPayload(found);
      }
      if (run.panel.pools && run.panel.pools.length > 0) {
        return buildEmbeddedPanel(run.panel.pools, run.panel.id, run.panel.label);
      }
      return resolvePresetPanel(run.panel.id);
    },
    [customPanels]
  );

  // FIFO Queue Drainer: executes exactly one worker pool at a time so peak WASM RAM stays flat.
  useEffect(() => {
    if (runningRef.current || queue.length === 0) return;

    const job = queue[0]!;
    runningRef.current = true;
    setQueue((prev) => prev.slice(1));

    const ac = new AbortController();
    abortRef.current = ac;
    const runStartedAt = Date.now();

    void (async () => {
      let recallTarget: RunRecord | undefined;
      let runRecorded = false;
      try {
        if (job.kind === "new-run") {
          const record = await executeNewRun({
            runName: job.runName,
            pairs: job.pairs,
            panel: job.panel,
            prior: job.prior,
            sampleMeta: job.sampleMeta,
            sampleSheetSources: job.sampleSheetSources,
            options: job.options,
            signal: ac.signal,
            onProgress: (p) => setActiveRun(p),
            onPause: setPausedRun,
          });
          runRecorded = true;
          usageAnalytics.recordCompletedRun(record, "new-run");
          const nextRuns = [record, ...runsRef.current];
          setRuns(nextRuns);
          await refreshStorage(nextRuns).catch(() => undefined);
          const failed = record.failedSamples?.length ?? 0;
          notify(
            failed > 0
              ? `${record.name} complete (${record.sampleNames.length} samples; ${failed} failed to download: ${record.failedSamples![0]!.error})`
              : `${record.name} complete (${record.sampleNames.length} samples)`
          );
          if (routeRef.current.kind === "running" && queueLenRef.current === 0) {
            commitNav(
              { route: { kind: "run", runId: record.id }, runView: { ...DEFAULT_RUN_VIEW, tab: "processing" } },
              "replace"
            );
          }
        } else {
          const targetRun = runsRef.current.find((r) => r.id === job.runId);
          recallTarget = targetRun;
          if (!targetRun) {
            notify(`Skipped queued re-call — run '${job.runName}' was deleted`);
            return;
          }
          const panel = resolvePanelForRun(targetRun);
          const prior = job.priorId ? priorsRef.current.find((p) => p.id === job.priorId) ?? null : null;
          const updated = await executeRecallRun({
            run: targetRun,
            panel,
            prior,
            options: job.options,
            signal: ac.signal,
            onProgress: (p) => setActiveRun(p),
          });
          runRecorded = true;
          usageAnalytics.recordCompletedRun(
            updated,
            "recall",
            Math.max(0, (Date.now() - runStartedAt) / 1000),
          );
          setRuns((prev) => prev.map((r) => (r.id === updated.id ? updated : r)));
          await refreshStorage().catch(() => undefined);
          notify(`Re-called ${updated.name} (${prior ? prior.name : "neutral prior"})`);
          if (routeRef.current.kind === "running" && queueLenRef.current === 0) {
            commitNav(
              { route: { kind: "run", runId: updated.id }, runView: { ...DEFAULT_RUN_VIEW, tab: "processing" } },
              "replace"
            );
          }
        }
      } catch (err) {
        const cancelled = isAbortError(err);
        if (!runRecorded) {
          const elapsedSec = Math.max(0, (Date.now() - runStartedAt) / 1000);
          if (job.kind === "new-run") {
            const providers = job.pairs.map((p) => (isRemoteFastq(p.r1) ? p.r1.kind : "local"));
            const metaValues = Object.values(job.sampleMeta);
            usageAnalytics.recordRunEvent({
              runKind: "new-run",
              outcome: cancelled ? "cancelled" : "failed",
              source: classifyInputSources(providers),
              panel: classifyPanel(job.panel.selection),
              samples: job.pairs.length,
              loci: job.panel.targetCount,
              elapsedSec,
              usedPrior: Boolean(job.prior),
              usedSampleSheet: (job.sampleSheetSources?.length ?? 0) > 0 || metaValues.length > 0,
              usedPlateMap: metaValues.some((m) => Boolean(m.well)),
              contamination: job.options.contamination,
              annotate: job.options.annotate,
              keepEvidence: job.options.keepEvidence,
            });
          } else {
            const providers = (recallTarget?.inputSources ?? []).map((s) => s.provider);
            usageAnalytics.recordRunEvent({
              runKind: "recall",
              outcome: cancelled ? "cancelled" : "failed",
              source: classifyInputSources(providers),
              panel: classifyPanel(recallTarget?.panel),
              samples: job.sampleCount,
              loci: recallTarget?.panel.targetCount ?? 0,
              elapsedSec,
              usedPrior: Boolean(job.priorId),
              contamination: job.options.contamination,
              annotate: job.options.annotate,
              keepEvidence: job.options.keepEvidence,
            });
          }
        }
        if (cancelled) {
          notify(`Cancelled ${job.runName}`);
        } else {
          usageAnalytics.recordError(job.kind === "recall" ? "recall-failed" : "run-failed");
          notify(err instanceof Error ? `${job.runName}: ${err.message}` : `${job.runName} failed`);
        }
      } finally {
        abortRef.current = null;
        setPausedRun(null);
        runningRef.current = false;
        setActiveRun(null);
        setDrainTick((t) => t + 1);
      }
    })();
  }, [queue, drainTick, priors, resolvePanelForRun, refreshStorage, notify, commitNav]);

  // If user is on the "running" screen and everything finishes/cancels with nothing left, return cleanly
  useEffect(() => {
    if (route.kind === "running" && !activeRun && queue.length === 0 && !runningRef.current) {
      navigateRoute(runs[0] ? { kind: "run", runId: runs[0].id } : { kind: "new-run" }, "replace");
    }
  }, [route.kind, activeRun, queue.length, runs, navigateRoute]);

  const queuedSummaries: QueuedRunSummary[] = useMemo(
    () =>
      queue.map((j) =>
        j.kind === "new-run"
          ? {
              queueId: j.queueId,
              kind: "new-run",
              runName: j.runName,
              sampleCount: j.pairs.length,
              panelLabel: j.panel.selection.label,
              priorLabel: j.prior ? j.prior.name : "No prior",
            }
          : {
              queueId: j.queueId,
              kind: "recall",
              runName: j.runName,
              sampleCount: j.sampleCount,
              panelLabel: j.panelLabel,
              priorLabel: j.priorLabel,
            }
      ),
    [queue]
  );

  const handleUploadPrior = useCallback(
    async (file: File): Promise<PriorDbRecord> => {
      try {
        const text = await file.text();
        const parsed = await inspectPriorDb(text);
        if (parsed.rowCount === 0) {
          throw new Error("No allele rows found in db.tsv file.");
        }
        const existing = priors.find((p) => p.contentHash === parsed.contentHash);
        if (existing) {
          notify(`Prior '${existing.name}' is already saved locally`);
          return existing;
        }
        const { compressedBytes } = await writePriorSnapshot(parsed.contentHash, text);
        const record: PriorDbRecord = {
          id: `prior_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
          name: file.name.replace(/\.(tsv|txt)$/i, ""),
          fileName: file.name,
          contentHash: parsed.contentHash,
          rowCount: parsed.rowCount,
          byteSize: file.size,
          compressedBytes,
          runs: parsed.runs,
          headerLines: parsed.headerLines,
          createdAt: Date.now(),
        };
        await savePriorRecord(record);
        const nextPriors = [record, ...priorsRef.current];
        priorsRef.current = nextPriors;
        setPriors(nextPriors);
        await refreshStorage(undefined, nextPriors);
        usageAnalytics.recordAction("prior-uploaded");
        notify(`Imported ${record.name} (${record.rowCount.toLocaleString()} alleles)`);
        return record;
      } catch (err) {
        usageAnalytics.recordError("prior-upload-failed");
        throw err;
      }
    },
    [priors, notify, refreshStorage]
  );

  const handleBuildPriorFromRuns = useCallback(
    async (runIds: string[], customName?: string): Promise<PriorDbRecord> => {
      try {
        const selected = runIds
          .map((id) => runsRef.current.find((r) => r.id === id))
          .filter((r): r is RunRecord => Boolean(r));
        if (selected.length === 0) {
          throw new Error("Select at least one completed run to build a prior.");
        }
        const dbTsv = await compilePriorFromRuns(selected);
        const parsed = await inspectPriorDb(dbTsv);
        if (parsed.rowCount === 0) {
          throw new Error(
            "Selected run(s) had no qualifying loci/alleles (requires ≥100 pairs per locus)."
          );
        }
        const existing = priorsRef.current.find((p) => p.contentHash === parsed.contentHash);
        if (existing) {
          notify(`Using existing prior '${existing.name}' (${existing.rowCount.toLocaleString()} alleles)`);
          return existing;
        }
        const { compressedBytes } = await writePriorSnapshot(parsed.contentHash, dbTsv);
        const defaultName =
          selected.length === 1
            ? `Prior: ${selected[0]!.name}`
            : selected.length === 2
              ? `Prior: ${selected[0]!.name} + ${selected[1]!.name}`
              : `Prior: ${selected[0]!.name} + ${selected.length - 1} runs`;
        const name = customName?.trim() || defaultName;
        const byteSize = new TextEncoder().encode(dbTsv).byteLength;
        const record: PriorDbRecord = {
          id: `prior_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
          name,
          fileName: `${name.replace(/[^a-zA-Z0-9._-]+/g, "_")}.db.tsv`,
          contentHash: parsed.contentHash,
          rowCount: parsed.rowCount,
          byteSize,
          compressedBytes,
          runs: parsed.runs.length > 0 ? parsed.runs : selected.map((r) => r.name),
          headerLines: parsed.headerLines,
          createdAt: Date.now(),
        };
        await savePriorRecord(record);
        const nextPriors = [record, ...priorsRef.current];
        priorsRef.current = nextPriors;
        setPriors(nextPriors);
        await refreshStorage(undefined, nextPriors);
        usageAnalytics.recordAction("prior-built-from-runs");
        notify(`Built '${record.name}' (${record.rowCount.toLocaleString()} alleles from ${selected.length} run${selected.length === 1 ? "" : "s"})`);
        return record;
      } catch (err) {
        usageAnalytics.recordError("prior-build-failed");
        throw err;
      }
    },
    [notify, refreshStorage]
  );

  const handleDeletePrior = useCallback(
    async (prior: PriorDbRecord) => {
      await deletePriorRecord(prior.id);
      await deletePriorSnapshot(prior.contentHash);
      const nextPriors = priorsRef.current.filter((p) => p.id !== prior.id);
      setPriors(nextPriors);
      await refreshStorage(undefined, nextPriors);
      notify(`Removed prior '${prior.name}'`);
    },
    [notify, refreshStorage]
  );

  const handleSaveCustomPanel = useCallback(
    async (name: string, ampliconInfo: string, referenceFasta: string): Promise<CustomPanelRecord> => {
      try {
        const norm = normalizeCustomAmpliconInfo(ampliconInfo, name);
        const record: CustomPanelRecord = {
          id: `custom:${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
          name,
          targetCount: norm.targetCount,
          ampliconInfo: norm.tsv,
          referenceFasta,
          createdAt: Date.now(),
        };
        await saveCustomPanelRecord(record);
        setCustomPanels((prev) => [record, ...prev]);
        usageAnalytics.recordAction("custom-panel-saved");
        notify(`Saved custom panel '${name}' (${norm.targetCount} loci)`);
        return record;
      } catch (err) {
        usageAnalytics.recordError("custom-panel-failed");
        throw err;
      }
    },
    [notify]
  );

  const handleDeleteCustomPanel = useCallback(
    async (id: string) => {
      await deleteCustomPanelRecord(id);
      setCustomPanels((prev) => prev.filter((p) => p.id !== id));
      notify("Removed custom panel");
    },
    [notify]
  );

  const handleEnqueueRuns = useCallback(
    (submissions: RunSubmission[]) => {
      if (submissions.length === 0) return;
      const willQueue = Boolean(activeRun || runningRef.current);
      const jobs: QueuedJob[] = submissions.map((s, idx) => ({
        queueId: `q_${Date.now()}_${idx}_${Math.random().toString(36).slice(2, 6)}`,
        kind: "new-run",
        runName: s.runName,
        pairs: s.pairs,
        panel: s.panel,
        prior: s.prior,
        sampleMeta: s.sampleMeta,
        sampleSheetSources: s.sampleSheetSources,
        options: s.options,
      }));
      setQueue((prev) => [...prev, ...jobs]);
      if (willQueue) {
        notify(
          submissions.length === 1
            ? `Queued ${submissions[0]!.runName} (${submissions[0]!.pairs.length} samples)`
            : `Queued ${submissions.length} runs by sequencing flowcell`
        );
      } else {
        if (submissions.length > 1) {
          notify(`Starting ${submissions[0]!.runName} (+${submissions.length - 1} queued)`);
        }
        navigateRoute({ kind: "running" }, "push");
      }
    },
    [activeRun, notify, navigateRoute]
  );

  const handleEnqueueRecall = useCallback(
    (run: RunRecord, priorId: string | null, options: RunOptions) => {
      const willQueue = Boolean(activeRun || runningRef.current);
      const priorName = priorId ? priorsRef.current.find((p) => p.id === priorId)?.name ?? "Prior" : "No prior";
      const job: QueuedJob = {
        queueId: `q_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        kind: "recall",
        runId: run.id,
        runName: run.name,
        sampleCount: run.sampleNames.length,
        panelLabel: run.panel.label,
        priorId,
        priorLabel: priorName,
        options,
      };
      setQueue((prev) => [...prev, job]);
      if (willQueue) {
        notify(`Queued re-call for ${run.name}`);
      } else {
        navigateRoute({ kind: "running" }, "push");
      }
    },
    [activeRun, priors, notify, navigateRoute]
  );

  const handleRemoveQueued = useCallback(
    (queueId: string) => {
      setQueue((prev) => prev.filter((j) => j.queueId !== queueId));
      notify("Removed from queue");
    },
    [notify]
  );

  const handleClearQueue = useCallback(() => {
    setQueue([]);
    notify("Cleared queued runs");
  }, [notify]);

  const handleAttachPlateMap = useCallback(
    async (run: RunRecord, file: File) => {
      try {
        const attached = attachSampleSheetToRun(run, await file.text(), file.name);
        if (attached.matchedRows === 0) {
          notify("No sample IDs in that file matched this run");
          return;
        }
        const mergedMeta = attached.sampleMeta;
        const panel = resolvePanelForRun(run);
        const callsOut = run.outputs.find((o) => o.fileName === "calls.tsv");
        const callsTsv = callsOut ? await readRunOutputText(run.id, callsOut.opfsKey) : "";
        const qc = computeRunQc({
          demuxSummaries: run.demuxSummaries,
          callSummaries: run.callSummaries,
          contamSummary: run.contamSummary,
          contamEnabled: run.options.contamination,
          callsTsv,
          locusToPool: panel.locusToPool,
          sampleMeta: mergedMeta,
          negativePatterns: run.options.negativePatterns,
        });
        const updated: RunRecord = {
          ...run,
          sampleMeta: mergedMeta,
          sampleSheetSources: attached.sampleSheetSources,
          qc,
          updatedAt: Date.now(),
        };
        await saveRun(updated);
        setRuns((prev) => prev.map((r) => (r.id === updated.id ? updated : r)));
        usageAnalytics.recordAction("plate-map-attached");
        const negsChanged =
          run.options.contamination &&
          qc.negTotal !== (run.contamSummary?.negatives ?? 0);
        const notes: string[] = [];
        if (attached.hasDensities && run.hasEvidenceCache) notes.push("density priors");
        if (negsChanged && run.hasEvidenceCache) notes.push("negative-control cross-talk");
        notify(
          `Attached ${attached.matchedRows} rows` +
            (attached.attributeKeys.length > 0 ? ` (added ${attached.attributeKeys.join(", ")})` : "") +
            (attached.conflicts > 0
              ? ` (${attached.conflicts} conflicting value${attached.conflicts === 1 ? "" : "s"} kept from existing metadata)`
              : "") +
            (notes.length > 0 ? ` — click Re-call to apply ${notes.join(" & ")}` : "")
        );
      } catch (err) {
        usageAnalytics.recordError("plate-map-failed");
        notify(err instanceof Error ? err.message : "Failed to parse plate map");
      }
    },
    [resolvePanelForRun, notify]
  );

  const handleUpdateSampleRole = useCallback(
    async (run: RunRecord, sample: string, role: SampleRole) => {
      const existing = run.sampleMeta[sample] ?? { sample };
      const mergedMeta: Record<string, SampleMeta> = {
        ...run.sampleMeta,
        [sample]: { ...existing, sample, role },
      };
      const updatedQc = reapplyQcThresholds(
        run.qc,
        qcThresholds,
        mergedMeta,
        run.options.negativePatterns
      );
      const updated: RunRecord = {
        ...run,
        sampleMeta: mergedMeta,
        qc: updatedQc,
        updatedAt: Date.now(),
      };
      await saveRun(updated);
      setRuns((prev) => prev.map((r) => (r.id === updated.id ? updated : r)));
      usageAnalytics.recordAction("sample-role-edited");
      const roleLabel = role === "neg" ? "Negative Control" : role === "pos" ? "Positive Control" : "Clinical Sample";
      notify(`Set ${sample} as ${roleLabel}`);
    },
    [qcThresholds, notify]
  );

  const handleReannotateRun = useCallback(
    async (run: RunRecord) => {
      if (reannotatingRunId) return;
      setReannotatingRunId(run.id);
      const startedAt = Date.now();
      try {
        const panel = resolvePanelForRun(run);
        const updated = await executeReannotateRun(run, panel);
        usageAnalytics.recordCompletedRun(
          updated,
          "reannotate",
          Math.max(0, (Date.now() - startedAt) / 1000),
        );
        setRuns((prev) => prev.map((r) => (r.id === updated.id ? updated : r)));
        void refreshStorage();
        notify(`Annotated "${updated.name}" with rich variants & drug-resistance calls`);
      } catch (err) {
        usageAnalytics.recordRunEvent({
          runKind: "reannotate",
          outcome: "failed",
          source: classifyInputSources((run.inputSources ?? []).map((s) => s.provider)),
          panel: classifyPanel(run.panel),
          samples: run.sampleNames.length,
          loci: run.panel.targetCount,
          elapsedSec: Math.max(0, (Date.now() - startedAt) / 1000),
          usedPrior: Boolean(run.prior),
          contamination: run.options.contamination,
          annotate: run.options.annotate,
          keepEvidence: run.options.keepEvidence,
        });
        usageAnalytics.recordError("reannotate-failed");
        notify(`Re-annotation failed: ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        setReannotatingRunId(null);
      }
    },
    [reannotatingRunId, resolvePanelForRun, refreshStorage, notify]
  );

  const handleRunProjection = useCallback(
    async (run: RunRecord, opts: ProjectRunOptions) => {
      const panel = resolvePanelForRun(run);
      return projectRunExport(run, panel, opts);
    },
    [resolvePanelForRun]
  );

  const handleRenameRun = useCallback(
    async (runId: string, rawName: string) => {
      const name = rawName.trim();
      if (!name) return;
      const target = runsRef.current.find((r) => r.id === runId);
      if (!target || target.name === name) return;
      const updated: RunRecord = { ...target, name };
      await saveRun(updated);
      setRuns((prev) => prev.map((r) => (r.id === runId ? updated : r)));
      setQueue((prev) =>
        prev.map((j) => (j.kind === "recall" && j.runId === runId ? { ...j, runName: name } : j))
      );
      usageAnalytics.recordAction("run-renamed");
      notify(`Renamed run to ${name}`);
    },
    [notify]
  );

  const handleRecordExport = useCallback(async (runId: string, receipt: ExportReceipt) => {
    const target = runsRef.current.find((r) => r.id === runId);
    if (!target) return;
    const updated: RunRecord = { ...target, exports: [...(target.exports ?? []), receipt] };
    await saveRun(updated);
    setRuns((prev) => prev.map((r) => (r.id === runId ? updated : r)));
  }, []);

  const handleDeleteRun = useCallback(
    async (runId: string) => {
      await deleteRunRecord(runId);
      await deleteRunFiles(runId);
      await invalidateQueryCache(runId);
      setQueue((prev) => prev.filter((j) => j.kind !== "recall" || j.runId !== runId));
      const nextRuns = runsRef.current.filter((r) => r.id !== runId);
      setResistanceStore((prev) => pruneRunOverrides(prev, nextRuns.map((r) => r.id)));
      setRuns(nextRuns);
      if (route.kind === "run" && route.runId === runId) {
        navigateRoute(nextRuns[0] ? { kind: "run", runId: nextRuns[0].id } : { kind: "new-run" }, "replace");
      }
      await refreshStorage(nextRuns);
      usageAnalytics.recordAction("run-deleted");
      notify("Run deleted from local storage");
    },
    [route, notify, refreshStorage, navigateRoute]
  );

  const handlePruneRunEvidence = useCallback(
    async (runId: string) => {
      const target = runsRef.current.find((r) => r.id === runId);
      if (!target || !target.hasEvidenceCache) return;
      await deleteRunEvidence(runId);
      const freed = target.evidenceBytes;
      const updated: RunRecord = { ...target, hasEvidenceCache: false, evidenceBytes: 0 };
      await saveRun(updated);
      const nextRuns = runsRef.current.map((r) => (r.id === runId ? updated : r));
      setRuns(nextRuns);
      await refreshStorage(nextRuns);
      usageAnalytics.recordAction("evidence-pruned");
      notify(`Pruned Pass-1 cache for ${target.name} (${(freed / (1024 * 1024)).toFixed(1)} MB freed)`);
    },
    [notify, refreshStorage]
  );

  const handlePruneAllEvidence = useCallback(async () => {
    let freed = 0;
    const updatedRuns: RunRecord[] = [];
    for (const r of runs) {
      if (r.hasEvidenceCache) {
        await deleteRunEvidence(r.id);
        freed += r.evidenceBytes;
        const next: RunRecord = { ...r, hasEvidenceCache: false, evidenceBytes: 0 };
        await saveRun(next);
        updatedRuns.push(next);
      } else {
        updatedRuns.push(r);
      }
    }
    setRuns(updatedRuns);
    await refreshStorage(updatedRuns);
    usageAnalytics.recordAction("evidence-pruned");
    notify(`Cleared ${(freed / (1024 * 1024)).toFixed(1)} MB of Pass-1 caches (call tables kept)`);
  }, [runs, notify, refreshStorage]);

  const handleSweepOrphans = useCallback(async () => {
    const freed = await sweepOrphanedTwainStorage(
      runsRef.current.map((r) => r.id),
      priorsRef.current.map((p) => p.contentHash)
    );
    await refreshStorage();
    notify(`Cleaned ${(freed / (1024 * 1024)).toFixed(1)} MB of orphaned scratch files`);
  }, [notify, refreshStorage, navigateRoute]);

  const handleRequestPersist = useCallback(async () => {
    const granted = await requestPersistentStorage();
    await refreshStorage();
    notify(
      granted
        ? "Persistent browser storage granted"
        : "Browser kept standard storage (install the PWA for persistence)"
    );
  }, [notify, refreshStorage, navigateRoute]);

  const handleClearAllData = useCallback(async () => {
    await clearAllTwainOpfs();
    await clearAllTwainDb();
    usageAnalytics.clearOfflineQueue();
    await invalidateQueryCache(null);
    setRuns([]);
    setPriors([]);
    setCustomPanels([]);
    setQueue([]);
    navigateRoute({ kind: "new-run" }, "replace");
    await refreshStorage([], []);
    notify("Cleared all local twain runs, priors, and caches");
  }, [notify, refreshStorage, navigateRoute]);

  const handleSelectQcProfile = useCallback(
    (profileId: string) => {
      setQcProfileStore((prev) => ({
        ...prev,
        activeProfileId: profileId,
        workingThresholds: null,
      }));
      const found = qcProfiles.find((p) => p.id === profileId);
      if (found) notify(`Switched QC profile to ${found.name}`);
      usageAnalytics.recordAction("qc-profile-switched");
    },
    [qcProfiles, notify]
  );

  const handleChangeQcThresholds = useCallback((patch: Partial<QcThresholds>) => {
    usageAnalytics.recordAction("qc-thresholds-edited");
    setQcProfileStore((prev) => {
      const active = getActiveProfile(prev);
      const current = getEffectiveThresholds(prev);
      const next = normalizeQcThresholds({ ...current, ...patch });
      if (active.builtIn) {
        return { ...prev, workingThresholds: next };
      }
      return {
        ...prev,
        workingThresholds: null,
        customProfiles: prev.customProfiles.map((p) =>
          p.id === active.id ? { ...p, thresholds: next } : p
        ),
      };
    });
  }, []);

  const handleSaveNewQcProfile = useCallback(
    (name: string) => {
      const trimmed = name.trim();
      if (!trimmed) return;
      const newProfile: QcProfile = {
        id: `qc_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        name: trimmed,
        builtIn: false,
        thresholds: { ...qcThresholds },
      };
      setQcProfileStore((prev) => ({
        activeProfileId: newProfile.id,
        customProfiles: [...prev.customProfiles, newProfile],
        workingThresholds: null,
      }));
      usageAnalytics.recordAction("qc-profile-saved");
      notify(`Saved QC profile '${trimmed}'`);
    },
    [qcThresholds, notify]
  );

  const handleDeleteQcProfile = useCallback(
    (profileId: string) => {
      const target = qcProfileStore.customProfiles.find((p) => p.id === profileId);
      setQcProfileStore((prev) => ({
        activeProfileId:
          prev.activeProfileId === profileId
            ? BUILTIN_QC_PROFILES[0]!.id
            : prev.activeProfileId,
        customProfiles: prev.customProfiles.filter((p) => p.id !== profileId),
        workingThresholds: null,
      }));
      if (target) notify(`Deleted QC profile '${target.name}'`);
    },
    [qcProfileStore.customProfiles, notify]
  );

  const handleResetQcProfile = useCallback(() => {
    setQcProfileStore((prev) => ({ ...prev, workingThresholds: null }));
    notify(`Reset '${activeQcProfile.name}' to defaults`);
  }, [activeQcProfile.name, notify]);

  // Resistance calling profiles: pure store transitions + one notify per action (QC phrasing).
  const resistanceActions = useMemo<ResistanceProfileActions>(() => {
    const nameOf = (id: string) => getAllResistanceProfiles(resistanceStoreRef.current).find((p) => p.id === id)?.name ?? id;
    return {
      select: (ref, profileId) => {
        setResistanceStore((prev) => selectResistanceProfile(prev, ref, profileId));
        notify(ref.scope === "run" ? `Pinned resistance profile ${nameOf(profileId)} to this run` : `Switched resistance profile to ${nameOf(profileId)}`);
      },
      change: (ref, patch) => setResistanceStore((prev) => updateResistanceSettings(prev, ref, patch)),
      save: (ref) => {
        const cur = resolveRunResistance(resistanceStoreRef.current, ref.scope === "run" ? ref.runId : null);
        setResistanceStore((prev) => saveResistanceProfile(prev, ref));
        notify(`Saved resistance profile '${cur.profile.name}'`);
      },
      saveAsNew: (ref, name, settings) => {
        setResistanceStore((prev) => saveResistanceProfileAsNew(prev, ref, name, settings ? { settings } : undefined));
        notify(`Saved resistance profile '${name.trim()}'`);
      },
      rename: (profileId, name) => {
        setResistanceStore((prev) => renameResistanceProfile(prev, profileId, name));
        notify(`Renamed resistance profile to '${name.trim()}'`);
      },
      duplicate: (ref, profileId) => {
        setResistanceStore((prev) => duplicateResistanceProfile(prev, ref, profileId));
        notify(`Duplicated resistance profile '${nameOf(profileId)}'`);
      },
      setDefault: (profileId, runId) => {
        setResistanceStore((prev) => setDefaultResistanceProfile(prev, profileId, runId));
        notify(`Set '${nameOf(profileId)}' as the default resistance profile`);
      },
      remove: (profileId) => {
        const name = nameOf(profileId);
        setResistanceStore((prev) => deleteResistanceProfile(prev, profileId));
        notify(`Deleted resistance profile '${name}'`);
      },
      reset: (ref) => {
        const cur = resolveRunResistance(resistanceStoreRef.current, ref.scope === "run" ? ref.runId : null);
        setResistanceStore((prev) => resetResistanceProfile(prev, ref));
        notify(`Reset '${cur.profile.name}' to its saved settings`);
      },
      clearRunOverride: (runId) => {
        setResistanceStore((prev) => clearRunOverride(prev, runId));
        notify("This run now follows the default resistance profile");
      },
    };
  }, [notify]);

  const handleSelectExportProfile = useCallback((profileId: string) => {
    setExportProfileStore((prev) => ({ ...prev, activeProfileId: profileId }));
  }, []);

  const handleSaveNewExportProfile = useCallback(
    (name: string, settings: ExportProfileSettings, description?: string): ExportProfile => {
      const created = createCustomExportProfile(name, settings, description);
      setExportProfileStore((prev) => ({
        activeProfileId: created.id,
        customProfiles: [created, ...prev.customProfiles],
      }));
      usageAnalytics.recordAction("export-profile-saved");
      return created;
    },
    []
  );

  const handleUpdateExportProfile = useCallback(
    (id: string, patch: { name?: string; description?: string; settings?: ExportProfileSettings }) => {
      setExportProfileStore((prev) => ({
        ...prev,
        customProfiles: prev.customProfiles.map((p) => {
          if (p.id !== id) return p;
          return {
            ...p,
            name: patch.name !== undefined ? patch.name.trim() || p.name : p.name,
            description: patch.description !== undefined ? patch.description.trim() || undefined : p.description,
            settings: patch.settings !== undefined ? normalizeExportSettings(patch.settings) : p.settings,
          };
        }),
      }));
    },
    []
  );

  const handleDeleteExportProfile = useCallback((id: string) => {
    setExportProfileStore((prev) => ({
      activeProfileId:
        prev.activeProfileId === id ? BUILTIN_EXPORT_PROFILES[0]!.id : prev.activeProfileId,
      customProfiles: prev.customProfiles.filter((p) => p.id !== id),
    }));
  }, []);

  const selectedRun = route.kind === "run" ? runs.find((r) => r.id === route.runId) ?? null : null;
  const selectedRunId = selectedRun?.id ?? null;
  const selectedRunResistance = useMemo(
    () => (selectedRunId ? resolveRunResistance(resistanceStore, selectedRunId) : null),
    [resistanceStore, selectedRunId]
  );
  const pageWidth =
    route.kind === "run" || route.kind === "running"
      ? "wide"
      : route.kind === "new-run"
        ? "narrow"
        : "default";
  const isFillWorkspace =
    route.kind === "run" &&
    Boolean(selectedRun) &&
    (runView.tab === "samples" || runView.tab === "loci");

  return (
    <div className={`app-shell ${sidebarCollapsed ? "sidebar-collapsed" : ""}`}>
      <header className="mobile-bar">
        <button className="btn ghost sm" onClick={() => setSidebarOpen((o) => !o)}>
          <Menu size={16} /> twain
        </button>
        <button
          className="btn primary sm"
          onClick={() => {
            setSidebarOpen(false);
            navigateRoute({ kind: "new-run" }, "push");
          }}
        >
          + New Run
        </button>
      </header>

      <Sidebar
        open={sidebarOpen}
        collapsed={sidebarCollapsed}
        route={route}
        runs={evaluatedRuns}
        activeRun={activeRun}
        queuedRuns={queuedSummaries}
        storageUsageBytes={storageInfo.twainTotalBytes}
        theme={theme}
        updateAvailable={updateState.updateAvailable}
        onNavigate={(r) => {
          setSidebarOpen(false);
          navigateRoute(r, "push");
        }}
        onRemoveQueued={handleRemoveQueued}
        onToggleTheme={() => setTheme((t) => (t === "dark" ? "light" : "dark"))}
        onToggleCollapse={() => setSidebarCollapsed((c) => !c)}
        onOpenPrivacy={() => setPrivacyModalOpen(true)}
      />

      <main
        className="main-scroll"
        data-fill={isFillWorkspace ? "true" : undefined}
        onClick={() => sidebarOpen && setSidebarOpen(false)}
      >
        <div
          className="main-inner"
          data-width={pageWidth}
          data-fill={isFillWorkspace ? "true" : undefined}
        >
          {updateState.updateAvailable && (
            <div className="alert-banner info" style={{ justifyContent: "space-between", alignItems: "center", flexWrap: "wrap" }}>
              <span>
                <strong>Update available</strong>
                {updateState.remoteBuild && isRemoteBuildNewer(BUILD_INFO, updateState.remoteBuild) ? (
                  <>
                    {" "}
                    (<code>{BUILD_INFO.shortCommit}</code> → <code>{updateState.remoteBuild.shortCommit}</code>)
                    {compareUrl(BUILD_INFO, updateState.remoteBuild) && (
                      <>
                        {" · "}
                        <a
                          href={compareUrl(BUILD_INFO, updateState.remoteBuild)!}
                          target="_blank"
                          rel="noreferrer"
                          style={{ color: "inherit", textDecoration: "underline" }}
                        >
                          changes
                        </a>
                      </>
                    )}
                  </>
                ) : (
                  <> — a newer version of twain is ready.</>
                )}
                {(activeRun || queue.length > 0) && (
                  <> Reload once the active run finishes.</>
                )}
              </span>
              {!activeRun && queue.length === 0 && (
                <button className="btn primary sm" onClick={() => void applyUpdate()}>
                  Update &amp; Reload
                </button>
              )}
            </div>
          )}

          <ViewErrorBoundary
            resetKey={route.kind === "run" ? `run:${route.runId}` : route.kind}
            onResetToNewRun={() => navigateRoute({ kind: "new-run" }, "replace")}
          >
            {route.kind === "new-run" && (
            <NewRunView
              runs={runs}
              priors={priors}
              customPanels={customPanels}
              activeRunName={activeRun?.runName ?? null}
              queuedCount={queue.length}
              onUploadPrior={handleUploadPrior}
              onBuildPriorFromRuns={handleBuildPriorFromRuns}
              onSaveCustomPanel={handleSaveCustomPanel}
              onStartRuns={handleEnqueueRuns}
            />
          )}

          {route.kind === "running" && activeRun && pausedRun && (
            <div className="alert-banner warn" role="status" style={{ justifyContent: "space-between", gap: 12 }}>
              <span>
                <strong>Paused — {pausedRun.providerKind} needs you to re-authorise.</strong> {pausedRun.message} Samples
                already in progress will finish; completed samples are kept.
              </span>
              <button type="button" className="btn sm" onClick={() => pausedRun.resume()}>
                Resume
              </button>
            </div>
          )}

          {route.kind === "running" && activeRun && (
            <RunProgressView
              progress={activeRun}
              queuedRuns={queuedSummaries}
              thresholds={qcThresholds}
              onCancel={() => abortRef.current?.abort()}
              onRemoveQueued={handleRemoveQueued}
              onClearQueue={handleClearQueue}
            />
          )}

          {route.kind === "run" && selectedRun && (
            <RunDetailView
              key={selectedRun.id}
              run={selectedRun}
              allRuns={runs}
              priors={priors}
              busy={Boolean(activeRun)}
              viewState={runView}
              canGoBack={historyDepth > 0}
              onGoBack={() => window.history.back()}
              onChangeView={updateRunView}
              qcProfiles={qcProfiles}
              activeQcProfile={activeQcProfile}
              qcThresholds={qcThresholds}
              onSelectQcProfile={handleSelectQcProfile}
              onChangeQcThresholds={handleChangeQcThresholds}
              onSaveNewQcProfile={handleSaveNewQcProfile}
              onDeleteQcProfile={handleDeleteQcProfile}
              onResetQcProfile={handleResetQcProfile}
              onBuildPriorFromRuns={handleBuildPriorFromRuns}
              onRecall={(priorId, opts) => handleEnqueueRecall(selectedRun, priorId, opts)}
              reannotating={reannotatingRunId === selectedRun.id}
              onReannotate={() => void handleReannotateRun(selectedRun)}
              onRunProjection={(opts) => handleRunProjection(selectedRun, opts)}
              resolvePanel={() => resolvePanelForRun(selectedRun)}
              exportProfiles={exportProfiles}
              activeExportProfileId={exportProfileStore.activeProfileId}
              onSelectExportProfile={handleSelectExportProfile}
              onSaveNewExportProfile={handleSaveNewExportProfile}
              onUpdateExportProfile={handleUpdateExportProfile}
              onDeleteExportProfile={handleDeleteExportProfile}
              onRenameRun={(id, name) => void handleRenameRun(id, name)}
              onRecordExport={(id, receipt) => void handleRecordExport(id, receipt)}
              onAttachPlateMap={(file) => void handleAttachPlateMap(selectedRun, file)}
              onUpdateSampleRole={(sample, role) => void handleUpdateSampleRole(selectedRun, sample, role)}
              onDeleteRun={(id) => void handleDeleteRun(id)}
              onNotify={notify}
              resistance={selectedRunResistance ?? resolveRunResistance(resistanceStore, selectedRun.id)}
              resistanceStore={resistanceStore}
              resistanceActions={resistanceActions}
            />
          )}

          {route.kind === "library" && (
            <LibraryView
              priors={priors}
              customPanels={customPanels}
              runs={runs}
              storage={storageInfo}
              updateState={updateState}
              busy={Boolean(activeRun)}
              onCheckForUpdates={() => void checkForUpdates(true)}
              onApplyUpdate={() => void applyUpdate()}
              onUploadPrior={handleUploadPrior}
              onBuildPriorFromRuns={handleBuildPriorFromRuns}
              onDeletePrior={handleDeletePrior}
              onSaveCustomPanel={handleSaveCustomPanel}
              onDeleteCustomPanel={handleDeleteCustomPanel}
              onPruneRunEvidence={handlePruneRunEvidence}
              onDeleteRun={handleDeleteRun}
              onPruneAllEvidence={handlePruneAllEvidence}
              onSweepOrphans={handleSweepOrphans}
              onRequestPersist={handleRequestPersist}
              onClearAllData={handleClearAllData}
              onOpenPrivacy={() => setPrivacyModalOpen(true)}
            />
          )}
          </ViewErrorBoundary>
        </div>
      </main>

      <UsageNoticeBar onOpenDetails={() => setPrivacyModalOpen(true)} />
      <UsagePrivacyModal open={privacyModalOpen} onClose={() => setPrivacyModalOpen(false)} />

      {toastMsg && <div className="toast">{toastMsg}</div>}
    </div>
  );
}

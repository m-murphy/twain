import { Component, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Menu } from "lucide-react";
import { registerSW } from "virtual:pwa-register";
import { DriveImportDialog } from "./components/google/DriveImportDialog";
import { LibraryView } from "./components/LibraryView";
import { isGoogleConfigured } from "./lib/google/config";
import { NewRunView, type RunSubmission } from "./components/NewRunView";
import { RunDetailView } from "./components/RunDetailView";
import { RunPauseBanner } from "./components/RunPauseBanner";
import { RunProgressView } from "./components/RunProgressView";
import { CheckpointView } from "./components/CheckpointView";
import { CancelChoice } from "./components/CancelChoice";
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
import { cancelledWhilePausedMessage } from "./lib/remote/reconnect";
import {
  callCompletedStoppedMessage,
  calledCompletedMessage,
  cancelAction,
  cancelledMessage,
  idleRunningMessage,
  type CancelChoice as CancelChoiceKind,
} from "./lib/runCancel";
import {
  createRunController,
  RunInputsMissingError,
  type QueuedRun,
  type QueueEntry,
  type ResumeBindings,
} from "./lib/runController";
import type { LocalFolderSelection } from "./lib/localFolder";
import { browserLockManager, createRunLeases } from "./lib/runLease";
import { useRecheckWhile } from "./components/useRecheck";
import { installLeaveGuard } from "./lib/runPause";
import { blockedMessage, requirementMessage, type ClassifiedCheckpoint } from "./lib/runRecovery";
import { idbCheckpointStore } from "./storage/idbCheckpointStore";
import { computeRunQc, reapplyQcThresholds, reapplyRunsQc } from "./lib/qc";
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
  resolvePresetPanel,
  validateCustomAmpliconInfo,
  validateCustomReferenceFasta,
  type MergedPanelPayload,
} from "./panels/catalog";
import {
  clearAllTwainDb,
  deleteCustomPanelRecord,
  deletePriorRecord,
  deleteRunRecord,
  listCustomPanels,
  listPriors,
  listRunIds,
  onDbBlocked,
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
  deleteRunTempDownloads,
  inspectTwainStorage,
  listRunDirIds,
  verifyRunEvidence,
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

/** Where the app lands when nothing else applies: the latest run, else New Run. */
function defaultRoute(runs: readonly RunRecord[]): AppRoute {
  return runs[0] ? { kind: "run", runId: runs[0].id } : { kind: "new-run" };
}

/** A failure notice: what didn't happen, and why. */
function errorText(what: string, err: unknown): string {
  return err instanceof Error && err.message ? `${what}: ${err.message}` : what;
}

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

  // Runs with verdicts evaluated against the active global QC profile (keeps Sidebar dots in sync).
  // A corrupt stored record keeps its stored QC instead of crashing the app shell.
  const evaluatedRuns = useMemo(() => reapplyRunsQc(runs, qcThresholds), [runs, qcThresholds]);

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
  /** Jobs waiting their turn (queued checkpoints and this session's requests), in order. */
  const [queue, setQueue] = useState<QueueEntry[]>([]);
  /** A Pause here holds the queue until the user's next run action (see `RunController.queueHeld`). */
  const [queueHeld, setQueueHeld] = useState(false);
  const [drainTick, setDrainTick] = useState(0);
  const [storageInfo, setStorageInfo] = useState<TwainStorageBreakdown>({
    outputsBytes: 0,
    evidenceBytes: 0,
    priorsBytes: 0,
    checkpointBytes: 0,
    orphanedBytes: 0,
    twainTotalBytes: 0,
    originUsageBytes: 0,
    quotaBytes: 0,
    persisted: false,
  });
  const [toastMsg, setToastMsg] = useState<string | null>(null);
  const [driveImportOpen, setDriveImportOpen] = useState(false);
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

  const customPanelsRef = useRef<CustomPanelRecord[]>(customPanels);
  customPanelsRef.current = customPanels;
  /** Owns this tab's run lifecycle: checkpoints, run leases and startup recovery. */
  const controller = useMemo(
    () =>
      createRunController({
        store: idbCheckpointStore,
        leases: createRunLeases({ locks: browserLockManager(), heartbeat: (id) => idbCheckpointStore.touch(id) }),
        runNewRun: executeNewRun,
        files: { deleteRunFiles, deleteRunEvidence, deleteRunTempDownloads, listRunDirIds, verifyRunEvidence },
        savedRunIds: async () => new Set(await listRunIds()),
        resolveRun: async (cp) => {
          let panel: MergedPanelPayload;
          if (cp.panel.isCustom) {
            const found = customPanelsRef.current.find((c) => c.id === cp.panel.id);
            if (!found) {
              throw new RunInputsMissingError("panel-missing", `Custom panel '${cp.panel.label}' is no longer in local storage.`);
            }
            panel = buildCustomPanelPayload(found);
          } else {
            panel = resolvePresetPanel(cp.panel.id);
          }
          if (!cp.prior) return { panel, prior: null };
          const ref = cp.prior;
          const prior =
            priorsRef.current.find((p) => p.id === ref.id) ??
            priorsRef.current.find((p) => p.contentHash === ref.contentHash);
          if (!prior) throw new RunInputsMissingError("prior-missing", `Prior '${ref.name}' is no longer in local storage.`);
          return { panel, prior };
        },
        runRecall: async (cp, hooks) => {
          const run = runsRef.current.find((r) => r.id === cp.targetRunId);
          if (!run) throw new RunInputsMissingError("target-run-missing", `Run '${cp.runName}' was deleted.`);
          let panel: MergedPanelPayload;
          if (run.panel.isCustom) {
            const found = customPanelsRef.current.find((c) => c.id === run.panel.id);
            if (!found) throw new Error(`Custom panel '${run.panel.label}' is no longer in local storage.`);
            panel = buildCustomPanelPayload(found);
          } else {
            panel = resolvePresetPanel(run.panel.id);
          }
          const prior = cp.priorId ? priorsRef.current.find((p) => p.id === cp.priorId) ?? null : null;
          return executeRecallRun({ run, panel, prior, options: cp.options, signal: hooks.signal, onProgress: hooks.onProgress });
        },
      }),
    []
  );
  /** Stored run checkpoints (paused, interrupted, running elsewhere, unreadable). */
  const [checkpoints, setCheckpoints] = useState<ClassifiedCheckpoint[]>([]);
  const checkpointsRef = useRef<ClassifiedCheckpoint[]>(checkpoints);
  checkpointsRef.current = checkpoints;
  /** False until startup recovery has listed the checkpoints. */
  const [checkpointsReady, setCheckpointsReady] = useState(false);

  const abortRef = useRef<AbortController | null>(null);
  /** Set while the active run waits for the user to re-authorise a remote provider. */
  const [pausedRun, setPausedRun] = useState<PausedState | null>(null);
  /** Set while a resume waits for the browser to come online (ENA). */
  const [waitingRun, setWaitingRun] = useState<{ runName: string } | null>(null);
  const runningRef = useRef(false);
  /** `runningRef` as state: this tab is taking or running a job (the Running view's empty state). */
  const [drainBusy, setDrainBusy] = useState(false);
  /** Soft stop (Pause) for the executing new run or resume; null when it can't be paused. */
  const stopRef = useRef<AbortController | null>(null);
  const [pausable, setPausable] = useState(false);
  const [pausing, setPausing] = useState(false);
  /** The checkpointed job executing here (Cancel asks the controller how many samples finished). */
  const currentJobRef = useRef<{ runId: string; runName: string; kind: QueuedRun["kind"] } | null>(null);
  /** Job claimed by `controller.next()` before its checkpoint transitions to `"active"`; filtered from `queue`. */
  const claimedRunIdRef = useRef<string | null>(null);
  /**
   * Startup found startable queued runs: the route it landed on (as JSON), so the Running view opens
   * only once this tab actually takes a job (another tab may own the queue) and the user hasn't moved.
   */
  const landOnRunningRef = useRef<string | null>(null);
  /** What the user chose in the cancel dialog, by run ID, read once the aborted job settles. */
  const cancelChoicesRef = useRef(new Map<string, CancelChoiceKind>());
  /** The cancel dialog for the job executing here, while it's open. */
  const [cancelPrompt, setCancelPrompt] = useState<{ runId: string; completed: number } | null>(null);
  const runsRef = useRef<RunRecord[]>(runs);
  const priorsRef = useRef<PriorDbRecord[]>(priors);
  const routeRef = useRef<AppRoute>(route);
  const navStateRef = useRef<AppUrlState>(navState);
  const historyDepthRef = useRef<number>(historyDepth);
  /** Jobs in the queue that can start (the ones waiting for the user don't count). */
  const queueLenRef = useRef(0);
  /** False until startup recovery has run, so nothing drains before interrupted runs are handled. */
  const drainReadyRef = useRef(false);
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
  // A held queue starts nothing, so it counts as empty for where the app goes next.
  queueLenRef.current = queueHeld ? 0 : queue.filter((e) => !e.needsInput).length;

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

  // Close the mobile slide-over drawer when resizing back to desktop so desktop Collapse stays active.
  useEffect(() => {
    if (typeof window.matchMedia !== "function") return;
    const mq = window.matchMedia("(min-width: 761px)");
    const onChange = (e: MediaQueryListEvent) => {
      if (e.matches) setSidebarOpen(false);
    };
    if (mq.matches) setSidebarOpen(false);
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);

  const refreshStorage = useCallback(
    async (explicitRuns?: RunRecord[], explicitPriors?: PriorDbRecord[]) => {
      const rList = explicitRuns ?? runsRef.current;
      const pList = explicitPriors ?? priorsRef.current;
      const info = await inspectTwainStorage(
        rList.map((r) => r.id),
        pList.map((p) => p.contentHash),
        // Only the "Paused & interrupted runs" figure depends on this; without it that figure is 0.
        await controller.checkpointRunIds().catch(() => [])
      );
      setStorageInfo(info);
    },
    [controller]
  );

  const refreshCheckpoints = useCallback(async () => {
    try {
      const [listed, queued] = await Promise.all([controller.list(), controller.queue()]);
      setCheckpoints(listed);
      const claimed = claimedRunIdRef.current;
      setQueue(claimed ? queued.filter((e) => e.runId !== claimed) : queued);
      setQueueHeld(controller.queueHeld());
    } catch {
      // IndexedDB unavailable; nothing to show
    }
  }, [controller]);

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
    // Only a run executing here blocks the update; paused and queued work survives the reload.
    if (runningRef.current) {
      notify("Wait for the active run to finish (or pause it) before reloading");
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

  // A database upgrade waits for older twain tabs to close: say so instead of loading forever.
  useEffect(() => onDbBlocked((message) => notify(message)), [notify]);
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
        // Finish post-save cleanups, drop temp FASTQs no tab holds, and list what's left.
        let recovered: ClassifiedCheckpoint[] = [];
        try {
          recovered = await controller.recover();
        } catch (err) {
          notify(errorText("Couldn't check for interrupted runs", err));
        }
        setCheckpoints(recovered);
        setCheckpointsReady(true);
        // Interrupted runs that need nothing from the user continue one at a time, oldest first,
        // ahead of the queued runs; then the queue drains in its saved order.
        let autoIds: string[] = [];
        try {
          autoIds = await controller.queueAutoResumes();
        } catch (err) {
          notify(errorText("Couldn't resume interrupted runs", err));
        }
        if (autoIds.length > 0) {
          const name = recovered.find((c) => c.runId === autoIds[0])?.checkpoint?.runName ?? autoIds[0];
          notify(
            autoIds.length === 1
              ? `Resuming ${name}, which was interrupted`
              : `Resuming ${autoIds.length} interrupted runs, one at a time`
          );
        }
        let queued: QueueEntry[] = [];
        let needsYou: string | null = null;
        try {
          queued = await controller.queue();
          needsYou = await controller.firstNeedingInput();
        } catch (err) {
          notify(errorText("Couldn't read the run queue", err));
        }
        setQueue(queued);
        const startsNow = queued.some((e) => !e.needsInput);
        drainReadyRef.current = true;
        setDrainTick((t) => t + 1);
        const current = parseAppLocation(window.location.hash, window.history.state);
        const shown = current.state.route;
        const free = !current.hasExplicitHash || shown.kind === "running";
        if (needsYou && free) {
          // Land on the interrupted (else queued) run that needs the user, so its resume card shows.
          navigateRoute({ kind: "checkpoint", runId: needsYou }, "replace");
        } else if (startsNow && free) {
          // The Running view opens when this tab takes a job (the drainer below); until then, and
          // for good when another tab owns the queue, the usual landing page shows.
          const landing = defaultRoute(r);
          landOnRunningRef.current = JSON.stringify(landing);
          navigateRoute(landing, "replace");
        } else if (!current.hasExplicitHash) {
          navigateRoute(defaultRoute(r), "replace");
        } else if (shown.kind === "run" && !r.some((run) => run.id === shown.runId)) {
          navigateRoute(defaultRoute(r), "replace");
        } else if (shown.kind === "running" && !runningRef.current) {
          navigateRoute(defaultRoute(r), "replace");
        } else if (shown.kind === "checkpoint" && !recovered.some((c) => c.runId === shown.runId)) {
          navigateRoute(defaultRoute(r), "replace");
        } else {
          // Ensure initial history entry has canonical depth/state
          syncBrowserHistory(current.state, "replace", current.depth);
        }
        await refreshStorage(r, p);
      } catch (err) {
        usageAnalytics.recordError("storage-init-failed");
        notify(err instanceof Error ? err.message : "Failed to initialize local storage");
        drainReadyRef.current = true;
        setDrainTick((t) => t + 1);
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
  }, [notify, refreshStorage, navigateRoute, checkForUpdates, controller]);

  // The open resume card's checkpoint went away (discarded or finished in another tab).
  useEffect(() => {
    if (!checkpointsReady || route.kind !== "checkpoint") return;
    if (checkpoints.some((c) => c.runId === route.runId)) return;
    navigateRoute(defaultRoute(runs), "replace");
  }, [checkpointsReady, checkpoints, route, runs, navigateRoute]);

  // The open run went away (deleted or in-session hash edit/back into a missing run ID).
  useEffect(() => {
    if (!initialRouteResolved || route.kind !== "run") return;
    if (runs.some((r) => r.id === route.runId)) return;
    navigateRoute(defaultRoute(runs), "replace");
  }, [initialRouteResolved, route, runs, navigateRoute]);

  // A run held by another tab: recheck on focus, on visibility and every 15 s, so it's offered for
  // recovery soon after that tab closes. Never auto-resumed.
  useRecheckWhile(
    checkpoints.some((c) => c.state === "running-elsewhere"),
    () => void refreshCheckpoints()
  );

  // Queued runs this tab isn't draining (another tab owns the queue, or held it when we looked):
  // look again on focus, on visibility and every 15 s, so the queue moves on when that tab closes.
  // A queue held by a Pause here waits for the user instead.
  useRecheckWhile(!activeRun && !queueHeld && queue.some((e) => !e.needsInput), () => {
    if (!runningRef.current) setDrainTick((t) => t + 1);
  });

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

  /** Runs one job the controller took from the queue, wired to the progress view and notices. */
  const runQueuedJob = useCallback(async (job: QueuedRun) => {
    // Drop the claimed job from the visible queue immediately (and keep it filtered across any
    // concurrent `refreshCheckpoints`) until `job.run()` transitions its checkpoint to `"active"`.
    claimedRunIdRef.current = job.runId;
    setQueue((prev) => prev.filter((e) => e.runId !== job.runId));
    const ac = new AbortController();
    abortRef.current = ac;
    const stop = new AbortController();
    const checkpointed = job.kind !== "recall";
    // Snapshot what usage telemetry needs before the job can discard its checkpoint or run.
    const runStartedAt = Date.now();
    const startCheckpoint = checkpointsRef.current.find((c) => c.runId === job.runId)?.checkpoint;
    const recallTarget = job.kind === "recall" ? runsRef.current.find((r) => r.id === job.runId) : undefined;
    let runRecorded = false;
    const recordRunEnded = (outcome: "failed" | "cancelled") => {
      if (runRecorded) return;
      runRecorded = true;
      const elapsedSec = Math.max(0, (Date.now() - runStartedAt) / 1000);
      if (job.kind === "recall") {
        usageAnalytics.recordRunEvent({
          runKind: "recall",
          outcome,
          source: classifyInputSources((recallTarget?.inputSources ?? []).map((s) => s.provider)),
          panel: classifyPanel(recallTarget?.panel),
          samples: recallTarget?.sampleNames.length ?? 0,
          loci: recallTarget?.panel.targetCount ?? 0,
          elapsedSec,
          usedPrior: Boolean(recallTarget?.prior),
          contamination: recallTarget?.options?.contamination ?? false,
          annotate: recallTarget?.options?.annotate ?? false,
          keepEvidence: recallTarget?.options?.keepEvidence ?? false,
        });
        return;
      }
      const cp = startCheckpoint?.job === "new-run" ? startCheckpoint : undefined;
      if (!cp) return;
      const metaValues = Object.values(cp.sampleMeta);
      usageAnalytics.recordRunEvent({
        runKind: "new-run",
        outcome,
        source: classifyInputSources(cp.pairs.map((p) => (isRemoteFastq(p.r1) ? p.r1.kind : "local"))),
        panel: classifyPanel(cp.panel),
        samples: cp.pairs.length,
        loci: cp.panel.targetCount,
        elapsedSec,
        usedPrior: Boolean(cp.prior),
        usedSampleSheet: (cp.sampleSheetSources?.length ?? 0) > 0 || metaValues.length > 0,
        usedPlateMap: metaValues.some((m) => Boolean(m.well)),
        contamination: cp.options.contamination,
        annotate: cp.options.annotate,
        keepEvidence: cp.options.keepEvidence,
      });
    };
    if (checkpointed) currentJobRef.current = { runId: job.runId, runName: job.runName, kind: job.kind };
    if (job.kind === "new-run" || job.kind === "resume") {
      stopRef.current = stop;
      setPausable(true);
    }
    const onPaused = () => {
      notify(`Paused ${job.runName}. Resume it from the sidebar when you're ready.`);
      // A Pause holds the queue too, so nothing else starts here: show the paused run's card.
      if (routeRef.current.kind === "running" && (queueLenRef.current === 0 || controller.queueHeld())) {
        navigateRoute({ kind: "checkpoint", runId: job.runId }, "replace");
      }
    };
    // Mirrors `pausedRun` inside this closure, so a cancel while paused gets its own message.
    let pausedNow: PausedState | null = null;
    const onPause = (p: PausedState | null) => {
      pausedNow = p;
      setPausedRun(p);
    };

    const finishRun = async (record: RunRecord, message: string) => {
      // A re-call keeps the run's place in the list; a new run goes first.
      const nextRuns = runsRef.current.some((r) => r.id === record.id) && job.kind === "recall"
        ? runsRef.current.map((r) => (r.id === record.id ? record : r))
        : [record, ...runsRef.current.filter((r) => r.id !== record.id)];
      setRuns(nextRuns);
      await refreshStorage(nextRuns);
      notify(message);
      if (routeRef.current.kind === "running") {
        const remainingStartable = controller.queueHeld()
          ? 0
          : (await controller.queue().catch(() => [])).filter((e) => !e.needsInput && e.runId !== job.runId).length;
        if (remainingStartable === 0) {
          commitNav(
            { route: { kind: "run", runId: record.id }, runView: { ...DEFAULT_RUN_VIEW, tab: "processing" } },
            "replace"
          );
        }
      }
    };
    const completeMessage = (record: RunRecord) => {
      const failed = record.failedSamples?.length ?? 0;
      return failed > 0
        ? `${record.name} complete (${record.sampleNames.length} samples; ${failed} failed to download: ${record.failedSamples![0]!.error})`
        : `${record.name} complete (${record.sampleNames.length} samples)`;
    };

    try {
      const outcome = await job.run({
        signal: ac.signal,
        stopSignal: stop.signal,
        onStart: () => {
          if (claimedRunIdRef.current === job.runId) claimedRunIdRef.current = null;
          void refreshCheckpoints();
        },
        onProgress: (p) => setActiveRun(p),
        onPause,
        onWaiting: (w) => setWaitingRun(w ? { runName: job.runName } : null),
      });
      switch (outcome.status) {
        case "completed":
          runRecorded = true;
          usageAnalytics.recordCompletedRun(
            outcome.record,
            job.kind === "recall" ? "recall" : "new-run",
            job.kind === "recall" ? Math.max(0, (Date.now() - runStartedAt) / 1000) : undefined,
          );
          if (job.kind === "recall") {
            const prior = outcome.record.prior;
            await finishRun(outcome.record, `Re-called ${outcome.record.name} (${prior ? prior.name : "neutral prior"})`);
          } else {
            await finishRun(
              outcome.record,
              job.kind === "call-completed" ? calledCompletedMessage(outcome.record) : completeMessage(outcome.record)
            );
          }
          break;
        case "paused":
          onPaused();
          break;
        case "discarded":
          notify(`Discarded ${job.runName}: none of its finished samples' evidence was left on this device.`);
          await refreshStorage();
          break;
        case "skipped":
          if (outcome.reason === "target-run-missing") notify(`Skipped queued re-call — run '${job.runName}' was deleted`);
          break;
        case "needs-input": {
          const first = outcome.unmet[0];
          const cp = checkpointsRef.current.find((c) => c.runId === job.runId)?.checkpoint;
          notify(
            first?.kind === "blocked" && cp
              ? `${job.runName}: Can't resume: ${blockedMessage(first, cp)}`
              : `${job.runName} needs you to resume it: ${first ? requirementMessage(first) : "open it from the sidebar"}`
          );
          if (routeRef.current.kind === "running" && queueLenRef.current === 0) {
            navigateRoute({ kind: "checkpoint", runId: job.runId }, "replace");
          }
          break;
        }
      }
    } catch (err) {
      recordRunEnded(isAbortError(err) ? "cancelled" : "failed");
      if (!isAbortError(err)) usageAnalytics.recordError(job.kind === "recall" ? "recall-failed" : "run-failed");
      if (isAbortError(err) && !checkpointed) {
        notify(`Cancelled ${job.runName}`);
      } else if (isAbortError(err) && job.kind === "call-completed") {
        // Cancelling Call completed samples now only stops it: the run stays paused with its
        // finished samples, and its card offers the same choices again.
        notify(callCompletedStoppedMessage(job.runName));
      } else if (isAbortError(err)) {
        // Finished samples wait in a paused checkpoint for the choice; with none, nothing is asked.
        const choice = cancelChoicesRef.current.get(job.runId) ?? "discard";
        const completed = await controller.completedCount(job.runId).catch(() => 0);
        let settled = true;
        if (choice === "call-completed" && completed > 0) {
          controller.requestCallCompleted(job.runId);
        } else {
          try {
            await controller.discard(job.runId);
          } catch (discardErr) {
            settled = false;
            notify(errorText(`Cancelled ${job.runName}, but couldn't discard it (Discard it from the sidebar)`, discardErr));
          }
          await refreshStorage();
        }
        if (settled) {
          notify(
            pausedNow
              ? cancelledWhilePausedMessage({ runName: job.runName, paused: pausedNow, choice, completed })
              : cancelledMessage({ runName: job.runName, choice, completed })
          );
        }
      } else {
        notify(err instanceof Error ? `${job.runName}: ${err.message}` : `${job.runName} failed`);
        if (checkpointed && routeRef.current.kind === "running") {
          const [listed, queued] = await Promise.all([
            controller.list().catch(() => checkpointsRef.current),
            controller.queue().catch(() => []),
          ]);
          setCheckpoints(listed);
          setQueue(queued);
          setQueueHeld(controller.queueHeld());
          const remainingStartable = controller.queueHeld()
            ? 0
            : queued.filter((e) => !e.needsInput && e.runId !== job.runId).length;
          if (remainingStartable === 0 && listed.some((c) => c.runId === job.runId)) {
            navigateRoute({ kind: "checkpoint", runId: job.runId }, "replace");
          }
        }
      }
    } finally {
      if (claimedRunIdRef.current === job.runId) claimedRunIdRef.current = null;
      if (checkpointed) cancelChoicesRef.current.delete(job.runId);
      currentJobRef.current = null;
      setCancelPrompt(null);
      abortRef.current = null;
      stopRef.current = null;
      setPausable(false);
      setPausing(false);
      setPausedRun(null);
      setWaitingRun(null);
      runningRef.current = false;
      setDrainBusy(false);
      setActiveRun(null);
      setDrainTick((t) => t + 1);
      // A failed run keeps its checkpoint, paused with the error ("Failed: …" on its card).
      void refreshCheckpoints();
    }
  }, [controller, notify, navigateRoute, commitNav, refreshStorage, refreshCheckpoints]);

  // FIFO Queue Drainer: executes exactly one worker pool at a time so peak WASM RAM stays flat. The
  // controller picks the job (under the `twain-queue-owner` lock, skipping ones that wait for the
  // user); this effect wires it to the UI.
  useEffect(() => {
    if (!drainReadyRef.current || runningRef.current) return;
    runningRef.current = true;
    setDrainBusy(true);
    void (async () => {
      let job: QueuedRun | null = null;
      try {
        job = await controller.next();
      } catch (err) {
        notify(err instanceof Error ? err.message : "Couldn't read the run queue");
      }
      const landing = landOnRunningRef.current;
      landOnRunningRef.current = null;
      if (!job) {
        runningRef.current = false;
        setDrainBusy(false);
        void refreshCheckpoints();
        return;
      }
      // Startup wanted the Running view: open it now that this tab really runs something.
      if (landing !== null && JSON.stringify(routeRef.current) === landing) navigateRoute({ kind: "running" }, "replace");
      await runQueuedJob(job);
    })();
  }, [drainTick, controller, notify, refreshCheckpoints, runQueuedJob, navigateRoute]);

  /** Cancel: asks first when the executing run has finished samples, otherwise cancels at once. */
  const handleCancelRun = useCallback(async () => {
    const current = currentJobRef.current;
    // Call completed samples now has nothing to choose between: cancelling it just stops it (paused).
    const completed =
      current && current.kind !== "call-completed" ? await controller.completedCount(current.runId).catch(() => 0) : 0;
    if (current && cancelAction(current.kind, completed) === "ask" && currentJobRef.current === current) {
      setCancelPrompt({ runId: current.runId, completed });
    } else abortRef.current?.abort();
  }, [controller]);

  const handleCancelChoice = useCallback(
    (choice: CancelChoiceKind) => {
      setCancelPrompt(null);
      if (!cancelPrompt || currentJobRef.current?.runId !== cancelPrompt.runId) return;
      cancelChoicesRef.current.set(cancelPrompt.runId, choice);
      abortRef.current?.abort();
    },
    [cancelPrompt]
  );

  const handlePauseRun = useCallback(() => {
    if (!stopRef.current || stopRef.current.signal.aborted) return;
    stopRef.current.abort();
    setPausing(true);
  }, []);

  // "Leave site?" only while a run executes in this tab; pausing, finishing or cancelling removes it.
  const executingHere = activeRun !== null;
  useEffect(() => (executingHere ? installLeaveGuard(window) : undefined), [executingHere]);

  const startableCount = queueLenRef.current;
  /** Queued runs a Pause here is holding back. */
  const heldCount = queueHeld ? queue.filter((e) => !e.needsInput).length : 0;
  // Leave the Running view once nothing is running or queued.
  useEffect(() => {
    if (route.kind === "running" && !activeRun && !waitingRun && !drainBusy && startableCount === 0 && !runningRef.current) {
      navigateRoute(defaultRoute(runs), "replace");
    }
  }, [route.kind, activeRun, waitingRun, drainBusy, startableCount, runs, navigateRoute]);

  const queuedSummaries: QueuedRunSummary[] = useMemo(
    () =>
      queue.map((e): QueuedRunSummary => {
        const cp = e.checkpoint;
        if (cp.job === "recall") {
          const target = runs.find((r) => r.id === cp.targetRunId);
          return {
            queueId: e.runId,
            runId: e.runId,
            kind: "recall",
            runName: cp.runName,
            sampleCount: target?.sampleNames.length ?? 0,
            panelLabel: target?.panel.label ?? "",
            priorLabel: cp.priorId ? priors.find((p) => p.id === cp.priorId)?.name ?? "Prior" : "No prior",
            needsInput: e.needsInput,
          };
        }
        const suffix = e.kind === "call-completed" ? " (call completed samples)" : e.request === "resume" ? " (resume)" : "";
        return {
          queueId: e.runId,
          runId: e.runId,
          kind: "new-run",
          runName: `${cp.runName}${suffix}`,
          sampleCount: e.kind === "call-completed" ? Object.keys(cp.completed).length : cp.pairs.length,
          panelLabel: cp.panel.label,
          priorLabel: cp.prior ? cp.prior.name : "No prior",
          needsInput: e.needsInput,
        };
      }),
    [queue, runs, priors]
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
        const norm = validateCustomAmpliconInfo(ampliconInfo, name);
        validateCustomReferenceFasta(referenceFasta, Object.keys(norm.locusToPool));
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

  /** After the queue changed: list it again, then let the drainer look for a job to start. */
  const kickQueue = useCallback(async () => {
    await refreshCheckpoints();
    setDrainTick((t) => t + 1);
  }, [refreshCheckpoints]);

  const handleEnqueueRuns = useCallback(
    async (submissions: RunSubmission[]): Promise<boolean> => {
      if (submissions.length === 0) return false;
      const willQueue = Boolean(activeRun || runningRef.current);
      try {
        // Each run is saved as a queued checkpoint (in order) before anything starts, so the batch
        // survives a reload; the staged files stay in this tab's memory.
        await controller.submit(
          submissions.map((s) => ({
            runName: s.runName,
            pairs: s.pairs,
            panel: s.panel,
            prior: s.prior,
            sampleMeta: s.sampleMeta,
            sampleSheetSources: s.sampleSheetSources,
            options: s.options,
            ...(s.sraFastPath !== undefined ? { sraFastPath: s.sraFastPath } : {}),
            ...(s.localFolder ? { localFolder: s.localFolder } : {}),
          }))
        );
      } catch (err) {
        notify(err instanceof Error ? `Couldn't queue the run: ${err.message}` : "Couldn't queue the run");
        return false;
      }
      await kickQueue();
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
      return true;
    },
    [activeRun, notify, navigateRoute, controller, kickQueue]
  );

  const handleEnqueueRecall = useCallback(
    async (run: RunRecord, priorId: string | null, options: RunOptions) => {
      const willQueue = Boolean(activeRun || runningRef.current);
      try {
        await controller.submitRecall({ targetRunId: run.id, runName: run.name, priorId, options });
      } catch (err) {
        notify(err instanceof Error ? `Couldn't queue the re-call: ${err.message}` : "Couldn't queue the re-call");
        return;
      }
      await kickQueue();
      if (willQueue) {
        notify(`Queued re-call for ${run.name}`);
      } else {
        navigateRoute({ kind: "running" }, "push");
      }
    },
    [activeRun, notify, navigateRoute, controller, kickQueue]
  );

  const handleRemoveQueued = useCallback(
    async (queueId: string) => {
      let removed = true;
      try {
        await controller.removeQueued(queueId);
      } catch (err) {
        removed = false;
        notify(errorText("Couldn't remove it from the queue", err));
      }
      await refreshCheckpoints();
      await refreshStorage();
      if (removed) notify("Removed from queue");
    },
    [notify, controller, refreshCheckpoints, refreshStorage]
  );

  const handleClearQueue = useCallback(async () => {
    let cleared = true;
    try {
      await controller.clearQueue();
    } catch (err) {
      cleared = false;
      notify(errorText("Couldn't clear the queue", err));
    }
    await refreshCheckpoints();
    await refreshStorage();
    if (cleared) notify("Cleared queued runs");
  }, [notify, controller, refreshCheckpoints, refreshStorage]);

  /** "Start queue": the queue a Pause held drains again. */
  const handleStartQueue = useCallback(() => {
    controller.releaseQueue();
    void kickQueue();
  }, [controller, kickQueue]);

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

  /**
   * Persists role edits for one or more samples and re-evaluates QC under the active thresholds
   * (shared by single-sample role edits and bulk control assignment).
   */
  const applySampleRoles = useCallback(
    async (run: RunRecord, updates: Readonly<Record<string, SampleRole>>): Promise<RunRecord> => {
      const mergedMeta: Record<string, SampleMeta> = { ...run.sampleMeta };
      for (const [sample, role] of Object.entries(updates)) {
        const existing = run.sampleMeta[sample] ?? { sample };
        mergedMeta[sample] = { ...existing, sample, role };
      }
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
      return updated;
    },
    [qcThresholds]
  );

  const handleUpdateSampleRole = useCallback(
    async (run: RunRecord, sample: string, role: SampleRole) => {
      await applySampleRoles(run, { [sample]: role });
      usageAnalytics.recordAction("sample-role-edited");
      const roleLabel = role === "neg" ? "Negative Control" : role === "pos" ? "Positive Control" : "Clinical Sample";
      notify(`Set ${sample} as ${roleLabel}`);
    },
    [applySampleRoles, notify]
  );

  const handleUpdateSampleRoles = useCallback(
    async (run: RunRecord, updates: Readonly<Record<string, SampleRole>>) => {
      const effectiveBySample = new Map(
        reapplyQcThresholds(run.qc, qcThresholds, run.sampleMeta, run.options.negativePatterns).samples.map((s) => [s.sample, s.role])
      );
      const changed = Object.entries(updates).filter(
        ([sample, role]) => (effectiveBySample.get(sample) ?? run.sampleMeta[sample]?.role ?? "sample") !== role
      );
      if (changed.length === 0) return;
      try {
        await applySampleRoles(run, Object.fromEntries(changed));
        usageAnalytics.recordAction("sample-role-edited");
        const counts = { sample: 0, pos: 0, neg: 0 } as Record<SampleRole, number>;
        for (const [, role] of changed) counts[role] = (counts[role] ?? 0) + 1;
        const parts = [
          counts.pos ? `${counts.pos} positive control${counts.pos === 1 ? "" : "s"}` : "",
          counts.neg ? `${counts.neg} negative control${counts.neg === 1 ? "" : "s"}` : "",
          counts.sample ? `${counts.sample} clinical sample${counts.sample === 1 ? "" : "s"}` : "",
        ].filter(Boolean);
        notify(`Updated sample roles: ${parts.join(", ")}`);
      } catch (err) {
        notify(`Failed to update sample roles: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
    [applySampleRoles, notify]
  );

  const handleUpdateSampleMeta = useCallback(
    async (run: RunRecord, mergedMeta: Record<string, SampleMeta>, changedCount: number) => {
      try {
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
        notify(`Saved metadata for ${changedCount} sample${changedCount === 1 ? "" : "s"}`);
      } catch (err) {
        notify(`Failed to save sample metadata: ${err instanceof Error ? err.message : String(err)}`);
        throw err;
      }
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
      usageAnalytics.recordAction("run-renamed");
      try {
        await controller.renameRecallsOf(runId, name);
        notify(`Renamed run to ${name}`);
      } catch (err) {
        notify(errorText(`Renamed run to ${name}, but its queued re-calls kept the old name`, err));
      }
      void refreshCheckpoints();
    },
    [notify, controller, refreshCheckpoints]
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
      let recallsDropped = true;
      try {
        await controller.dropRecallsOf(runId);
      } catch (err) {
        recallsDropped = false;
        notify(errorText("Run deleted, but its queued re-calls couldn't be removed", err));
      }
      void refreshCheckpoints();
      const nextRuns = runsRef.current.filter((r) => r.id !== runId);
      setResistanceStore((prev) => pruneRunOverrides(prev, nextRuns.map((r) => r.id)));
      setRuns(nextRuns);
      if (route.kind === "run" && route.runId === runId) {
        navigateRoute(defaultRoute(nextRuns), "replace");
      }
      await refreshStorage(nextRuns);
      usageAnalytics.recordAction("run-deleted");
      if (recallsDropped) notify("Run deleted from local storage");
    },
    [route, notify, refreshStorage, navigateRoute, controller, refreshCheckpoints]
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
    // Checkpointed runs and runs a tab holds aren't orphans: their evidence is what resume needs.
    // Read fresh from IndexedDB (another tab may have saved a run since this tab listed them), and
    // the in-use runs before the saved ones: a finishing run saves its record before it lets go.
    const inUse = await controller.inUseRunIds();
    const [savedIds, savedPriors] = await Promise.all([listRunIds(), listPriors()]);
    const freed = await sweepOrphanedTwainStorage(
      savedIds,
      savedPriors.map((p) => p.contentHash),
      inUse,
      async () => [...(await controller.inUseRunIds()), ...(await listRunIds())]
    );
    await refreshStorage();
    notify(`Cleaned ${(freed / (1024 * 1024)).toFixed(1)} MB of orphaned scratch files`);
  }, [notify, refreshStorage, controller]);

  const handleDiscardCheckpoint = useCallback(
    async (runId: string) => {
      const name = checkpoints.find((c) => c.runId === runId)?.checkpoint?.runName ?? runId;
      await controller.discard(runId);
      await refreshCheckpoints();
      await refreshStorage();
      notify(`Discarded ${name}`);
    },
    [checkpoints, controller, refreshCheckpoints, refreshStorage, notify]
  );

  /**
   * The resume card's action: a paused or interrupted checkpoint runs next in this tab (after the
   * run executing now); a queued one keeps its place and can now start. The controller verifies and
   * plans it when it starts.
   */
  const handleResumeCheckpoint = useCallback(
    async (runId: string, bindings?: ResumeBindings) => {
      const cp = checkpoints.find((c) => c.runId === runId)?.checkpoint;
      if (cp?.job !== "new-run") return;
      try {
        await controller.requestResume(runId, bindings);
      } catch (err) {
        notify(errorText(`Couldn't resume ${cp.runName}`, err));
        return;
      }
      await kickQueue();
      navigateRoute({ kind: "running" });
    },
    [checkpoints, controller, kickQueue, navigateRoute, notify]
  );

  /** Cancel on a paused or interrupted card -> Call completed samples now, ahead of the queue. */
  const handleCallCompletedCheckpoint = useCallback(
    async (runId: string) => {
      const cp = checkpoints.find((c) => c.runId === runId)?.checkpoint;
      if (cp?.job !== "new-run") return;
      controller.requestCallCompleted(runId);
      await kickQueue();
      navigateRoute({ kind: "running" });
    },
    [checkpoints, controller, kickQueue, navigateRoute]
  );

  const handleRunImported = useCallback(
    async (run: RunRecord, note?: string) => {
      setDriveImportOpen(false);
      const nextRuns = [run, ...runsRef.current];
      setRuns(nextRuns);
      navigateRoute({ kind: "run", runId: run.id });
      notify(
        note
          ? `Imported ${run.name}. ${note}`
          : run.hasEvidenceCache
            ? `Imported ${run.name} with Pass-1 evidence — re-call is available`
            : `Imported ${run.name} (read-only: the export has no Pass-1 evidence)`
      );
      await refreshStorage(nextRuns);
    },
    [navigateRoute, notify, refreshStorage]
  );

  const handleOpenImportedRun = useCallback(
    (run: RunRecord) => {
      setDriveImportOpen(false);
      navigateRoute({ kind: "run", runId: run.id });
    },
    [navigateRoute]
  );

  const handleRequestPersist = useCallback(async () => {
    const granted = await requestPersistentStorage();
    await refreshStorage();
    notify(
      granted
        ? "Persistent browser storage granted"
        : "Browser kept standard storage (install the PWA for persistence)"
    );
  }, [notify, refreshStorage]);

  const handleClearAllData = useCallback(async () => {
    // Clearing the database below removes the queued checkpoints anyway.
    await controller.clearQueue().catch(() => {});
    await clearAllTwainOpfs();
    await clearAllTwainDb();
    usageAnalytics.clearOfflineQueue();
    await invalidateQueryCache(null);
    setRuns([]);
    setPriors([]);
    setCustomPanels([]);
    setQueue([]);
    setCheckpoints([]);
    navigateRoute({ kind: "new-run" }, "replace");
    await refreshStorage([], []);
    notify("Cleared all local twain runs, priors, and caches");
  }, [notify, refreshStorage, navigateRoute, controller]);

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
  // Queued checkpoints, and ones waiting to auto-resume, are listed with the queue, not as interrupted.
  const sidebarCheckpoints = useMemo(() => {
    const inQueue = new Set(queue.map((e) => e.runId));
    return checkpoints.filter((c) => c.state !== "queued" && !inQueue.has(c.runId));
  }, [checkpoints, queue]);
  const selectedCheckpoint =
    route.kind === "checkpoint" ? checkpoints.find((c) => c.runId === route.runId) ?? null : null;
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
    (runView.tab === "samples" || runView.tab === "loci" || runView.tab === "resistance");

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
        checkpoints={sidebarCheckpoints}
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
                {activeRun && <> Reload once the active run finishes or is paused.</>}
              </span>
              {!activeRun && (
                <button className="btn primary sm" onClick={() => void applyUpdate()}>
                  Update &amp; Reload
                </button>
              )}
            </div>
          )}

          {heldCount > 0 && !activeRun && (
            <div className="alert-banner info" style={{ justifyContent: "space-between", alignItems: "center", flexWrap: "wrap" }}>
              <span>
                <strong>Queue paused.</strong> {heldCount} queued run{heldCount === 1 ? "" : "s"} won't start until you
                resume a run or start the queue.
              </span>
              <button type="button" className="btn primary sm" onClick={handleStartQueue}>
                Start queue
              </button>
            </div>
          )}

          <ViewErrorBoundary
            resetKey={
              route.kind === "run" ? `run:${route.runId}` : route.kind === "checkpoint" ? `checkpoint:${route.runId}` : route.kind
            }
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

          {route.kind === "running" && !activeRun && waitingRun && (
            <div className="card" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
              <div className="page-title">{waitingRun.runName}</div>
              <div style={{ fontSize: 15, fontWeight: 600 }}>Waiting for network</div>
              <div style={{ fontSize: 13, color: "var(--fg-2)" }}>
                This run downloads from ENA. It continues on its own once your browser is back online.
              </div>
              <div style={{ display: "flex", gap: 6 }}>
                {pausable && (
                  <button type="button" className="btn sm" disabled={pausing} onClick={handlePauseRun}>
                    {pausing ? "Pausing…" : "Pause"}
                  </button>
                )}
                <button type="button" className="btn danger sm" onClick={() => void handleCancelRun()}>
                  Cancel
                </button>
              </div>
            </div>
          )}

          {route.kind === "running" && !activeRun && !waitingRun && !drainBusy && (
            <div className="card" role="status" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
              <div className="page-title">Nothing is running in this tab</div>
              <div style={{ fontSize: 13, color: "var(--fg-2)" }}>
                {idleRunningMessage({ held: queueHeld, heldCount, startable: startableCount })}
              </div>
            </div>
          )}

          {route.kind === "running" && activeRun && pausedRun && <RunPauseBanner paused={pausedRun} />}

          {route.kind === "running" && cancelPrompt && (
            <CancelChoice
              completed={cancelPrompt.completed}
              keepLabel="Keep running"
              onChoose={handleCancelChoice}
              onKeep={() => setCancelPrompt(null)}
            />
          )}

          {route.kind === "running" && activeRun && (
            <RunProgressView
              progress={activeRun}
              queuedRuns={queuedSummaries}
              thresholds={qcThresholds}
              onCancel={() => void handleCancelRun()}
              onPause={pausable ? handlePauseRun : undefined}
              pausing={pausing}
              onRemoveQueued={handleRemoveQueued}
              onClearQueue={handleClearQueue}
            />
          )}

          {route.kind === "checkpoint" && selectedCheckpoint && (
            <CheckpointView
              key={selectedCheckpoint.runId}
              checkpoint={selectedCheckpoint}
              onDiscard={handleDiscardCheckpoint}
              loadPlan={controller.plan}
              loadDirHandle={controller.dirHandle}
              onResume={handleResumeCheckpoint}
              onCallCompleted={handleCallCompletedCheckpoint}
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
              onUpdateSampleRoles={(runId, updates) => {
                const target = runs.find((r) => r.id === runId) ?? selectedRun;
                if (target.id === runId) void handleUpdateSampleRoles(target, updates);
              }}
              onUpdateSampleMeta={(runId, mergedMeta, changedCount) => {
                const target = runs.find((r) => r.id === runId);
                if (target) return handleUpdateSampleMeta(target, mergedMeta, changedCount);
              }}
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
              onImportFromDrive={isGoogleConfigured() ? () => setDriveImportOpen(true) : undefined}
              onOpenPrivacy={() => setPrivacyModalOpen(true)}
            />
          )}
          {driveImportOpen && (
            <DriveImportDialog
              existingRuns={runs}
              onImported={(run, note) => void handleRunImported(run, note)}
              onOpenExisting={handleOpenImportedRun}
              onClose={() => setDriveImportOpen(false)}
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

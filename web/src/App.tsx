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
import { compilePriorFromRuns, executeNewRun, executeRecallRun, newRunId, type PausedState } from "./engine/runner";
import { isAbortError } from "./lib/abort";
import { inspectPriorDb } from "./lib/priorDb";
import { cancelledWhilePausedMessage } from "./lib/remote/reconnect";
import { calledCompletedMessage, cancelledMessage, type CancelChoice as CancelChoiceKind } from "./lib/runCancel";
import { createRunController, RunInputsMissingError, type ResumeBindings } from "./lib/runController";
import type { LocalFolderSelection } from "./lib/localFolder";
import { browserLockManager, createRunLeases, LEASE_RECHECK_MS } from "./lib/runLease";
import { installLeaveGuard } from "./lib/runPause";
import { blockedMessage, requirementMessage, type ClassifiedCheckpoint } from "./lib/runRecovery";
import { idbCheckpointStore } from "./storage/idbCheckpointStore";
import { computeRunQc, reapplyQcThresholds } from "./lib/qc";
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
  listRunIds,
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
  deleteRunTempFastqs,
  inspectTwainStorage,
  listRunDirIds,
  verifyRunEvidence,
  readRunOutputText,
  requestPersistentStorage,
  sweepOrphanedTwainStorage,
  writePriorSnapshot,
  type TwainStorageBreakdown,
} from "./storage/opfs";
import type {
  ActiveRunProgress,
  CustomPanelRecord,
  ExportReceipt,
  MatchedFastqPair,
  PriorDbRecord,
  QueuedRunSummary,
  RunOptions,
  RunRecord,
  SampleMeta,
  SampleRole,
  SampleSheetSourceRef,
} from "./types";

type QueuedJob =
  | {
      queueId: string;
      kind: "new-run";
      /** Minted at submit, so the run's checkpoint and record share it. */
      runId: string;
      runName: string;
      pairs: MatchedFastqPair[];
      panel: MergedPanelPayload;
      prior: PriorDbRecord | null;
      sampleMeta: Record<string, SampleMeta>;
      sampleSheetSources?: SampleSheetSourceRef[];
      options: RunOptions;
      /** Memory only: the staged folder's handle, stored with the checkpoint when the run starts. */
      localFolder?: Pick<LocalFolderSelection, "handle" | "relativePaths">;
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
    }
  | {
      queueId: string;
      /** A checkpoint continuing in this tab (startup recovery, or the resume card). */
      kind: "resume";
      runId: string;
      runName: string;
      sampleCount: number;
      panelLabel: string;
      priorLabel: string;
      /** What the user supplied on the resume card (reconnected providers, live inputs). */
      bindings?: ResumeBindings;
      /** Cancel -> Call completed samples now: Pass 2 over the finished samples only. */
      callCompleted?: true;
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
  const initialParsed = useMemo(
    () => parseAppLocation(window.location.hash, window.history.state),
    []
  );
  const [navState, setNavState] = useState<AppUrlState>(initialParsed.state);
  const [historyDepth, setHistoryDepth] = useState<number>(initialParsed.depth);
  const route = navState.route;
  const runView = navState.runView;

  const [activeRun, setActiveRun] = useState<ActiveRunProgress | null>(null);
  const [queue, setQueue] = useState<QueuedJob[]>([]);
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
        files: { deleteRunFiles, deleteRunEvidence, deleteRunTempFastqs, listRunDirIds, verifyRunEvidence },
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
  /** Soft stop (Pause) for the executing new run or resume; null when it can't be paused. */
  const stopRef = useRef<AbortController | null>(null);
  const [pausable, setPausable] = useState(false);
  const [pausing, setPausing] = useState(false);
  /** The checkpointed job executing here (Cancel asks the controller how many samples finished). */
  const currentJobRef = useRef<{ runId: string; runName: string } | null>(null);
  /** What the user chose in the cancel dialog, by run ID, read once the aborted job settles. */
  const cancelChoicesRef = useRef(new Map<string, CancelChoiceKind>());
  /** The cancel dialog for the job executing here, while it's open. */
  const [cancelPrompt, setCancelPrompt] = useState<{ runId: string; completed: number } | null>(null);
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
        pList.map((p) => p.contentHash),
        await controller.checkpointRunIds().catch(() => [])
      );
      setStorageInfo(info);
    },
    [controller]
  );

  const refreshCheckpoints = useCallback(async () => {
    try {
      setCheckpoints(await controller.list());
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

  useEffect(() => {
    void (async () => {
      try {
        const [r, p, cp] = await Promise.all([listRuns(), listPriors(), listCustomPanels()]);
        setRuns(r);
        setPriors(p);
        setCustomPanels(cp);
        // Finish post-save cleanups, drop temp FASTQs no tab holds, and list what's left.
        const recovered = await controller.recover().catch(() => [] as ClassifiedCheckpoint[]);
        setCheckpoints(recovered);
        setCheckpointsReady(true);
        // Interrupted runs that need nothing from the user continue one at a time, oldest first,
        // ahead of anything queued since.
        const autoIds = await controller.autoResumable().catch(() => [] as string[]);
        const resumeJobs = autoIds.flatMap((runId, idx): QueuedJob[] => {
          const cp = recovered.find((c) => c.runId === runId)?.checkpoint;
          if (cp?.job !== "new-run") return [];
          return [
            {
              queueId: `resume_${Date.now()}_${idx}`,
              kind: "resume",
              runId,
              runName: cp.runName,
              sampleCount: cp.pairs.length,
              panelLabel: cp.panel.label,
              priorLabel: cp.prior ? cp.prior.name : "No prior",
            },
          ];
        });
        if (resumeJobs.length > 0) {
          setQueue((prev) => [...resumeJobs, ...prev]);
          notify(
            resumeJobs.length === 1
              ? `Resuming ${resumeJobs[0]!.runName}, which was interrupted`
              : `Resuming ${resumeJobs.length} interrupted runs, one at a time`
          );
        }
        const current = parseAppLocation(window.location.hash, window.history.state);
        const latest: AppRoute = r.length > 0 ? { kind: "run", runId: r[0]!.id } : { kind: "new-run" };
        if (resumeJobs.length > 0 && (!current.hasExplicitHash || current.state.route.kind === "running")) {
          navigateRoute({ kind: "running" }, "replace");
        } else if (!current.hasExplicitHash) {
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
        } else if (
          current.state.route.kind === "checkpoint" &&
          !recovered.some((c) => c.runId === (current.state.route as { kind: "checkpoint"; runId: string }).runId)
        ) {
          navigateRoute(latest, "replace");
        } else {
          // Ensure initial history entry has canonical depth/state
          syncBrowserHistory(current.state, "replace", current.depth);
        }
        await refreshStorage(r, p);
      } catch (err) {
        notify(err instanceof Error ? err.message : "Failed to initialize local storage");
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
    navigateRoute(runs[0] ? { kind: "run", runId: runs[0].id } : { kind: "new-run" }, "replace");
  }, [checkpointsReady, checkpoints, route, runs, navigateRoute]);

  // A run held by another tab: recheck on focus, on visibility and every 15 s, so it's offered for
  // recovery soon after that tab closes. Never auto-resumed.
  const watchingElsewhere = checkpoints.some((c) => c.state === "running-elsewhere");
  useEffect(() => {
    if (!watchingElsewhere) return;
    const recheck = () => {
      if (document.visibilityState === "visible") void refreshCheckpoints();
    };
    const id = window.setInterval(recheck, LEASE_RECHECK_MS);
    document.addEventListener("visibilitychange", recheck);
    window.addEventListener("focus", recheck);
    return () => {
      window.clearInterval(id);
      document.removeEventListener("visibilitychange", recheck);
      window.removeEventListener("focus", recheck);
    };
  }, [watchingElsewhere, refreshCheckpoints]);

  const resolvePanelForRun = useCallback(
    (run: RunRecord): MergedPanelPayload => {
      if (run.panel.isCustom) {
        const found = customPanels.find((c) => c.id === run.panel.id);
        if (!found) {
          throw new Error(`Custom panel '${run.panel.label}' is no longer in local storage.`);
        }
        return buildCustomPanelPayload(found);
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
    const stop = new AbortController();
    if (job.kind !== "recall") currentJobRef.current = { runId: job.runId, runName: job.runName };
    if (job.kind === "new-run" || (job.kind === "resume" && !job.callCompleted)) {
      stopRef.current = stop;
      setPausable(true);
    }
    const onPaused = () => {
      notify(`Paused ${job.runName}. Resume it from the sidebar when you're ready.`);
      if (routeRef.current.kind === "running" && queueLenRef.current === 0) {
        navigateRoute({ kind: "checkpoint", runId: job.runId }, "replace");
      }
    };
    // Mirrors `pausedRun` inside this closure, so a cancel while paused gets its own message.
    let pausedNow: PausedState | null = null;
    const onPause = (p: PausedState | null) => {
      pausedNow = p;
      setPausedRun(p);
    };

    const finishNewRun = async (record: RunRecord, message?: string) => {
      const nextRuns = [record, ...runsRef.current.filter((r) => r.id !== record.id)];
      setRuns(nextRuns);
      await refreshStorage(nextRuns);
      const failed = record.failedSamples?.length ?? 0;
      notify(
        message ?? (failed > 0
          ? `${record.name} complete (${record.sampleNames.length} samples; ${failed} failed to download: ${record.failedSamples![0]!.error})`
          : `${record.name} complete (${record.sampleNames.length} samples)`)
      );
      if (routeRef.current.kind === "running" && queueLenRef.current === 0) {
        commitNav(
          { route: { kind: "run", runId: record.id }, runView: { ...DEFAULT_RUN_VIEW, tab: "processing" } },
          "replace"
        );
      }
    };

    void (async () => {
      try {
        if (job.kind === "resume" && job.callCompleted) {
          const outcome = await controller.callCompleted(job.runId, {
            signal: ac.signal,
            onProgress: (p) => setActiveRun(p),
          });
          if (outcome.status === "completed") await finishNewRun(outcome.record, calledCompletedMessage(outcome.record));
          else notify(`Discarded ${job.runName}: none of its finished samples' evidence was left on this device.`);
        } else if (job.kind === "resume") {
          const outcome = await controller.resume(
            job.runId,
            {
              signal: ac.signal,
              stopSignal: stop.signal,
              onProgress: (p) => setActiveRun(p),
              onPause,
              onWaiting: (w) => setWaitingRun(w ? { runName: job.runName } : null),
            },
            job.bindings
          );
          if (outcome.status === "completed") {
            await finishNewRun(outcome.record);
          } else if (outcome.status === "paused") {
            onPaused();
          } else {
            const first = outcome.unmet[0];
            const cp = checkpointsRef.current.find((c) => c.runId === job.runId)?.checkpoint;
            notify(
              first?.kind === "blocked" && cp
                ? `${job.runName}: Can't resume: ${blockedMessage(first.reason, cp)}`
                : `${job.runName} needs you to resume it: ${first ? requirementMessage(first) : "open it from the sidebar"}`
            );
            if (routeRef.current.kind === "running" && queueLenRef.current === 0) {
              navigateRoute({ kind: "checkpoint", runId: job.runId }, "replace");
            }
          }
        } else if (job.kind === "new-run") {
          const outcome = await controller.startNewRun(
            {
              runId: job.runId,
              runName: job.runName,
              pairs: job.pairs,
              panel: job.panel,
              prior: job.prior,
              sampleMeta: job.sampleMeta,
              sampleSheetSources: job.sampleSheetSources,
              options: job.options,
              localFolder: job.localFolder,
            },
            { signal: ac.signal, stopSignal: stop.signal, onProgress: (p) => setActiveRun(p), onPause }
          );
          if (outcome.status === "completed") await finishNewRun(outcome.record);
          else onPaused();
        } else {
          const targetRun = runsRef.current.find((r) => r.id === job.runId);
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
          setRuns((prev) => prev.map((r) => (r.id === updated.id ? updated : r)));
          await refreshStorage();
          notify(`Re-called ${updated.name} (${prior ? prior.name : "neutral prior"})`);
          if (routeRef.current.kind === "running" && queueLenRef.current === 0) {
            commitNav(
              { route: { kind: "run", runId: updated.id }, runView: { ...DEFAULT_RUN_VIEW, tab: "processing" } },
              "replace"
            );
          }
        }
      } catch (err) {
        if (isAbortError(err) && job.kind === "recall") {
          notify(`Cancelled ${job.runName}`);
        } else if (isAbortError(err)) {
          // Finished samples wait in a paused checkpoint for the choice; with none, nothing is asked.
          const choice = cancelChoicesRef.current.get(job.runId) ?? "discard";
          const completed = await controller.completedCount(job.runId).catch(() => 0);
          if (choice === "call-completed" && completed > 0) {
            setQueue((prev) => [
              {
                queueId: `call_${Date.now()}`,
                kind: "resume",
                runId: job.runId,
                runName: job.runName,
                sampleCount: completed,
                panelLabel: job.kind === "new-run" ? job.panel.selection.label : job.panelLabel,
                priorLabel: job.kind === "new-run" ? (job.prior ? job.prior.name : "No prior") : job.priorLabel,
                callCompleted: true,
              },
              ...prev,
            ]);
          } else {
            await controller.discard(job.runId).catch(() => {});
            await refreshStorage();
          }
          notify(
            pausedNow
              ? cancelledWhilePausedMessage({ runName: job.runName, paused: pausedNow, choice, completed })
              : cancelledMessage({ runName: job.runName, choice, completed })
          );
        } else {
          notify(err instanceof Error ? `${job.runName}: ${err.message}` : `${job.runName} failed`);
        }
      } finally {
        if (job.kind !== "recall") cancelChoicesRef.current.delete(job.runId);
        currentJobRef.current = null;
        setCancelPrompt(null);
        abortRef.current = null;
        stopRef.current = null;
        setPausable(false);
        setPausing(false);
        setPausedRun(null);
        setWaitingRun(null);
        runningRef.current = false;
        setActiveRun(null);
        setDrainTick((t) => t + 1);
        // A failed run keeps its checkpoint and now shows as interrupted.
        void refreshCheckpoints();
      }
    })();
  }, [queue, drainTick, priors, resolvePanelForRun, refreshStorage, refreshCheckpoints, notify, commitNav, navigateRoute, controller]);

  /** Cancel: asks first when the executing run has finished samples, otherwise cancels at once. */
  const handleCancelRun = useCallback(async () => {
    const current = currentJobRef.current;
    const completed = current ? await controller.completedCount(current.runId).catch(() => 0) : 0;
    if (current && completed > 0 && currentJobRef.current === current) setCancelPrompt({ runId: current.runId, completed });
    else abortRef.current?.abort();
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
          : j.kind === "resume"
          ? {
              queueId: j.queueId,
              kind: "new-run",
              runName: `${j.runName} (${j.callCompleted ? "call completed samples" : "resume"})`,
              sampleCount: j.sampleCount,
              panelLabel: j.panelLabel,
              priorLabel: j.priorLabel,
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
      notify(`Imported ${record.name} (${record.rowCount.toLocaleString()} alleles)`);
      return record;
    },
    [priors, notify, refreshStorage]
  );

  const handleBuildPriorFromRuns = useCallback(
    async (runIds: string[], customName?: string): Promise<PriorDbRecord> => {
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
      notify(`Built '${record.name}' (${record.rowCount.toLocaleString()} alleles from ${selected.length} run${selected.length === 1 ? "" : "s"})`);
      return record;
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
      notify(`Saved custom panel '${name}' (${norm.targetCount} loci)`);
      return record;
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
        runId: newRunId(),
        runName: s.runName,
        pairs: s.pairs,
        panel: s.panel,
        prior: s.prior,
        sampleMeta: s.sampleMeta,
        sampleSheetSources: s.sampleSheetSources,
        options: s.options,
        ...(s.localFolder ? { localFolder: s.localFolder } : {}),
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
        const negsChanged =
          run.options.contamination &&
          qc.negTotal !== (run.contamSummary?.negatives ?? 0);
        const notes: string[] = [];
        if (attached.hasDensities && run.hasEvidenceCache) notes.push("density priors");
        if (negsChanged && run.hasEvidenceCache) notes.push("negative-control cross-talk");
        notify(
          `Attached ${attached.matchedRows} rows` +
            (attached.conflicts > 0
              ? ` (${attached.conflicts} conflicting value${attached.conflicts === 1 ? "" : "s"} kept from existing metadata)`
              : "") +
            (notes.length > 0 ? ` — click Re-call to apply ${notes.join(" & ")}` : "")
        );
      } catch (err) {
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
      const roleLabel = role === "neg" ? "Negative Control" : role === "pos" ? "Positive Control" : "Clinical Sample";
      notify(`Set ${sample} as ${roleLabel}`);
    },
    [qcThresholds, notify]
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
      setQueue((prev) => prev.filter((j) => j.kind !== "recall" || j.runId !== runId));
      const nextRuns = runsRef.current.filter((r) => r.id !== runId);
      setRuns(nextRuns);
      if (route.kind === "run" && route.runId === runId) {
        navigateRoute(nextRuns[0] ? { kind: "run", runId: nextRuns[0].id } : { kind: "new-run" }, "replace");
      }
      await refreshStorage(nextRuns);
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
    notify(`Cleared ${(freed / (1024 * 1024)).toFixed(1)} MB of Pass-1 caches (call tables kept)`);
  }, [runs, notify, refreshStorage]);

  const handleSweepOrphans = useCallback(async () => {
    // Checkpointed runs aren't orphans: their evidence is what resume needs.
    const freed = await sweepOrphanedTwainStorage(
      runsRef.current.map((r) => r.id),
      priorsRef.current.map((p) => p.contentHash),
      await controller.checkpointRunIds()
    );
    await refreshStorage();
    notify(`Cleaned ${(freed / (1024 * 1024)).toFixed(1)} MB of orphaned scratch files`);
  }, [notify, refreshStorage, navigateRoute, controller]);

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

  /** Queues a checkpoint to continue in this tab (the controller verifies and plans it first). */
  const handleResumeCheckpoint = useCallback(
    (runId: string, bindings?: ResumeBindings) => {
      const cp = checkpoints.find((c) => c.runId === runId)?.checkpoint;
      if (cp?.job !== "new-run") return;
      setQueue((prev) =>
        prev.some((j) => j.kind === "resume" && j.runId === runId)
          ? prev
          : [
              ...prev,
              {
                queueId: `resume_${Date.now()}`,
                kind: "resume",
                runId,
                runName: cp.runName,
                sampleCount: cp.pairs.length,
                panelLabel: cp.panel.label,
                priorLabel: cp.prior ? cp.prior.name : "No prior",
                ...(bindings ? { bindings } : {}),
              },
            ]
      );
      navigateRoute({ kind: "running" });
    },
    [checkpoints, navigateRoute]
  );

  /** Cancel on a paused or interrupted card -> Call completed samples now: queued like a resume. */
  const handleCallCompletedCheckpoint = useCallback(
    (runId: string) => {
      const cp = checkpoints.find((c) => c.runId === runId)?.checkpoint;
      if (cp?.job !== "new-run") return;
      setQueue((prev) =>
        prev.some((j) => j.kind === "resume" && j.runId === runId)
          ? prev
          : [
              ...prev,
              {
                queueId: `call_${Date.now()}`,
                kind: "resume",
                runId,
                runName: cp.runName,
                sampleCount: Object.keys(cp.completed).length,
                panelLabel: cp.panel.label,
                priorLabel: cp.prior ? cp.prior.name : "No prior",
                callCompleted: true,
              },
            ]
      );
      navigateRoute({ kind: "running" });
    },
    [checkpoints, navigateRoute]
  );

  const handleRunImported = useCallback(
    async (run: RunRecord) => {
      setDriveImportOpen(false);
      const nextRuns = [run, ...runsRef.current];
      setRuns(nextRuns);
      navigateRoute({ kind: "run", runId: run.id });
      notify(
        run.hasEvidenceCache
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
  }, [notify, refreshStorage, navigateRoute]);

  const handleClearAllData = useCallback(async () => {
    await clearAllTwainOpfs();
    await clearAllTwainDb();
    setRuns([]);
    setPriors([]);
    setCustomPanels([]);
    setQueue([]);
    setCheckpoints([]);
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
    },
    [qcProfiles, notify]
  );

  const handleChangeQcThresholds = useCallback((patch: Partial<QcThresholds>) => {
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

  const selectedRun = route.kind === "run" ? runs.find((r) => r.id === route.runId) ?? null : null;
  // A checkpoint waiting to auto-resume is listed with the queue, not as interrupted.
  const sidebarCheckpoints = useMemo(() => {
    const resuming = new Set(queue.flatMap((j) => (j.kind === "resume" ? [j.runId] : [])));
    return resuming.size === 0 ? checkpoints : checkpoints.filter((c) => !resuming.has(c.runId));
  }, [checkpoints, queue]);
  const selectedCheckpoint =
    route.kind === "checkpoint" ? checkpoints.find((c) => c.runId === route.runId) ?? null : null;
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
              <div>
                <button type="button" className="btn danger sm" onClick={() => void handleCancelRun()}>
                  Cancel
                </button>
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
              onRenameRun={(id, name) => void handleRenameRun(id, name)}
              onRecordExport={(id, receipt) => void handleRecordExport(id, receipt)}
              onAttachPlateMap={(file) => void handleAttachPlateMap(selectedRun, file)}
              onUpdateSampleRole={(sample, role) => void handleUpdateSampleRole(selectedRun, sample, role)}
              onDeleteRun={(id) => void handleDeleteRun(id)}
              onNotify={notify}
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
            />
          )}
          {driveImportOpen && (
            <DriveImportDialog
              existingRuns={runs}
              onImported={(run) => void handleRunImported(run)}
              onOpenExisting={handleOpenImportedRun}
              onClose={() => setDriveImportOpen(false)}
            />
          )}
          </ViewErrorBoundary>
        </div>
      </main>

      {toastMsg && <div className="toast">{toastMsg}</div>}
    </div>
  );
}

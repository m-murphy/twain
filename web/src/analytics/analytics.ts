/**
 * Core usage analytics controller for twain-web.
 *
 * - Opt-out by default when `VITE_ANALYTICS_URL` is set at build time
 * - Respects Global Privacy Control and Do Not Track
 * - Queues sanitized records in localStorage while offline and flushes when online
 * - Keeps an in-memory transparency log so users can inspect exact JSON records
 */
import { useEffect, useState } from "react";
import { BUILD_INFO, isStandalonePwa } from "../lib/version";
import type { RunRecord } from "../types";
import {
  buildRunRecord,
  buildSessionRecord,
  buildVisitRecord,
  sanitizeAction,
  sanitizeErrorCode,
  sanitizeExportDestination,
  sanitizeExportKind,
  sanitizeView,
  summarizeCompletedRun,
  type RunUsageInput,
  type SessionUsageRecord,
  type UsageRecord,
} from "./payload";
import {
  MAX_BATCH_SIZE,
  clearQueuedRecords,
  enqueueRecords,
  readQueuedRecords,
  writeQueuedRecords,
} from "./queue";
import {
  computeUsageStatus,
  parseAnalyticsDestination,
  readNoticeDismissed,
  readOptOut,
  writeEnabled,
  writeNoticeDismissed,
  type PreferenceStorage,
  type PrivacySignals,
  type UsageStatus,
} from "./status";
import {
  sendViaBeacon,
  sendViaFetch,
  type BeaconSender,
  type FetchSender,
} from "./transport";
import type {
  RunUsageKind,
  UsageAction,
  UsageErrorCode,
  UsageExportDestination,
  UsageExportKind,
  UsageView,
} from "./vocabulary";

export interface TransparencyEntry {
  readonly id: number;
  readonly delivery: "sent" | "queued" | "suppressed";
  readonly record: UsageRecord;
}

export interface UsageEnvironment {
  readonly destinationUrl: string | undefined;
  readonly appVersion: string;
  readonly engineVersion: string;
  readonly storage: PreferenceStorage | undefined;
  readonly getPrivacySignals: () => PrivacySignals | undefined;
  readonly isOnline: () => boolean;
  readonly isStandalone: () => boolean;
  readonly now: () => number;
  readonly sendBeacon: BeaconSender | undefined;
  readonly fetchFn: FetchSender | undefined;
  readonly addListener?: (
    target: "window" | "document",
    event: string,
    handler: () => void,
  ) => () => void;
}

const MAX_LOG_ENTRIES = 40;

interface SessionAccumulator {
  startedAt: number;
  dirty: boolean;
  views: Set<UsageView>;
  exports: Set<UsageExportKind>;
  exportDestinations: Set<UsageExportDestination>;
  actions: Set<UsageAction>;
  errors: Set<UsageErrorCode>;
  exportCount: number;
}

function createAccumulator(nowMs: number): SessionAccumulator {
  return {
    startedAt: nowMs,
    dirty: false,
    views: new Set(),
    exports: new Set(),
    exportDestinations: new Set(),
    actions: new Set(),
    errors: new Set(),
    exportCount: 0,
  };
}

export class UsageAnalytics {
  private readonly env: UsageEnvironment;
  private readonly destination: ReturnType<typeof parseAnalyticsDestination>;
  private readonly listeners = new Set<() => void>();
  private readonly cleanups: Array<() => void> = [];
  private session: SessionAccumulator;
  private log: TransparencyEntry[] = [];
  private nextEntryId = 1;
  private initialized = false;
  private flushingQueue = false;
  private noticeDismissed: boolean;
  private optedOut: boolean;

  constructor(env: UsageEnvironment) {
    this.env = env;
    this.destination = parseAnalyticsDestination(env.destinationUrl);
    this.optedOut = readOptOut(env.storage);
    this.noticeDismissed = readNoticeDismissed(env.storage);
    this.session = createAccumulator(env.now());
  }

  getStatus(): UsageStatus {
    return computeUsageStatus({
      destination: this.destination,
      signals: this.env.getPrivacySignals(),
      optedOut: this.optedOut,
    });
  }

  shouldShowNotice(): boolean {
    return this.getStatus().state === "on" && !this.noticeDismissed;
  }

  dismissNotice(): void {
    this.noticeDismissed = true;
    writeNoticeDismissed(this.env.storage);
    this.emit();
  }

  setEnabled(enabled: boolean): void {
    this.optedOut = !enabled;
    writeEnabled(this.env.storage, enabled);
    if (!enabled) {
      this.noticeDismissed = true;
      writeNoticeDismissed(this.env.storage);
      clearQueuedRecords(this.env.storage);
    } else if (this.getStatus().state === "on" && this.env.isOnline()) {
      void this.flushQueue();
    }
    this.emit();
  }

  getQueuedCount(): number {
    return readQueuedRecords(this.env.storage).length;
  }

  getQueuedRecords(): readonly UsageRecord[] {
    return readQueuedRecords(this.env.storage);
  }

  getTransparencyLog(): readonly TransparencyEntry[] {
    return this.log;
  }

  previewCurrentSession(): SessionUsageRecord {
    const durationSec = Math.max(0, (this.env.now() - this.session.startedAt) / 1000);
    return buildSessionRecord({
      app: this.env.appVersion,
      engine: this.env.engineVersion,
      views: [...this.session.views],
      exports: [...this.session.exports],
      exportDestinations: [...this.session.exportDestinations],
      actions: [...this.session.actions],
      errors: [...this.session.errors],
      durationSec,
      exportCount: this.session.exportCount,
    });
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(): void {
    for (const listener of this.listeners) {
      try {
        listener();
      } catch {
        // Never break caller state updates.
      }
    }
  }

  private appendLog(record: UsageRecord, delivery: TransparencyEntry["delivery"]): void {
    const entry: TransparencyEntry = {
      id: this.nextEntryId++,
      delivery,
      record,
    };
    this.log = [entry, ...this.log].slice(0, MAX_LOG_ENTRIES);
    this.emit();
  }

  init(): void {
    if (this.initialized) return;
    this.initialized = true;

    const status = this.getStatus();
    if (status.state === "off") {
      // Clear any leftover offline records if GPC/DNT or opt-out is now active.
      if (status.reason !== "not-configured") {
        clearQueuedRecords(this.env.storage);
      }
    }

    const visit = buildVisitRecord({
      app: this.env.appVersion,
      engine: this.env.engineVersion,
      displayMode: this.env.isStandalone() ? "standalone" : "browser",
      online: this.env.isOnline(),
    });
    void this.dispatch(visit);

    if (status.state === "on" && this.env.isOnline()) {
      void this.flushQueue();
    }

    if (this.env.addListener) {
      this.cleanups.push(
        this.env.addListener("window", "online", () => {
          void this.flushQueue();
        }),
      );
      this.cleanups.push(
        this.env.addListener("document", "visibilitychange", () => {
          if (typeof document !== "undefined" && document.visibilityState === "hidden") {
            this.flushSession({ preferBeacon: true });
          }
        }),
      );
      this.cleanups.push(
        this.env.addListener("window", "pagehide", () => {
          this.flushSession({ preferBeacon: true });
        }),
      );
    }
  }

  destroy(): void {
    for (const cleanup of this.cleanups.splice(0)) {
      cleanup();
    }
    this.initialized = false;
  }

  private async dispatch(record: UsageRecord): Promise<void> {
    const status = this.getStatus();
    if (status.state !== "on") {
      this.appendLog(record, "suppressed");
      return;
    }

    if (!this.env.isOnline()) {
      enqueueRecords(this.env.storage, [record]);
      this.appendLog(record, "queued");
      return;
    }

    const outcome = await sendViaFetch({
      url: status.url,
      records: [record],
      fetchFn: this.env.fetchFn,
    });

    if (outcome === "sent") {
      this.appendLog(record, "sent");
      // Opportunistically drain any earlier offline records while network works.
      if (this.getQueuedCount() > 0) {
        void this.flushQueue();
      }
    } else if (outcome === "retry") {
      enqueueRecords(this.env.storage, [record]);
      this.appendLog(record, "queued");
    } else {
      // Dropped due to 4xx schema/client mismatch.
      this.appendLog(record, "suppressed");
    }
  }

  async flushQueue(): Promise<void> {
    if (this.flushingQueue) return;
    const status = this.getStatus();
    if (status.state !== "on" || !this.env.isOnline()) return;

    const queued = readQueuedRecords(this.env.storage);
    if (queued.length === 0) return;

    this.flushingQueue = true;
    try {
      let remaining = [...queued];
      while (remaining.length > 0 && this.getStatus().state === "on" && this.env.isOnline()) {
        const batch = remaining.slice(0, MAX_BATCH_SIZE);
        const outcome = await sendViaFetch({
          url: status.url,
          records: batch,
          fetchFn: this.env.fetchFn,
        });
        if (outcome === "retry") {
          break;
        }
        remaining = remaining.slice(batch.length);
        writeQueuedRecords(this.env.storage, remaining);
        if (outcome === "sent") {
          for (const rec of batch) {
            this.appendLog(rec, "sent");
          }
        }
      }
    } finally {
      this.flushingQueue = false;
      this.emit();
    }
  }

  recordView(view: unknown): void {
    try {
      const valid = sanitizeView(view);
      if (!valid) return;
      this.session.views.add(valid);
      this.session.dirty = true;
      this.emit();
    } catch {
      // Never break UI navigation.
    }
  }

  recordExport(kind: unknown, destination: unknown = "download"): void {
    try {
      const validKind = sanitizeExportKind(kind);
      const validDest = sanitizeExportDestination(destination);
      if (!validKind) return;
      this.session.exports.add(validKind);
      if (validDest) this.session.exportDestinations.add(validDest);
      this.session.exportCount += 1;
      this.session.dirty = true;
      this.emit();
    } catch {
      // Never break exports.
    }
  }

  recordAction(action: unknown): void {
    try {
      const valid = sanitizeAction(action);
      if (!valid) return;
      this.session.actions.add(valid);
      this.session.dirty = true;
      this.emit();
    } catch {
      // Never break UI actions.
    }
  }

  recordError(code: unknown): void {
    try {
      const valid = sanitizeErrorCode(code);
      this.session.errors.add(valid);
      this.session.dirty = true;
      this.emit();
    } catch {
      // Never break error handling.
    }
  }

  recordCompletedRun(run: RunRecord, runKind: RunUsageKind): void {
    try {
      const record = summarizeCompletedRun(
        run,
        runKind,
        this.env.appVersion,
        this.env.engineVersion,
      );
      void this.dispatch(record);
    } catch {
      // Never break run completion.
    }
  }

  recordRunEvent(input: Omit<RunUsageInput, "app" | "engine">): void {
    try {
      const record = buildRunRecord({
        ...input,
        app: this.env.appVersion,
        engine: this.env.engineVersion,
      });
      void this.dispatch(record);
    } catch {
      // Never break run reporting.
    }
  }

  flushSession(options: { preferBeacon?: boolean } = {}): void {
    try {
      if (!this.session.dirty) return;
      const record = this.previewCurrentSession();
      // Reset immediately so long-lived tabs don't double-report earlier activity.
      this.session = createAccumulator(this.env.now());

      const status = this.getStatus();
      if (status.state !== "on") {
        this.appendLog(record, "suppressed");
        return;
      }

      if (!this.env.isOnline()) {
        enqueueRecords(this.env.storage, [record]);
        this.appendLog(record, "queued");
        return;
      }

      if (options.preferBeacon) {
        const queued = readQueuedRecords(this.env.storage);
        const batch = [...queued.slice(0, MAX_BATCH_SIZE - 1), record];
        const sent = sendViaBeacon({
          url: status.url,
          records: batch,
          sendBeacon: this.env.sendBeacon,
        });
        if (sent) {
          if (queued.length > 0) {
            writeQueuedRecords(this.env.storage, queued.slice(batch.length - 1));
          }
          this.appendLog(record, "sent");
          return;
        }
        // Beacon refused or unavailable — save to queue so next load flushes it.
        enqueueRecords(this.env.storage, [record]);
        this.appendLog(record, "queued");
        return;
      }

      void this.dispatch(record);
    } catch {
      // Never throw on unload.
    }
  }
}

function getBrowserStorage(): PreferenceStorage | undefined {
  try {
    if (typeof window === "undefined") return undefined;
    return window.localStorage;
  } catch {
    return undefined;
  }
}

function createBrowserEnvironment(): UsageEnvironment {
  return {
    destinationUrl: import.meta.env.VITE_ANALYTICS_URL,
    appVersion: BUILD_INFO.appVersion,
    engineVersion: BUILD_INFO.engineVersion,
    storage: getBrowserStorage(),
    getPrivacySignals: () => {
      if (typeof navigator === "undefined") return undefined;
      const nav = navigator as Navigator & { globalPrivacyControl?: unknown };
      return {
        globalPrivacyControl: nav.globalPrivacyControl,
        doNotTrack: nav.doNotTrack ?? (typeof window !== "undefined" ? (window as Window & { doNotTrack?: unknown }).doNotTrack : undefined),
      };
    },
    isOnline: () => (typeof navigator !== "undefined" ? navigator.onLine : true),
    isStandalone: () => isStandalonePwa(),
    now: () => Date.now(),
    sendBeacon:
      typeof navigator !== "undefined" && typeof navigator.sendBeacon === "function"
        ? navigator.sendBeacon.bind(navigator)
        : undefined,
    fetchFn: typeof fetch === "function" ? fetch.bind(globalThis) : undefined,
    addListener: (target, event, handler) => {
      const obj = target === "window" ? (typeof window !== "undefined" ? window : null) : (typeof document !== "undefined" ? document : null);
      if (!obj) return () => {};
      obj.addEventListener(event, handler);
      return () => obj.removeEventListener(event, handler);
    },
  };
}

export const usageAnalytics = new UsageAnalytics(createBrowserEnvironment());

export function useUsageStatus(): UsageStatus {
  const [status, setStatus] = useState<UsageStatus>(() => usageAnalytics.getStatus());
  useEffect(() => {
    setStatus(usageAnalytics.getStatus());
    return usageAnalytics.subscribe(() => setStatus(usageAnalytics.getStatus()));
  }, []);
  return status;
}

export function useUsageNotice(): {
  showNotice: boolean;
  dismiss: () => void;
  optOut: () => void;
} {
  const [showNotice, setShowNotice] = useState<boolean>(() => usageAnalytics.shouldShowNotice());
  useEffect(() => {
    setShowNotice(usageAnalytics.shouldShowNotice());
    return usageAnalytics.subscribe(() => setShowNotice(usageAnalytics.shouldShowNotice()));
  }, []);
  return {
    showNotice,
    dismiss: () => usageAnalytics.dismissNotice(),
    optOut: () => usageAnalytics.setEnabled(false),
  };
}

export function useUsageTransparency(): {
  status: UsageStatus;
  entries: readonly TransparencyEntry[];
  queuedCount: number;
  queuedRecords: readonly UsageRecord[];
  currentSession: SessionUsageRecord;
  setEnabled: (enabled: boolean) => void;
  flushNow: () => void;
} {
  const [, setTick] = useState(0);
  useEffect(() => {
    return usageAnalytics.subscribe(() => setTick((t) => t + 1));
  }, []);
  return {
    status: usageAnalytics.getStatus(),
    entries: usageAnalytics.getTransparencyLog(),
    queuedCount: usageAnalytics.getQueuedCount(),
    queuedRecords: usageAnalytics.getQueuedRecords(),
    currentSession: usageAnalytics.previewCurrentSession(),
    setEnabled: (enabled: boolean) => usageAnalytics.setEnabled(enabled),
    flushNow: () => void usageAnalytics.flushQueue(),
  };
}

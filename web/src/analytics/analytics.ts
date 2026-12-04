/**
 * Core usage analytics controller for twain-web.
 *
 * - Opt-out by default when `VITE_ANALYTICS_URL` is set at build time
 * - Respects Global Privacy Control and Do Not Track
 * - Queues sanitized records in localStorage while offline and flushes when online
 * - Serializes queue drains across tabs with Web Locks (when available) and
 *   uses per-item queue IDs so concurrent enqueues or opt-outs are never clobbered
 * - Tracks visible foreground duration (pausing while tab is hidden)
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
  QUEUE_STORAGE_KEY,
  clearQueuedRecords,
  enqueueRecords,
  readQueuedItems,
  readQueuedRecords,
  recordQueuedFailures,
  removeQueuedByIds,
  sliceNextBatch,
} from "./queue";
import {
  NOTICE_DISMISSED_KEY,
  PREFERENCE_KEY,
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
  sendOnUnload,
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

export type QueueLockRunner = <T>(
  name: string,
  fn: () => Promise<T>,
) => Promise<T | undefined>;

export interface UsageEnvironment {
  readonly destinationUrl: string | undefined;
  readonly appVersion: string;
  readonly engineVersion: string;
  readonly storage: PreferenceStorage | undefined;
  readonly getPrivacySignals: () => PrivacySignals | undefined;
  readonly isOnline: () => boolean;
  readonly isVisible?: () => boolean;
  readonly isStandalone: () => boolean;
  readonly now: () => number;
  readonly sendBeacon: BeaconSender | undefined;
  readonly fetchFn: FetchSender | undefined;
  readonly withLock?: QueueLockRunner;
  readonly addListener?: (
    target: "window" | "document",
    event: string,
    handler: (ev?: unknown) => void,
  ) => () => void;
}

const MAX_LOG_ENTRIES = 40;
const QUEUE_LOCK_NAME = "twain-usage-queue";

interface SessionAccumulator {
  activeMs: number;
  visibleSince: number | null;
  dirty: boolean;
  views: Set<UsageView>;
  exports: Set<UsageExportKind>;
  exportDestinations: Set<UsageExportDestination>;
  actions: Set<UsageAction>;
  errors: Set<UsageErrorCode>;
  exportCount: number;
}

function createAccumulator(nowMs: number, visible: boolean): SessionAccumulator {
  return {
    activeMs: 0,
    visibleSince: visible ? nowMs : null,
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
    this.session = createAccumulator(env.now(), this.isDocumentVisible());
  }

  private isDocumentVisible(): boolean {
    if (this.env.isVisible) return this.env.isVisible();
    if (typeof document !== "undefined") return document.visibilityState !== "hidden";
    return true;
  }

  private pauseForegroundTimer(): void {
    if (this.session.visibleSince !== null) {
      this.session.activeMs += Math.max(0, this.env.now() - this.session.visibleSince);
      this.session.visibleSince = null;
    }
  }

  private resumeForegroundTimer(): void {
    if (this.session.visibleSince === null) {
      this.session.visibleSince = this.env.now();
    }
  }

  private currentActiveSec(): number {
    const running =
      this.session.visibleSince !== null
        ? Math.max(0, this.env.now() - this.session.visibleSince)
        : 0;
    return (this.session.activeMs + running) / 1000;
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

  /** Clears queued offline records without changing the user's opt-out preference. */
  clearOfflineQueue(): void {
    clearQueuedRecords(this.env.storage);
    this.emit();
  }

  getQueuedCount(): number {
    return readQueuedItems(this.env.storage).length;
  }

  getQueuedRecords(): readonly UsageRecord[] {
    return readQueuedRecords(this.env.storage);
  }

  getTransparencyLog(): readonly TransparencyEntry[] {
    return this.log;
  }

  previewCurrentSession(): SessionUsageRecord {
    return buildSessionRecord({
      app: this.env.appVersion,
      engine: this.env.engineVersion,
      views: [...this.session.views],
      exports: [...this.session.exports],
      exportDestinations: [...this.session.exportDestinations],
      actions: [...this.session.actions],
      errors: [...this.session.errors],
      durationSec: this.currentActiveSec(),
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
    if (status.state === "off" && status.reason !== "not-configured") {
      clearQueuedRecords(this.env.storage);
    }

    const visit = buildVisitRecord({
      app: this.env.appVersion,
      engine: this.env.engineVersion,
      displayMode: this.env.isStandalone() ? "standalone" : "browser",
      online: this.env.isOnline(),
    });
    // dispatch() drains any pre-existing offline queue once the visit succeeds.
    void this.dispatch(visit);

    if (this.env.addListener) {
      this.cleanups.push(
        this.env.addListener("window", "online", () => {
          this.emit();
          void this.flushQueue();
        }),
      );
      this.cleanups.push(
        this.env.addListener("window", "offline", () => {
          this.emit();
        }),
      );
      this.cleanups.push(
        this.env.addListener("window", "storage", (ev) => {
          const key = (ev as { key?: string | null } | undefined)?.key;
          if (
            key === null ||
            key === undefined ||
            key === PREFERENCE_KEY ||
            key === NOTICE_DISMISSED_KEY ||
            key === QUEUE_STORAGE_KEY
          ) {
            this.optedOut = readOptOut(this.env.storage);
            this.noticeDismissed = readNoticeDismissed(this.env.storage);
            this.emit();
          }
        }),
      );
      this.cleanups.push(
        this.env.addListener("document", "visibilitychange", () => {
          if (this.isDocumentVisible()) {
            this.resumeForegroundTimer();
          } else {
            this.pauseForegroundTimer();
            this.flushSession({ preferUnload: true });
          }
        }),
      );
      this.cleanups.push(
        this.env.addListener("window", "pagehide", () => {
          this.pauseForegroundTimer();
          this.flushSession({ preferUnload: true });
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

    // Re-check status after await: if the user opted out while in flight, do not re-queue.
    if (this.getStatus().state !== "on") {
      this.appendLog(record, outcome === "sent" ? "sent" : "suppressed");
      return;
    }

    if (outcome === "sent") {
      this.appendLog(record, "sent");
      if (this.getQueuedCount() > 0) {
        void this.flushQueue();
      }
    } else if (outcome === "retry") {
      enqueueRecords(this.env.storage, [record]);
      this.appendLog(record, "queued");
    } else {
      this.appendLog(record, "suppressed");
    }
  }

  private async runDrainLoop(): Promise<void> {
    if (this.flushingQueue) return;
    const status = this.getStatus();
    if (status.state !== "on" || !this.env.isOnline()) return;

    this.flushingQueue = true;
    try {
      while (this.getStatus().state === "on" && this.env.isOnline()) {
        const items = readQueuedItems(this.env.storage);
        if (items.length === 0) break;
        const batch = sliceNextBatch(items);
        if (batch.length === 0) break;
        const batchIds = new Set(batch.map((item) => item.id));

        const outcome = await sendViaFetch({
          url: status.url,
          records: batch.map((item) => item.record),
          fetchFn: this.env.fetchFn,
        });

        // If user opted out while request was in flight, ensure queue stays cleared.
        if (this.getStatus().state !== "on") {
          clearQueuedRecords(this.env.storage);
          break;
        }

        if (outcome === "retry") {
          recordQueuedFailures(this.env.storage, batchIds);
          break;
        }

        removeQueuedByIds(this.env.storage, batchIds);
        if (outcome === "sent") {
          for (const item of batch) {
            this.appendLog(item.record, "sent");
          }
        }
      }
    } finally {
      this.flushingQueue = false;
      this.emit();
    }
  }

  async flushQueue(): Promise<void> {
    if (this.flushingQueue) return;
    if (this.getStatus().state !== "on" || !this.env.isOnline()) return;
    if (this.getQueuedCount() === 0) return;

    if (this.env.withLock) {
      await this.env.withLock(QUEUE_LOCK_NAME, () => this.runDrainLoop());
      return;
    }
    await this.runDrainLoop();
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

  recordCompletedRun(
    run: RunRecord,
    runKind: RunUsageKind,
    elapsedSecOverride?: number,
  ): void {
    try {
      const record = summarizeCompletedRun(
        run,
        runKind,
        this.env.appVersion,
        this.env.engineVersion,
        elapsedSecOverride,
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

  flushSession(options: { preferUnload?: boolean; preferBeacon?: boolean } = {}): void {
    try {
      if (!this.session.dirty) return;
      const record = this.previewCurrentSession();
      // Reset accumulator immediately; if currently hidden, timer stays paused until visible again.
      this.session = createAccumulator(this.env.now(), this.isDocumentVisible());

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

      if (options.preferUnload || options.preferBeacon) {
        // Never dequeue offline records on an unconfirmed unload send; send only this session record.
        const sent = sendOnUnload({
          url: status.url,
          record,
          fetchFn: this.env.fetchFn,
          sendBeacon: this.env.sendBeacon,
        });
        if (sent) {
          this.appendLog(record, "sent");
          return;
        }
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

function createBrowserLockRunner(): QueueLockRunner | undefined {
  if (
    typeof navigator === "undefined" ||
    !("locks" in navigator) ||
    typeof navigator.locks?.request !== "function"
  ) {
    return undefined;
  }
  return async <T>(name: string, fn: () => Promise<T>): Promise<T | undefined> =>
    navigator.locks.request(name, { ifAvailable: true }, async (lock) => {
      if (!lock) return undefined;
      return fn();
    });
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
        doNotTrack:
          nav.doNotTrack ??
          (typeof window !== "undefined"
            ? (window as Window & { doNotTrack?: unknown }).doNotTrack
            : undefined),
      };
    },
    isOnline: () => (typeof navigator !== "undefined" ? navigator.onLine : true),
    isVisible: () => (typeof document !== "undefined" ? document.visibilityState !== "hidden" : true),
    isStandalone: () => isStandalonePwa(),
    now: () => Date.now(),
    sendBeacon:
      typeof navigator !== "undefined" && typeof navigator.sendBeacon === "function"
        ? navigator.sendBeacon.bind(navigator)
        : undefined,
    fetchFn: typeof fetch === "function" ? fetch.bind(globalThis) : undefined,
    withLock: createBrowserLockRunner(),
    addListener: (target, event, handler) => {
      const obj =
        target === "window"
          ? typeof window !== "undefined"
            ? window
            : null
          : typeof document !== "undefined"
            ? document
            : null;
      if (!obj) return () => {};
      obj.addEventListener(event, handler as EventListener);
      return () => obj.removeEventListener(event, handler as EventListener);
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
  online: boolean;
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
    online: typeof navigator !== "undefined" ? navigator.onLine : true,
    entries: usageAnalytics.getTransparencyLog(),
    queuedCount: usageAnalytics.getQueuedCount(),
    queuedRecords: usageAnalytics.getQueuedRecords(),
    currentSession: usageAnalytics.previewCurrentSession(),
    setEnabled: (enabled: boolean) => usageAnalytics.setEnabled(enabled),
    flushNow: () => void usageAnalytics.flushQueue(),
  };
}

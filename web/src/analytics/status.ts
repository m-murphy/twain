/**
 * Opt-out usage status evaluation for twain-web.
 *
 * Sending is active by default when the build configures `VITE_ANALYTICS_URL`,
 * unless the browser sends Global Privacy Control or Do Not Track, or the user
 * opts out in localStorage.
 */

export type UsageOffReason =
  | "not-configured"
  | "invalid-destination"
  | "global-privacy-control"
  | "do-not-track"
  | "opted-out";

export type UsageStatus =
  | { readonly state: "on"; readonly destination: string; readonly url: string }
  | {
      readonly state: "off";
      readonly reason: UsageOffReason;
      readonly destination: string | null;
      readonly url: string | null;
    };

export const PREFERENCE_KEY = "twain:usage-analytics";
export const NOTICE_DISMISSED_KEY = "twain:usage-notice-dismissed";

export type PreferenceStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

export interface PrivacySignals {
  readonly globalPrivacyControl?: unknown;
  readonly doNotTrack?: unknown;
}

export function parseAnalyticsDestination(
  raw: string | undefined,
): { readonly url: string; readonly origin: string } | "invalid" | null {
  if (raw === undefined || raw.trim() === "") return null;
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return "invalid";
  }
  const local = url.hostname === "localhost" || url.hostname === "127.0.0.1";
  if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) return "invalid";
  if (url.username !== "" || url.password !== "") return "invalid";
  return { url: url.href, origin: url.origin };
}

export function readOptOut(storage: PreferenceStorage | undefined): boolean {
  try {
    return storage?.getItem(PREFERENCE_KEY) === "off";
  } catch {
    return false;
  }
}

export function writeEnabled(storage: PreferenceStorage | undefined, enabled: boolean): void {
  try {
    if (enabled) {
      storage?.setItem(PREFERENCE_KEY, "on");
    } else {
      storage?.setItem(PREFERENCE_KEY, "off");
    }
  } catch {
    // Storage may be full or unavailable.
  }
}

export function readNoticeDismissed(storage: PreferenceStorage | undefined): boolean {
  try {
    return storage?.getItem(NOTICE_DISMISSED_KEY) === "1";
  } catch {
    return false;
  }
}

export function writeNoticeDismissed(storage: PreferenceStorage | undefined): void {
  try {
    storage?.setItem(NOTICE_DISMISSED_KEY, "1");
  } catch {
    // Ignore storage errors.
  }
}

export function computeUsageStatus(options: {
  readonly destination: ReturnType<typeof parseAnalyticsDestination>;
  readonly signals: PrivacySignals | undefined;
  readonly optedOut: boolean;
}): UsageStatus {
  const { destination, signals, optedOut } = options;
  if (destination === null) {
    return { state: "off", reason: "not-configured", destination: null, url: null };
  }
  if (destination === "invalid") {
    return { state: "off", reason: "invalid-destination", destination: null, url: null };
  }
  if (signals?.globalPrivacyControl === true) {
    return { state: "off", reason: "global-privacy-control", destination: destination.origin, url: destination.url };
  }
  const dnt = signals?.doNotTrack;
  if (dnt === "1" || dnt === "yes") {
    return { state: "off", reason: "do-not-track", destination: destination.origin, url: destination.url };
  }
  if (optedOut) {
    return { state: "off", reason: "opted-out", destination: destination.origin, url: destination.url };
  }
  return { state: "on", destination: destination.origin, url: destination.url };
}

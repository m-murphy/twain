export interface BuildInfo {
  appVersion: string;
  engineVersion: string;
  commit: string;
  shortCommit: string;
  commitDate: string;
  buildTime: string;
  dirty: boolean;
  repoUrl: string;
}

export interface AppUpdateState {
  offlineReady: boolean;
  swActive: boolean;
  swWaiting: boolean;
  remoteBuild: BuildInfo | null;
  updateAvailable: boolean;
  checking: boolean;
  lastCheckedAt: number | null;
  checkError: string | null;
  online: boolean;
  standalone: boolean;
}

const FALLBACK_BUILD: BuildInfo = {
  appVersion: "0.1.0",
  engineVersion: "0.1.0",
  commit: "unknown",
  shortCommit: "dev",
  commitDate: "",
  buildTime: "",
  dirty: false,
  repoUrl: "https://github.com/m-murphy/twain",
};

export const BUILD_INFO: BuildInfo =
  typeof __TWAIN_BUILD__ !== "undefined" ? __TWAIN_BUILD__ : FALLBACK_BUILD;

export function hasRealCommit(info: Pick<BuildInfo, "commit">): boolean {
  return Boolean(info.commit) && info.commit !== "unknown" && info.commit !== "dev";
}

export function formatBuildTag(info: BuildInfo): string {
  const sha = info.shortCommit || (hasRealCommit(info) ? info.commit.slice(0, 7) : "dev");
  return `v${info.appVersion} · ${sha}${info.dirty ? "*" : ""}`;
}

export function formatBuildTimestamp(iso: string): string {
  if (!iso) return "—";
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return iso;
  try {
    return new Intl.DateTimeFormat(undefined, {
      year: "numeric",
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    }).format(new Date(ts));
  } catch {
    return iso;
  }
}

export function isRemoteBuildNewer(local: BuildInfo, remote: BuildInfo): boolean {
  const localTs = Date.parse(local.buildTime);
  const remoteTs = Date.parse(remote.buildTime);
  const bothHaveTimes = Number.isFinite(localTs) && Number.isFinite(remoteTs);

  if (hasRealCommit(local) && hasRealCommit(remote) && local.commit !== remote.commit) {
    // Avoid flagging an older remote deploy when running a strictly newer local build
    if (bothHaveTimes && remoteTs < localTs - 60_000) {
      return false;
    }
    return true;
  }

  if (remote.appVersion !== local.appVersion || remote.engineVersion !== local.engineVersion) {
    if (bothHaveTimes && remoteTs < localTs - 60_000) {
      return false;
    }
    return true;
  }

  if (bothHaveTimes && remoteTs > localTs + 5_000) {
    return true;
  }

  return false;
}

function isBuildInfo(x: unknown): x is BuildInfo {
  if (!x || typeof x !== "object") return false;
  const o = x as Record<string, unknown>;
  return (
    typeof o.appVersion === "string" &&
    typeof o.engineVersion === "string" &&
    typeof o.commit === "string" &&
    typeof o.shortCommit === "string" &&
    typeof o.buildTime === "string"
  );
}

export async function fetchRemoteBuildInfo(signal?: AbortSignal): Promise<BuildInfo | null> {
  const url = `${import.meta.env?.BASE_URL ?? "/"}version.json?t=${Date.now()}`;
  const res = await fetch(url, {
    cache: "no-store",
    headers: { "cache-control": "no-cache" },
    signal,
  });
  if (!res.ok) return null;
  const data: unknown = await res.json();
  return isBuildInfo(data) ? data : null;
}

export function isStandalonePwa(): boolean {
  if (typeof window === "undefined") return false;
  try {
    if (window.matchMedia?.("(display-mode: standalone)").matches) return true;
    const nav = navigator as Navigator & { standalone?: boolean };
    if (nav.standalone === true) return true;
  } catch {
    // ignore
  }
  return false;
}

export function commitUrl(info: BuildInfo): string | null {
  if (!info.repoUrl || !hasRealCommit(info)) return null;
  return `${info.repoUrl}/commit/${info.commit}`;
}

export function compareUrl(from: BuildInfo, to: BuildInfo): string | null {
  if (!from.repoUrl || !hasRealCommit(from) || !hasRealCommit(to) || from.commit === to.commit) {
    return null;
  }
  return `${from.repoUrl}/compare/${from.shortCommit}...${to.shortCommit}`;
}

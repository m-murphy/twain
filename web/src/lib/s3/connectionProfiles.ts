/**
 * S3 connection profiles: the non-secret half of an S3 connection (provider, bucket, region,
 * endpoint or account, addressing, last prefix), persisted in localStorage so reconnecting needs
 * only the keys. Credentials live in `credentialSession` and never pass through this module.
 *
 * A profile's `id` is the `connectionId` shared with the credential session and stamped on `s3`
 * descriptors. It is derived from the connection itself, so reconnecting to the same bucket with
 * fresh keys revives descriptors staged earlier.
 */
import { isRecord } from "../cloud/records";
import { containsSecret, isUrlWithQuery } from "../secrets";
import { requestTarget, resolveConnection, type S3Connection, type S3ProviderId } from "./providers";

export type S3Addressing = "virtual" | "path";

export interface S3ConnectionProfile {
  /** The `connectionId`. */
  id: string;
  connection: S3Connection;
  addressing: S3Addressing;
  /** Last browsed prefix ("" for the bucket root). */
  lastPrefix: string;
  /** Epoch ms of the last save. */
  updatedAt: number;
}

export interface ConnectionDescription {
  /** `host[:port]` of the service endpoint (without a virtual-hosted bucket label). */
  endpointHost: string;
  addressing: S3Addressing;
  /** Signing region (`auto` for R2 and GCS). */
  region: string;
}

export const PROFILES_STORAGE_KEY = "twain_s3_connection_profiles_v1";
const MAX_PROFILES = 20;
const PROVIDERS: readonly S3ProviderId[] = ["aws", "r2", "gcs", "minio", "custom"];

export function isS3ProviderId(v: unknown): v is S3ProviderId {
  return PROVIDERS.some((p) => p === v);
}

/** Keeps only the fields the provider uses, trimmed. Never copies unknown (possibly secret) fields. */
export function normalizeConnection(conn: S3Connection): S3Connection {
  const out: S3Connection = { provider: conn.provider, bucket: conn.bucket.trim() };
  const region = conn.region?.trim();
  switch (conn.provider) {
    case "aws":
      if (region) out.region = region;
      break;
    case "r2":
      if (conn.accountId?.trim()) out.accountId = conn.accountId.trim();
      break;
    case "gcs":
      break;
    case "minio":
    case "custom":
      if (region) out.region = region;
      if (conn.endpoint?.trim()) out.endpoint = normalizeEndpoint(conn.endpoint);
      break;
  }
  return out;
}

function normalizeEndpoint(endpoint: string): string {
  const trimmed = endpoint.trim();
  try {
    const url = new URL(trimmed);
    return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
  } catch {
    return trimmed;
  }
}

/** Stable, secret-free id for a connection (FNV-1a over its normalized fields). */
export function connectionIdFor(conn: S3Connection): string {
  const n = normalizeConnection(conn);
  const canonical = [n.provider, n.bucket, n.region ?? "", n.endpoint ?? "", n.accountId ?? ""].join("\n");
  return `s3c_${fnv1a(canonical, 0x811c9dc5)}${fnv1a(canonical, 0x050c5d1f)}`;
}

function fnv1a(text: string, seed: number): string {
  let h = seed >>> 0;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}

/** Endpoint host, addressing style and signing region. Throws `S3ConfigError` for an invalid connection. */
export function describeConnection(conn: S3Connection): ConnectionDescription {
  const resolved = resolveConnection(conn);
  const base = new URL(resolved.origin).host;
  const target = requestTarget(resolved, conn.bucket);
  return { endpointHost: base, addressing: resolved.virtualHosted ? "virtual" : "path", region: target.region };
}

export interface ConnectionProfileStore {
  /** Most recently saved first. */
  list(): S3ConnectionProfile[];
  get(id: string): S3ConnectionProfile | undefined;
  lastUsed(): S3ConnectionProfile | undefined;
  /** Saves (or refreshes) the profile for a connection; returns it. */
  save(conn: S3Connection, opts?: { lastPrefix?: string }): S3ConnectionProfile;
  setLastPrefix(id: string, prefix: string): void;
  remove(id: string): void;
}

export interface ConnectionProfileStoreDeps {
  /** Storage accessor; may throw (private mode, blocked site data). */
  storage?: () => Storage;
  now?: () => number;
}

export function createConnectionProfileStore(deps: ConnectionProfileStoreDeps = {}): ConnectionProfileStore {
  const getStorage = deps.storage ?? (() => globalThis.localStorage);
  const now = deps.now ?? Date.now;

  function read(): S3ConnectionProfile[] {
    try {
      const raw = getStorage().getItem(PROFILES_STORAGE_KEY);
      if (!raw) return [];
      const parsed: unknown = JSON.parse(raw);
      if (!Array.isArray(parsed)) return [];
      return parsed.flatMap((entry) => {
        const p = sanitizeProfile(entry);
        return p ? [p] : [];
      });
    } catch {
      return [];
    }
  }

  function write(profiles: S3ConnectionProfile[]): void {
    try {
      getStorage().setItem(PROFILES_STORAGE_KEY, JSON.stringify(profiles.slice(0, MAX_PROFILES)));
    } catch {
      // Storage unavailable or full: profiles are a convenience only.
    }
  }

  const sorted = (profiles: S3ConnectionProfile[]) => [...profiles].sort((a, b) => b.updatedAt - a.updatedAt);

  return {
    list: () => sorted(read()),
    get: (id) => read().find((p) => p.id === id),
    lastUsed: () => sorted(read())[0],
    save(conn, opts = {}) {
      const connection = normalizeConnection(conn);
      const id = connectionIdFor(connection);
      const existing = read();
      const previous = existing.find((p) => p.id === id);
      const profile: S3ConnectionProfile = {
        id,
        connection,
        addressing: describeConnection(connection).addressing,
        lastPrefix: opts.lastPrefix ?? previous?.lastPrefix ?? "",
        updatedAt: now(),
      };
      write(sorted([profile, ...existing.filter((p) => p.id !== id)]));
      return profile;
    },
    setLastPrefix(id, prefix) {
      const profiles = read();
      const p = profiles.find((x) => x.id === id);
      if (!p || p.lastPrefix === prefix) return;
      p.lastPrefix = prefix;
      write(profiles);
    },
    remove(id) {
      write(read().filter((p) => p.id !== id));
    },
  };
}

const optionalString = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);

/**
 * Reads the connection fields from untrusted JSON, copying only known string fields. Not yet
 * normalised or validated (see `normalizeConnection`, `resolveConnection`).
 */
export function parseConnectionRecord(value: unknown): S3Connection | undefined {
  if (!isRecord(value)) return undefined;
  const bucket = optionalString(value.bucket);
  if (!isS3ProviderId(value.provider) || !bucket) return undefined;
  const raw: S3Connection = { provider: value.provider, bucket };
  const region = optionalString(value.region);
  const endpoint = optionalString(value.endpoint);
  const accountId = optionalString(value.accountId);
  if (region !== undefined) raw.region = region;
  if (endpoint !== undefined) raw.endpoint = endpoint;
  if (accountId !== undefined) raw.accountId = accountId;
  return raw;
}

/** Rebuilds a profile from untrusted JSON; drops it when invalid or secret-bearing. */
function sanitizeProfile(entry: unknown): S3ConnectionProfile | undefined {
  if (!isRecord(entry)) return undefined;
  const raw = parseConnectionRecord(entry.connection);
  if (!raw) return undefined;
  const lastPrefix = optionalString(entry.lastPrefix) ?? "";
  const values = [...Object.values(raw), lastPrefix];
  if (values.some((v) => containsSecret(v) || isUrlWithQuery(v))) return undefined;
  const connection = normalizeConnection(raw);
  let addressing: S3Addressing;
  try {
    addressing = describeConnection(connection).addressing;
  } catch {
    return undefined;
  }
  const updatedAt = typeof entry.updatedAt === "number" && Number.isFinite(entry.updatedAt) ? entry.updatedAt : 0;
  return { id: connectionIdFor(connection), connection, addressing, lastPrefix, updatedAt };
}

/** App-wide profile store over `localStorage`. */
export const s3ConnectionProfiles: ConnectionProfileStore = createConnectionProfileStore();

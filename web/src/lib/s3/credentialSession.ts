/**
 * S3 credential session: the main-thread owner of S3 keys, keyed by `connectionId`.
 *
 * Memory only by default. With `remember`, the entry is also kept in tab-scoped `sessionStorage`
 * under a versioned key (the BaseSpace session pattern), so a reload mid-setup keeps it. Keys never
 * go to localStorage, IndexedDB, OPFS, URL state, run records, provenance, logs or worker messages:
 * everything this module returns except `getCredentials` and `getClient` is secret-free.
 *
 * Resolvers and export destinations outside React look up a connection with
 * `s3CredentialSession.getClient(connectionId)` (or `getCredentials`), and report expired or rejected
 * keys with `markNeedsReconnect`, which the Connect card surfaces until the user reconnects.
 */
import { isOriginAllowed as deployedIsOriginAllowed } from "../csp/allowed";
import { DEFAULT_SOON_WITHIN_MS, expiryStatus } from "../cloud/presignedUrl";
import { createS3Client, type S3Client } from "./client";
import { connectionIdFor, isS3ProviderId, normalizeConnection } from "./connectionProfiles";
import { resolveConnection, S3ConfigError, type S3Connection } from "./providers";
import type { S3Credentials } from "./sigv4";

export const CREDENTIAL_SESSION_KEY = "twain_s3_credentials_v1";

export type NeedsReconnectReason = "expired" | "rejected";

/** Secret-free view of a connected session. */
export interface S3SessionInfo {
  connectionId: string;
  connection: S3Connection;
  /** User-entered credential expiry (epoch ms). */
  expiresAt?: number;
  remember: boolean;
  hasSessionToken: boolean;
  needsReconnect?: NeedsReconnectReason;
}

export type S3SessionStatus =
  | { state: "disconnected" }
  | { state: "connected"; expiresAt?: number }
  | { state: "expiring-soon"; expiresAt: number }
  | { state: "expired"; expiresAt: number }
  | { state: "needs-reconnect"; reason: NeedsReconnectReason };

export interface ConnectInput {
  connection: S3Connection;
  credentials: S3Credentials;
  expiresAt?: number;
  /** Also keep the keys in this tab's sessionStorage. */
  remember?: boolean;
}

export interface S3CredentialSession {
  /** Validates and stores keys for a connection (replacing any earlier keys). Throws `S3ConfigError`. */
  connect(input: ConnectInput): S3SessionInfo;
  get(connectionId: string): S3SessionInfo | undefined;
  list(): S3SessionInfo[];
  status(connectionId: string, opts?: { soonWithinMs?: number }): S3SessionStatus;
  /** The raw keys. Never persist, log, or post them to a worker. */
  getCredentials(connectionId: string): S3Credentials | undefined;
  /** A client for the connection, cached until reconnect or disconnect (so a learned clock offset sticks). */
  getClient(connectionId: string): S3Client | undefined;
  markNeedsReconnect(connectionId: string, reason: NeedsReconnectReason): void;
  disconnect(connectionId: string): void;
  disconnectAll(): void;
  subscribe(listener: () => void): () => void;
  /** Bumped on every change; a `useSyncExternalStore` snapshot. */
  version(): number;
}

export interface S3CredentialSessionDeps {
  /** Tab-scoped storage accessor; may throw (private mode, blocked site data). */
  sessionStorage?: () => Storage;
  fetch?: () => typeof fetch;
  now?: () => number;
  isOriginAllowed?: (url: string) => boolean;
}

interface Entry {
  connection: S3Connection;
  credentials: S3Credentials;
  expiresAt?: number;
  remember: boolean;
  needsReconnect?: NeedsReconnectReason;
  client?: S3Client;
}

interface StoredEntry {
  connection: S3Connection;
  credentials: S3Credentials;
  expiresAt?: number;
}

export function createS3CredentialSession(deps: S3CredentialSessionDeps = {}): S3CredentialSession {
  const getStorage = deps.sessionStorage ?? (() => globalThis.sessionStorage);
  const getFetch = deps.fetch ?? (() => globalThis.fetch.bind(globalThis));
  const now = deps.now ?? Date.now;
  const entries = new Map<string, Entry>(restore());
  const listeners = new Set<() => void>();
  let version = 0;

  function restore(): [string, Entry][] {
    try {
      const raw = getStorage().getItem(CREDENTIAL_SESSION_KEY);
      if (!raw) return [];
      const parsed: unknown = JSON.parse(raw);
      if (!isRecord(parsed) || parsed.v !== 1 || !isRecord(parsed.entries)) return [];
      return Object.values(parsed.entries).flatMap((value): [string, Entry][] => {
        const stored = parseStored(value);
        if (!stored) return [];
        return [[connectionIdFor(stored.connection), { ...stored, remember: true }]];
      });
    } catch {
      return [];
    }
  }

  function persist(): void {
    const remembered: Record<string, StoredEntry> = {};
    for (const [id, e] of entries) {
      if (!e.remember) continue;
      remembered[id] = { connection: e.connection, credentials: e.credentials, ...(e.expiresAt !== undefined ? { expiresAt: e.expiresAt } : {}) };
    }
    try {
      const storage = getStorage();
      if (Object.keys(remembered).length === 0) storage.removeItem(CREDENTIAL_SESSION_KEY);
      else storage.setItem(CREDENTIAL_SESSION_KEY, JSON.stringify({ v: 1, entries: remembered }));
    } catch {
      // Storage unavailable: memory-only is the safe fallback.
    }
  }

  function changed(): void {
    version++;
    persist();
    for (const l of [...listeners]) l();
  }

  function info(connectionId: string, e: Entry): S3SessionInfo {
    const out: S3SessionInfo = {
      connectionId,
      connection: { ...e.connection },
      remember: e.remember,
      hasSessionToken: Boolean(e.credentials.sessionToken),
    };
    if (e.expiresAt !== undefined) out.expiresAt = e.expiresAt;
    if (e.needsReconnect) out.needsReconnect = e.needsReconnect;
    return out;
  }

  return {
    connect(input) {
      const connection = normalizeConnection(input.connection);
      resolveConnection(connection);
      const credentials = validateCredentials(input.credentials);
      const connectionId = connectionIdFor(connection);
      const entry: Entry = { connection, credentials, remember: Boolean(input.remember) };
      if (input.expiresAt !== undefined && Number.isFinite(input.expiresAt)) entry.expiresAt = input.expiresAt;
      entries.set(connectionId, entry);
      changed();
      return info(connectionId, entry);
    },
    get(connectionId) {
      const e = entries.get(connectionId);
      return e ? info(connectionId, e) : undefined;
    },
    list: () => [...entries].map(([id, e]) => info(id, e)),
    status(connectionId, opts = {}) {
      const e = entries.get(connectionId);
      if (!e) return { state: "disconnected" };
      if (e.needsReconnect) return { state: "needs-reconnect", reason: e.needsReconnect };
      if (e.expiresAt === undefined) return { state: "connected" };
      switch (expiryStatus(e.expiresAt, now(), { soonWithinMs: opts.soonWithinMs ?? DEFAULT_SOON_WITHIN_MS })) {
        case "expired":
          return { state: "expired", expiresAt: e.expiresAt };
        case "soon":
          return { state: "expiring-soon", expiresAt: e.expiresAt };
        default:
          return { state: "connected", expiresAt: e.expiresAt };
      }
    },
    getCredentials(connectionId) {
      const c = entries.get(connectionId)?.credentials;
      return c ? { ...c } : undefined;
    },
    getClient(connectionId) {
      const e = entries.get(connectionId);
      if (!e) return undefined;
      e.client ??= createS3Client({
        connection: e.connection,
        credentials: e.credentials,
        fetch: getFetch(),
        now,
        isOriginAllowed: deps.isOriginAllowed ?? ((url) => deployedIsOriginAllowed(url)),
      });
      return e.client;
    },
    markNeedsReconnect(connectionId, reason) {
      const e = entries.get(connectionId);
      if (!e || e.needsReconnect === reason) return;
      e.needsReconnect = reason;
      changed();
    },
    disconnect(connectionId) {
      if (!entries.delete(connectionId)) return;
      changed();
    },
    disconnectAll() {
      entries.clear();
      changed();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    version: () => version,
  };
}

function validateCredentials(c: S3Credentials): S3Credentials {
  const accessKeyId = c.accessKeyId.trim();
  const secretAccessKey = c.secretAccessKey.trim();
  const sessionToken = c.sessionToken?.trim();
  if (!accessKeyId) throw new S3ConfigError("Enter an access key ID");
  if (!secretAccessKey) throw new S3ConfigError("Enter a secret access key");
  if (/\s/.test(accessKeyId)) throw new S3ConfigError("The access key ID must not contain spaces");
  return sessionToken ? { accessKeyId, secretAccessKey, sessionToken } : { accessKeyId, secretAccessKey };
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function parseStored(value: unknown): StoredEntry | undefined {
  if (!isRecord(value) || !isRecord(value.connection) || !isRecord(value.credentials)) return undefined;
  const { connection: c, credentials: k } = value;
  if (typeof k.accessKeyId !== "string" || typeof k.secretAccessKey !== "string") return undefined;
  if (k.sessionToken !== undefined && typeof k.sessionToken !== "string") return undefined;
  if (!isS3ProviderId(c.provider) || typeof c.bucket !== "string") return undefined;
  try {
    const connection = normalizeConnection(c as unknown as S3Connection);
    resolveConnection(connection);
    const credentials = validateCredentials(k as unknown as S3Credentials);
    const out: StoredEntry = { connection, credentials };
    if (typeof value.expiresAt === "number" && Number.isFinite(value.expiresAt)) out.expiresAt = value.expiresAt;
    return out;
  } catch {
    return undefined;
  }
}

/** App-wide credential session over this tab's `sessionStorage`. */
export const s3CredentialSession: S3CredentialSession = createS3CredentialSession();

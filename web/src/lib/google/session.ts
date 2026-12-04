/**
 * The Google session: one OAuth token-model grant (Identity Services) shared by every Google
 * feature. The token and profile live in memory plus `sessionStorage` only, never in IndexedDB,
 * OPFS, run records, manifests or provenance.
 *
 * Import-safe in Node: nothing here touches `window`, `sessionStorage` or `import.meta.env` until a
 * method is called.
 */
import { DRIVE_FILE_SCOPE } from "./config";
import { GoogleConnectError, IdentityGatewayError, needsGestureError, toConnectError } from "./errors";
import { createGisGateway } from "./gisGateway";

export { IdentityGatewayError } from "./errors";

export const GOOGLE_SESSION_KEY = "twain_google_session_v1";
export const USERINFO_URL = "https://www.googleapis.com/oauth2/v3/userinfo";
const DEFAULT_SILENT_TIMEOUT_MS = 15_000;

export interface GoogleProfile {
  sub: string;
  name: string;
  email: string;
  picture?: string;
}

/** `consent` shows the consent screen; `""` reuses a prior grant (a popup may still flash). */
export interface TokenRequest {
  prompt: "" | "consent";
  /** Account email to preselect, so a silent request picks the connected account. */
  hint?: string;
  /**
   * True when a click started the request (`connect()`), even with `prompt: ""`. A background
   * refresh (false) never cancels an interactive request in flight.
   */
  interactive: boolean;
}

export interface GoogleTokenResponse {
  access_token: string;
  /** Seconds. */
  expires_in: number;
  /** Space-separated granted scopes. */
  scope: string;
}

/**
 * The Identity Services boundary. The real one wraps `google.accounts.oauth2`; tests use a fake.
 * Failures reject with `IdentityGatewayError`.
 */
export interface IdentityGateway {
  /** Loads the Identity Services script ahead of a click, so the popup opens inside the gesture. */
  prepare(): Promise<void>;
  requestToken(req: TokenRequest): Promise<GoogleTokenResponse>;
  revoke(token: string): Promise<void>;
}

export interface GoogleSession {
  /** Interactive sign-in; call from a click handler. Rejects with `GoogleConnectError`. */
  connect(): Promise<GoogleProfile>;
  /**
   * A token valid for at least `minValiditySeconds`: the cached one, a silently re-requested one,
   * or a rejection with `CredentialError("gdrive", "needs-user-gesture")`.
   */
  getAccessToken(opts: { minValiditySeconds: number }): Promise<string>;
  /**
   * Marks `token` unusable after Google refused it (401), so the next `getAccessToken` gets a new
   * one (silently, or by asking for a click) instead of returning it again. A no-op once the
   * session holds a different token.
   */
  invalidateAccessToken(token: string): void;
  /** The connected account, or null. Returns the same object until the session changes. */
  profile(): GoogleProfile | null;
  /** Preloads Identity Services (call when a Google feature opens). Never throws. */
  prepare(): Promise<void>;
  /** Revokes the token and clears memory and `sessionStorage`. */
  disconnect(): Promise<void>;
  subscribe(listener: () => void): () => void;
}

type StorageLike = Pick<Storage, "getItem" | "setItem" | "removeItem">;

export interface GoogleSessionDeps {
  gateway: IdentityGateway;
  storage?: () => StorageLike | null;
  now?: () => number;
  fetch?: typeof fetch;
  silentTimeoutMs?: number;
}

interface StoredSession {
  accessToken: string;
  /** Epoch ms. */
  expiresAt: number;
  scope: string;
  profile: GoogleProfile;
}

function defaultStorage(): StorageLike | null {
  try {
    return typeof sessionStorage === "undefined" ? null : sessionStorage;
  } catch {
    return null;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function parseProfile(value: unknown): GoogleProfile | null {
  if (!isRecord(value)) return null;
  const { sub, name, email, picture } = value;
  if (typeof sub !== "string" || typeof email !== "string") return null;
  return {
    sub,
    email,
    name: typeof name === "string" && name ? name : email,
    ...(typeof picture === "string" && picture ? { picture } : {}),
  };
}

function parseStored(raw: string | null): StoredSession | null {
  if (!raw) return null;
  try {
    const value: unknown = JSON.parse(raw);
    if (!isRecord(value)) return null;
    const { accessToken, expiresAt, scope } = value;
    const profile = parseProfile(value.profile);
    if (typeof accessToken !== "string" || typeof expiresAt !== "number" || typeof scope !== "string" || !profile) return null;
    return { accessToken, expiresAt, scope, profile };
  } catch {
    return null;
  }
}

function sameProfile(a: GoogleProfile, b: GoogleProfile): boolean {
  return a.sub === b.sub && a.email === b.email && a.name === b.name && a.picture === b.picture;
}

function hasDriveScope(scope: string): boolean {
  return scope.split(/\s+/).includes(DRIVE_FILE_SCOPE);
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new IdentityGatewayError("timeout", "Google token request timed out")), ms);
    promise.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e: unknown) => {
        clearTimeout(timer);
        reject(e);
      }
    );
  });
}

export function createGoogleSession(deps: GoogleSessionDeps): GoogleSession {
  const getStorage = deps.storage ?? defaultStorage;
  const now = deps.now ?? (() => Date.now());
  const silentTimeoutMs = deps.silentTimeoutMs ?? DEFAULT_SILENT_TIMEOUT_MS;
  const listeners = new Set<() => void>();

  // `undefined` = not yet read from storage.
  let current: StoredSession | null | undefined;
  let silent: Promise<string> | null = null;

  function read(): StoredSession | null {
    if (current === undefined) {
      try {
        current = parseStored(getStorage()?.getItem(GOOGLE_SESSION_KEY) ?? null);
      } catch {
        current = null;
      }
    }
    return current;
  }

  function write(next: StoredSession | null): void {
    const changed = read()?.profile !== next?.profile;
    current = next;
    try {
      const storage = getStorage();
      if (next) storage?.setItem(GOOGLE_SESSION_KEY, JSON.stringify(next));
      else storage?.removeItem(GOOGLE_SESSION_KEY);
    } catch {
      // Private-mode quota: the in-memory session still works for this page.
    }
    if (changed) for (const fn of listeners) fn();
  }

  function stored(res: GoogleTokenResponse, profile: GoogleProfile): StoredSession {
    return { accessToken: res.access_token, expiresAt: now() + res.expires_in * 1000, scope: res.scope, profile };
  }

  async function fetchProfile(accessToken: string): Promise<GoogleProfile> {
    const doFetch = deps.fetch ?? fetch;
    let res: Response;
    try {
      res = await doFetch(USERINFO_URL, { headers: { Authorization: `Bearer ${accessToken}` } });
    } catch {
      throw new GoogleConnectError("unavailable");
    }
    if (!res.ok) throw new GoogleConnectError("failed", `Couldn't load your Google profile (HTTP ${res.status}).`);
    const profile = parseProfile(await res.json());
    if (!profile) throw new GoogleConnectError("failed", "Google returned an incomplete profile.");
    return profile;
  }

  async function connect(): Promise<GoogleProfile> {
    const prior = read();
    let res: GoogleTokenResponse;
    try {
      const req: TokenRequest = prior
        ? { prompt: "", hint: prior.profile.email, interactive: true }
        : { prompt: "consent", interactive: true };
      res = await deps.gateway.requestToken(req);
    } catch (err) {
      throw toConnectError(err);
    }
    if (!hasDriveScope(res.scope)) {
      await deps.gateway.revoke(res.access_token).catch(() => {});
      throw new GoogleConnectError("denied");
    }
    const fetched = await fetchProfile(res.access_token);
    // Reuse the previous object when nothing changed, so `profile()` stays referentially stable.
    const profile = prior && sameProfile(prior.profile, fetched) ? prior.profile : fetched;
    write(stored(res, profile));
    return profile;
  }

  async function refreshSilently(session: StoredSession): Promise<string> {
    let res: GoogleTokenResponse;
    try {
      res = await withTimeout(deps.gateway.requestToken({ prompt: "", hint: session.profile.email, interactive: false }), silentTimeoutMs);
    } catch {
      throw needsGestureError("Google needs you to reconnect to keep going.");
    }
    if (!hasDriveScope(res.scope)) throw needsGestureError("Google Drive access was removed. Reconnect Google to keep going.");
    // Keep the same profile object so subscribers don't re-render on a refresh.
    const latest = read() ?? session;
    write(stored(res, latest.profile));
    return res.access_token;
  }

  async function getAccessToken({ minValiditySeconds }: { minValiditySeconds: number }): Promise<string> {
    const session = read();
    if (!session) throw needsGestureError("Connect Google to continue.");
    if (session.expiresAt - now() >= minValiditySeconds * 1000) return session.accessToken;
    silent ??= refreshSilently(session).finally(() => {
      silent = null;
    });
    return silent;
  }

  function invalidateAccessToken(token: string): void {
    const session = read();
    if (session?.accessToken === token && session.expiresAt !== 0) write({ ...session, expiresAt: 0 });
  }

  async function disconnect(): Promise<void> {
    const session = read();
    write(null);
    if (session) await deps.gateway.revoke(session.accessToken).catch(() => {});
  }

  return {
    connect,
    getAccessToken,
    invalidateAccessToken,
    profile: () => read()?.profile ?? null,
    prepare: () => deps.gateway.prepare().catch(() => {}),
    disconnect,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

/** The app-wide session. Creating it touches nothing; the GIS script loads on first use. */
export const googleSession: GoogleSession = createGoogleSession({ gateway: createGisGateway() });

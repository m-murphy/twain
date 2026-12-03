/**
 * The real `IdentityGateway` over Google Identity Services' token model
 * (`google.accounts.oauth2.initTokenClient`). Browser-only and not unit-tested; the session's
 * behaviour is tested against a fake gateway.
 */
import { GOOGLE_SCOPES, getGoogleConfig } from "./config";
import { IdentityGatewayError, type IdentityErrorType } from "./errors";
import { GIS_SCRIPT_URL, loadScriptOnce } from "./scripts";
import type { GoogleTokenResponse, IdentityGateway, TokenRequest } from "./session";

/** The subset of the GIS token-model API twain uses. */
interface GisTokenResponse {
  access_token?: string;
  expires_in?: number | string;
  scope?: string;
  error?: string;
  error_description?: string;
}

interface GisTokenClient {
  requestAccessToken(overrides?: { prompt?: string; login_hint?: string }): void;
}

interface GisOAuth2 {
  initTokenClient(config: {
    client_id: string;
    scope: string;
    callback: (response: GisTokenResponse) => void;
    error_callback?: (error: { type?: string; message?: string }) => void;
  }): GisTokenClient;
  revoke(token: string, done?: () => void): void;
}

function gisOAuth2(): GisOAuth2 | null {
  const google: unknown = Reflect.get(globalThis, "google");
  if (typeof google !== "object" || google === null) return null;
  const accounts: unknown = Reflect.get(google, "accounts");
  if (typeof accounts !== "object" || accounts === null) return null;
  const oauth2: unknown = Reflect.get(accounts, "oauth2");
  if (typeof oauth2 !== "object" || oauth2 === null) return null;
  if (typeof Reflect.get(oauth2, "initTokenClient") !== "function") return null;
  // Shape checked above: GIS's own object, typed by the interface.
  return oauth2 as GisOAuth2;
}

const KNOWN_TYPES: readonly IdentityErrorType[] = [
  "popup_failed_to_open",
  "popup_closed",
  "interaction_required",
  "access_denied",
];

function errorType(raw: string | undefined): IdentityErrorType {
  return KNOWN_TYPES.find((t) => t === raw) ?? "unknown";
}

interface Pending {
  resolve(res: GoogleTokenResponse): void;
  reject(err: IdentityGatewayError): void;
}

export interface GisGatewayDeps {
  loadScript?: () => Promise<void>;
  getClientId?: () => string | null;
}

export function createGisGateway(deps: GisGatewayDeps = {}): IdentityGateway {
  const loadScript = deps.loadScript ?? (() => loadScriptOnce(GIS_SCRIPT_URL));
  const getClientId = deps.getClientId ?? (() => getGoogleConfig()?.clientId ?? null);
  let client: GisTokenClient | null = null;
  let pending: Pending | null = null;

  function settle(fn: (p: Pending) => void): void {
    const p = pending;
    pending = null;
    if (p) fn(p);
  }

  async function ensureClient(): Promise<GisTokenClient> {
    if (client) return client;
    const clientId = getClientId();
    if (!clientId) throw new IdentityGatewayError("unavailable", "Google sign-in isn't configured for this build.");
    try {
      await loadScript();
    } catch {
      throw new IdentityGatewayError("unavailable", "Couldn't load Google sign-in.");
    }
    const oauth2 = gisOAuth2();
    if (!oauth2) throw new IdentityGatewayError("unavailable", "Google sign-in didn't initialise.");
    client = oauth2.initTokenClient({
      client_id: clientId,
      scope: GOOGLE_SCOPES.join(" "),
      callback: (res) => {
        if (res.error || !res.access_token) {
          settle((p) => p.reject(new IdentityGatewayError(errorType(res.error), res.error_description ?? res.error ?? "No token returned")));
          return;
        }
        const token: GoogleTokenResponse = {
          access_token: res.access_token,
          expires_in: Number(res.expires_in) || 0,
          scope: res.scope ?? "",
        };
        settle((p) => p.resolve(token));
      },
      error_callback: (err) => {
        settle((p) => p.reject(new IdentityGatewayError(errorType(err.type), err.message ?? "Google sign-in failed")));
      },
    });
    return client;
  }

  return {
    async prepare() {
      await ensureClient();
    },
    async requestToken(req: TokenRequest) {
      const c = await ensureClient();
      // GIS has one callback per client: a newer request supersedes an unanswered one.
      settle((p) => p.reject(new IdentityGatewayError("popup_closed", "Superseded by a newer sign-in request")));
      return new Promise<GoogleTokenResponse>((resolve, reject) => {
        pending = { resolve, reject };
        c.requestAccessToken({ prompt: req.prompt, ...(req.hint ? { login_hint: req.hint } : {}) });
      });
    },
    async revoke(token: string) {
      const oauth2 = gisOAuth2();
      if (!oauth2) return;
      await new Promise<void>((resolve) => oauth2.revoke(token, resolve));
    },
  };
}

/**
 * Stateless OAuth 2.0 helper for `twain-web` (https://twain.eppi.center) -> Illumina BaseSpace.
 *
 * Why this exists:
 * - BaseSpace `/v2/oauthv2/token` strictly requires `client_secret` (no public-client PKCE).
 * - BaseSpace allows only one HTTPS Redirect URI per app (no localhost).
 * - Illumina S3 FASTQ downloads ALREADY allow browser CORS (`Access-Control-Allow-Origin: *`),
 *   so ZERO FASTQ bytes or API data ever pass through this Worker — ONLY the OAuth handshake.
 *
 * Security invariants:
 * - Strictly enforces an origin allowlist (`ALLOWED_ORIGINS`) HMAC-signed into OAuth `state`.
 * - Strictly enforces `https://*.basespace.illumina.com` for both `webBase` and `apiBase`.
 * - Strictly enforces read-only scopes (`browse global`, `read project <id>`, `read run <id>`);
 *   `read global`, `write *` and `create *` are always rejected.
 * - Never logs or persists user tokens.
 */

export interface Env {
  BASESPACE_CLIENT_ID: string;
  BASESPACE_CLIENT_SECRET: string;
  STATE_SIGNING_SECRET: string;
  ALLOWED_ORIGINS?: string;
  ALLOW_LOOPBACK?: string;
}

interface SignedStatePayload {
  o: string; // verified caller origin
  a: string; // verified BaseSpace API base URL
  s: string; // normalized read-only scope string
  n: string; // caller CSRF nonce
  exp: number; // unix epoch seconds
}

const DEFAULT_WEB_BASE = "https://basespace.illumina.com";
const DEFAULT_API_BASE = "https://api.basespace.illumina.com";
const STATE_TTL_SECONDS = 600;
const HOST_RE = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*basespace\.illumina\.com$/i;
const SCOPE_ITEM_RE = /^(?:browse global|read (?:project|run) [0-9]{1,20})$/i;
const NONCE_RE = /^[A-Za-z0-9_-]{8,128}$/;

const LOOPBACK_ORIGIN_RE = /^http:\/\/(?:127\.0\.0\.1|localhost)(?::[0-9]{1,5})?$/;

function parseAllowedOrigins(env: Env): Set<string> {
  const raw = env.ALLOWED_ORIGINS ?? "https://twain.eppi.center";
  return new Set(
    raw
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
  );
}

function isAllowedOrigin(origin: string, env: Env): boolean {
  if (!origin) return false;
  if (parseAllowedOrigins(env).has(origin)) return true;
  if (env.ALLOW_LOOPBACK === "true" && LOOPBACK_ORIGIN_RE.test(origin)) return true;
  return false;
}

function validateBaseSpaceUrl(input: string | null, fallback: string): string | null {
  const raw = (input ?? "").trim();
  if (!raw) return fallback;
  try {
    const u = new URL(raw);
    if (u.protocol !== "https:") return null;
    if (u.username || u.password || u.port) return null;
    if (u.pathname !== "/" && u.pathname !== "") return null;
    if (u.search || u.hash) return null;
    if (!HOST_RE.test(u.hostname)) return null;
    return `https://${u.hostname.toLowerCase()}`;
  } catch {
    return null;
  }
}

function normalizeReadOnlyScope(input: string | null): string | null {
  const raw = (input ?? "browse global").trim();
  if (!raw) return null;
  const parts = raw
    .split(",")
    .map((p) => p.trim().replace(/\s+/g, " "))
    .filter(Boolean);
  if (parts.length === 0 || parts.length > 25) return null;
  for (const p of parts) {
    if (!SCOPE_ITEM_RE.test(p)) return null;
  }
  return parts.join(",");
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) {
    bin += String.fromCharCode(bytes[i]!);
  }
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function base64UrlToBytes(b64url: string): Uint8Array {
  const padded = b64url.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (b64url.length % 4)) % 4);
  const bin = atob(padded);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

async function importHmacKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"]
  );
}

async function signState(payload: SignedStatePayload, secret: string): Promise<string> {
  const body = bytesToBase64Url(new TextEncoder().encode(JSON.stringify(payload)));
  const key = await importHmacKey(secret);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body)));
  return `${body}.${bytesToBase64Url(sig)}`;
}

async function verifyState(token: string, secret: string): Promise<SignedStatePayload | null> {
  const dot = token.indexOf(".");
  if (dot <= 0 || dot !== token.lastIndexOf(".")) return null;
  const body = token.slice(0, dot);
  const sigB64 = token.slice(dot + 1);
  if (!body || !sigB64) return null;
  try {
    const key = await importHmacKey(secret);
    const sigBytes = base64UrlToBytes(sigB64);
    const ok = await crypto.subtle.verify("HMAC", key, sigBytes, new TextEncoder().encode(body));
    if (!ok) return null;
    const parsed = JSON.parse(new TextDecoder().decode(base64UrlToBytes(body))) as SignedStatePayload;
    if (
      typeof parsed.o !== "string" ||
      typeof parsed.a !== "string" ||
      typeof parsed.s !== "string" ||
      typeof parsed.n !== "string" ||
      typeof parsed.exp !== "number"
    ) {
      return null;
    }
    if (Date.now() / 1000 > parsed.exp) return null;
    return parsed;
  } catch {
    return null;
  }
}

function escapeJsonForScript(obj: unknown): string {
  return JSON.stringify(obj)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

function renderCallbackHtml(targetOrigin: string, payload: Record<string, unknown>, ok: boolean): Response {
  const scriptNonce = bytesToBase64Url(crypto.getRandomValues(new Uint8Array(16)));
  const payloadJson = escapeJsonForScript(payload);
  const originJson = escapeJsonForScript(targetOrigin);
  const heading = ok ? "Connected to BaseSpace" : "BaseSpace sign-in did not complete";
  const subtext = ok
    ? "Returning to twain… You can close this window if it does not close automatically."
    : String(payload.error ?? "Authorization was cancelled or failed.");

  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>twain — BaseSpace Auth</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; background: #0f1117; color: #e5e7eb; display: grid; place-items: center; min-height: 100vh; margin: 0; padding: 24px; text-align: center; }
    .card { max-width: 420px; background: #161922; border: 1px solid #262b38; border-radius: 12px; padding: 24px 28px; }
    h1 { font-size: 16px; margin: 0 0 8px; }
    p { font-size: 13px; color: #9ca3af; margin: 0; line-height: 1.5; }
  </style>
</head>
<body>
  <div class="card">
    <h1>${heading}</h1>
    <p id="msg">${subtext.replace(/[<>&"]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;" }[c]!))}</p>
  </div>
  <script nonce="${scriptNonce}">
    (function () {
      var payload = ${payloadJson};
      var targetOrigin = ${originJson};
      try {
        if (window.opener && !window.opener.closed) {
          window.opener.postMessage(payload, targetOrigin);
          window.close();
          return;
        }
      } catch (_e) {}
      // Same-tab / COOP fallback: pass payload in URL fragment (never sent to server)
      try {
        var encoded = btoa(unescape(encodeURIComponent(JSON.stringify(payload))));
        window.location.replace(targetOrigin + "/#bs_oauth=" + encodeURIComponent(encoded));
      } catch (_e) {}
    })();
  </script>
</body>
</html>`;

  return new Response(html, {
    status: 200,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store, no-cache, must-revalidate",
      "Pragma": "no-cache",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": `default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${scriptNonce}'; base-uri 'none'; frame-ancestors 'none'`,
    },
  });
}

function plainError(status: number, message: string): Response {
  return new Response(JSON.stringify({ ok: false, error: message }), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/health") {
      const reqOrigin = request.headers.get("Origin");
      const headers: Record<string, string> = {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
      };
      if (reqOrigin && isAllowedOrigin(reqOrigin, env)) {
        headers["Access-Control-Allow-Origin"] = reqOrigin;
        headers["Vary"] = "Origin";
      }
      return new Response(JSON.stringify({ ok: true, service: "twain-basespace-auth" }), { headers });
    }

    if (url.pathname === "/oauth/start" && request.method === "GET") {
      if (!env.BASESPACE_CLIENT_ID || !env.BASESPACE_CLIENT_SECRET || !env.STATE_SIGNING_SECRET) {
        return plainError(500, "Worker OAuth secrets are not configured.");
      }

      const callerOrigin = (url.searchParams.get("origin") ?? "").trim();
      if (!isAllowedOrigin(callerOrigin, env)) {
        return plainError(403, `Origin not allowed: ${callerOrigin || "(missing)"}`);
      }

      const nonce = (url.searchParams.get("nonce") ?? "").trim();
      if (!NONCE_RE.test(nonce)) {
        return plainError(400, "Invalid or missing nonce.");
      }

      const webBase = validateBaseSpaceUrl(url.searchParams.get("webBase"), DEFAULT_WEB_BASE);
      const apiBase = validateBaseSpaceUrl(url.searchParams.get("apiBase"), DEFAULT_API_BASE);
      if (!webBase || !apiBase) {
        return plainError(400, "BaseSpace host must be an https://*.basespace.illumina.com origin.");
      }

      const scope = normalizeReadOnlyScope(url.searchParams.get("scope"));
      if (!scope) {
        return plainError(400, "Invalid or disallowed OAuth scope (only read-only browse/read project/read run scopes are permitted).");
      }

      const state = await signState(
        {
          o: callerOrigin,
          a: apiBase,
          s: scope,
          n: nonce,
          exp: Math.floor(Date.now() / 1000) + STATE_TTL_SECONDS,
        },
        env.STATE_SIGNING_SECRET
      );

      const redirectUri = `${url.origin}/oauth/callback`;
      const authorizeUrl = new URL(`${webBase}/oauth/authorize`);
      authorizeUrl.searchParams.set("client_id", env.BASESPACE_CLIENT_ID);
      authorizeUrl.searchParams.set("redirect_uri", redirectUri);
      authorizeUrl.searchParams.set("response_type", "code");
      authorizeUrl.searchParams.set("scope", scope);
      authorizeUrl.searchParams.set("state", state);

      return Response.redirect(authorizeUrl.toString(), 302);
    }

    if (url.pathname === "/oauth/callback" && request.method === "GET") {
      if (!env.BASESPACE_CLIENT_ID || !env.BASESPACE_CLIENT_SECRET || !env.STATE_SIGNING_SECRET) {
        return plainError(500, "Worker OAuth secrets are not configured.");
      }

      const stateRaw = url.searchParams.get("state") ?? "";
      const state = await verifyState(stateRaw, env.STATE_SIGNING_SECRET);
      if (!state || !isAllowedOrigin(state.o, env)) {
        return plainError(400, "Invalid or expired OAuth state. Please retry from twain.");
      }

      const bsError = url.searchParams.get("error");
      if (bsError) {
        const desc = url.searchParams.get("error_description") ?? bsError;
        return renderCallbackHtml(
          state.o,
          {
            type: "twain-basespace-oauth",
            ok: false,
            nonce: state.n,
            error: desc,
          },
          false
        );
      }

      const code = (url.searchParams.get("code") ?? "").trim();
      if (!code) {
        return renderCallbackHtml(
          state.o,
          {
            type: "twain-basespace-oauth",
            ok: false,
            nonce: state.n,
            error: "BaseSpace did not return an authorization code.",
          },
          false
        );
      }

      const redirectUri = `${url.origin}/oauth/callback`;
      const form = new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: redirectUri,
        client_id: env.BASESPACE_CLIENT_ID,
        client_secret: env.BASESPACE_CLIENT_SECRET,
      });

      let tokenRes: Response;
      try {
        tokenRes = await fetch(`${state.a}/v2/oauthv2/token`, {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: form.toString(),
        });
      } catch (err) {
        return renderCallbackHtml(
          state.o,
          {
            type: "twain-basespace-oauth",
            ok: false,
            nonce: state.n,
            error: `Could not reach BaseSpace token server: ${err instanceof Error ? err.message : String(err)}`,
          },
          false
        );
      }

      const rawText = await tokenRes.text();
      let tokenJson: Record<string, unknown> = {};
      try {
        tokenJson = JSON.parse(rawText) as Record<string, unknown>;
      } catch {
        // non-JSON error
      }

      if (!tokenRes.ok || typeof tokenJson.access_token !== "string") {
        const errMsg =
          (typeof tokenJson.error_description === "string" && tokenJson.error_description) ||
          (typeof tokenJson.error === "string" && tokenJson.error) ||
          `BaseSpace token exchange failed (HTTP ${tokenRes.status}).`;
        return renderCallbackHtml(
          state.o,
          {
            type: "twain-basespace-oauth",
            ok: false,
            nonce: state.n,
            error: errMsg,
          },
          false
        );
      }

      return renderCallbackHtml(
        state.o,
        {
          type: "twain-basespace-oauth",
          ok: true,
          nonce: state.n,
          accessToken: tokenJson.access_token,
          expiresIn: typeof tokenJson.expires_in === "number" ? tokenJson.expires_in : null,
          scope: state.s,
          apiBase: state.a,
        },
        true
      );
    }

    return plainError(404, "Not found");
  },
};

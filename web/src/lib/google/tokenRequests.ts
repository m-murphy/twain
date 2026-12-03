/**
 * Coordinates Identity Services token requests. Pure (no GIS, no `window`), so the rules are
 * tested in Node; `gisGateway.ts` supplies the real `issue` callback.
 *
 * - A silent (non-interactive) request never disturbs an interactive one in flight: it waits for that
 *   request and shares its outcome.
 * - Any other new request supersedes the one in flight, which rejects with `popup_closed`.
 * - Each issued request gets its own `TokenAttempt`. Its callbacks only settle that attempt, so a
 *   late callback from an abandoned request can't settle a newer one.
 */
import { IdentityGatewayError } from "./errors";
import type { GoogleTokenResponse, TokenRequest } from "./session";

/** One issued GIS request. Calls after the attempt has settled or been superseded are ignored. */
export interface TokenAttempt {
  readonly id: number;
  resolve(token: GoogleTokenResponse): void;
  reject(err: IdentityGatewayError): void;
}

export interface TokenRequestCoordinator {
  /** Calls `issue` synchronously when a new GIS request is needed; not when joining one in flight. */
  request(req: TokenRequest, issue: (attempt: TokenAttempt) => void): Promise<GoogleTokenResponse>;
}

interface InFlight {
  readonly interactive: boolean;
  readonly promise: Promise<GoogleTokenResponse>;
  readonly attempt: TokenAttempt;
}

export function createTokenRequestCoordinator(): TokenRequestCoordinator {
  let nextId = 1;
  let inFlight: InFlight | null = null;

  function start(req: TokenRequest, issue: (attempt: TokenAttempt) => void): Promise<GoogleTokenResponse> {
    const id = nextId++;
    let settled = false;
    let attempt!: TokenAttempt;
    const promise = new Promise<GoogleTokenResponse>((resolve, reject) => {
      const finish = (): boolean => {
        if (settled) return false;
        settled = true;
        if (inFlight?.attempt.id === id) inFlight = null;
        return true;
      };
      attempt = {
        id,
        resolve: (token) => {
          if (finish()) resolve(token);
        },
        reject: (err) => {
          if (finish()) reject(err);
        },
      };
    });
    inFlight = { interactive: req.interactive, promise, attempt };
    issue(attempt);
    return promise;
  }

  return {
    request(req, issue) {
      if (inFlight) {
        if (!req.interactive && inFlight.interactive) return inFlight.promise;
        inFlight.attempt.reject(new IdentityGatewayError("popup_closed", "Superseded by a newer sign-in request"));
      }
      return start(req, issue);
    },
  };
}

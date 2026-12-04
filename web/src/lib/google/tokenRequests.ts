/**
 * Coordinates GIS token requests:
 * - Silent requests join an interactive request in flight instead of cancelling it.
 * - Any other new request supersedes the one in flight (rejecting it with `popup_closed`).
 * - Each request gets its own `TokenAttempt` so late GIS callbacks from abandoned requests are ignored.
 */
import { IdentityGatewayError } from "./errors";
import type { GoogleTokenResponse, TokenRequest } from "./session";

export interface TokenAttempt {
  readonly id: number;
  resolve(token: GoogleTokenResponse): void;
  reject(err: IdentityGatewayError): void;
}

export interface TokenRequestCoordinator {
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

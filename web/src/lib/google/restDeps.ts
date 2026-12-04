/** App `GoogleRestDeps` wiring (import-safe in Node; lazy until a request runs). */
import type { GoogleRestDeps } from "./rest/http";
import { googleSession } from "./session";

export const REQUEST_TOKEN_VALIDITY_SECONDS = 60;
export const TRANSFER_TOKEN_VALIDITY_SECONDS = 300;

export function googleAccessToken(minValiditySeconds: number): Promise<string> {
  return googleSession.getAccessToken({ minValiditySeconds });
}

export function googleRestDeps(minValiditySeconds: number): GoogleRestDeps {
  return {
    fetch: (input, init) => fetch(input, init),
    getToken: () => googleAccessToken(minValiditySeconds),
  };
}

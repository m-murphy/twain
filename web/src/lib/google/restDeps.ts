/**
 * The app's `GoogleRestDeps`: the global `fetch` and the shared Google session's token. Import-safe
 * in Node: nothing touches `fetch` or the session until a request runs.
 */
import type { GoogleRestDeps } from "./rest/http";
import { googleSession } from "./session";

/** Token validity for a single metadata or Sheets request. */
export const REQUEST_TOKEN_VALIDITY_SECONDS = 60;
/** Token validity for a Drive transfer (export upload, import download) that may run for minutes. */
export const TRANSFER_TOKEN_VALIDITY_SECONDS = 300;

/** A token valid for at least `minValiditySeconds`, from the shared session. */
export function googleAccessToken(minValiditySeconds: number): Promise<string> {
  return googleSession.getAccessToken({ minValiditySeconds });
}

/** REST deps whose every request gets a token valid for at least `minValiditySeconds`. */
export function googleRestDeps(minValiditySeconds: number): GoogleRestDeps {
  return {
    fetch: (input, init) => fetch(input, init),
    getToken: () => googleAccessToken(minValiditySeconds),
  };
}

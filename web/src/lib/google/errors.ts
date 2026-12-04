/** Typed Google errors (GIS, connect, REST). Messages never include tokens or query strings. */
import { CredentialError, scrubUrls } from "../remote/fetchPlan";

/** GIS `error_callback` types, OAuth token callback error codes, plus local `timeout`/`unavailable`. */
export type IdentityErrorType =
  | "popup_failed_to_open"
  | "popup_closed"
  | "interaction_required"
  | "access_denied"
  | "timeout"
  | "unavailable"
  | "unknown";

export class IdentityGatewayError extends Error {
  readonly type: IdentityErrorType;

  constructor(type: IdentityErrorType, message: string) {
    super(message);
    this.name = "IdentityGatewayError";
    this.type = type;
  }
}

export type GoogleConnectFailure = "popup-blocked" | "cancelled" | "denied" | "unavailable" | "failed";

const CONNECT_MESSAGES: Record<GoogleConnectFailure, string> = {
  "popup-blocked": "Your browser blocked the Google sign-in popup. Allow popups for this site, then click Connect Google again.",
  cancelled: "Google sign-in was cancelled.",
  denied: "twain needs access to the Google Drive files you pick. Connect again and leave the Drive permission ticked.",
  unavailable: "Couldn't reach Google sign-in. Check your connection and try again.",
  failed: "Google sign-in failed. Try again.",
};

export class GoogleConnectError extends Error {
  readonly reason: GoogleConnectFailure;

  constructor(reason: GoogleConnectFailure, message: string = CONNECT_MESSAGES[reason]) {
    super(message);
    this.name = "GoogleConnectError";
    this.reason = reason;
  }
}

export function toConnectError(err: unknown): GoogleConnectError {
  if (err instanceof GoogleConnectError) return err;
  if (err instanceof IdentityGatewayError) {
    switch (err.type) {
      case "popup_failed_to_open":
        return new GoogleConnectError("popup-blocked");
      case "popup_closed":
        return new GoogleConnectError("cancelled");
      case "access_denied":
        return new GoogleConnectError("denied");
      case "unavailable":
        return new GoogleConnectError("unavailable");
      case "interaction_required":
      case "timeout":
      case "unknown":
        return new GoogleConnectError("failed");
      default: {
        const _exhaustive: never = err.type;
        return _exhaustive;
      }
    }
  }
  return new GoogleConnectError("failed");
}

export function describeGoogleError(err: unknown): string {
  if (err instanceof GoogleConnectError || err instanceof GoogleApiError) return err.message;
  if (err instanceof IdentityGatewayError) return toConnectError(err).message;
  if (err instanceof CredentialError) return err.message;
  return err instanceof Error ? scrubUrls(err.message) : "Something went wrong talking to Google.";
}

/** Pauses runs on silent token failure instead of failing them. */
export function needsGestureError(message = "Google needs you to reconnect."): CredentialError {
  return new CredentialError("gdrive", "needs-user-gesture", message);
}

export type GoogleApiErrorKind = "unauthorized" | "forbidden" | "not_found" | "rate_limited" | "server" | "network";

export class GoogleApiError extends Error {
  readonly kind: GoogleApiErrorKind;
  readonly status: number | null;

  constructor(args: { kind: GoogleApiErrorKind; status: number | null; message: string }) {
    super(scrubUrls(args.message));
    this.name = "GoogleApiError";
    this.kind = args.kind;
    this.status = args.status;
  }
}

export function googleApiErrorKind(status: number): GoogleApiErrorKind {
  if (status === 401) return "unauthorized";
  if (status === 403) return "forbidden";
  if (status === 404) return "not_found";
  if (status === 429) return "rate_limited";
  return "server";
}

const KIND_MESSAGES: Record<GoogleApiErrorKind, string> = {
  unauthorized: "Google sign-in expired. Reconnect Google and try again.",
  forbidden: "Google denied access. Pick the file again in the Google picker, or ask its owner to share it.",
  not_found: "Google couldn't find it. It may have been deleted, or twain wasn't given access to it.",
  rate_limited: "Google is rate-limiting requests. Wait a minute and try again.",
  server: "Google returned a server error. Try again shortly.",
  network: "Couldn't reach Google. Check your connection.",
};

/** `kind` overrides the status mapping (e.g. a 403 whose body reports rate limiting). */
export function mapGoogleHttpError(status: number, what: string, kind: GoogleApiErrorKind = googleApiErrorKind(status)): GoogleApiError {
  return new GoogleApiError({ kind, status, message: `Couldn't ${what} (HTTP ${status}). ${KIND_MESSAGES[kind]}` });
}

export function googleNetworkError(what: string): GoogleApiError {
  return new GoogleApiError({ kind: "network", status: null, message: `Couldn't ${what}. ${KIND_MESSAGES.network}` });
}

/**
 * 401 becomes `needs-user-gesture` (pauses the run until reconnected); 403 becomes `rejected`
 * (under `drive.file`, an unpicked file that reconnecting won't fix, failing only that sample).
 */
export function toCredentialError(err: GoogleApiError): CredentialError | GoogleApiError {
  if (err.kind === "unauthorized") {
    return new CredentialError("gdrive", "needs-user-gesture", `${err.message.replace(/ Reconnect Google and try again\.$/, "")} Reconnect Google, then resume.`);
  }
  if (err.kind === "forbidden") return new CredentialError("gdrive", "rejected", err.message);
  return err;
}

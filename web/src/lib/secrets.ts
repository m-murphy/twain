/**
 * The one detector for values that must never be stored in a run or shared in an export:
 * credentials, signed URLs and absolute local paths. Input-source provenance, the run manifest and
 * IndexedDB normalisation all use it, so they agree on what counts as a secret.
 */

/** Fragments that only appear in credentials, auth headers or signed URLs. */
const SECRET_PATTERN =
  /X-Amz-Signature|X-Amz-Credential|X-Goog-Signature|X-Goog-Credential|Signature=|access_token|refresh_token|token=|Authorization|Bearer\s/i;

/** A URL that carries a query string or fragment (where presigned signatures live). */
const URL_WITH_QUERY = /^[a-z][a-z0-9+.-]*:\/\/[^?#\s]*[?#]/i;

/** POSIX, home-relative, Windows drive, UNC and `file:` paths. */
const LOCAL_PATH = /^(\/|~\/|[A-Za-z]:[\\/]|\\\\|file:)/i;

/** True when `value` contains a credential, an auth header or a signed-URL parameter. */
export function containsSecret(value: string): boolean {
  return SECRET_PATTERN.test(value);
}

/** True when `value` is a URL with a query string or fragment. */
export function isUrlWithQuery(value: string): boolean {
  return URL_WITH_QUERY.test(value);
}

/** True when `value` is an absolute local path or a `file:` URL. */
export function isLocalPath(value: string): boolean {
  return LOCAL_PATH.test(value);
}

/** True when a link is safe to keep: no secret fragments, no query string, not a local path. */
export function isShareableUrl(value: string): boolean {
  return !containsSecret(value) && !isUrlWithQuery(value) && !isLocalPath(value);
}

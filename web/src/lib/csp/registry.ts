/**
 * Remote origin registry: the only place twain declares which remote origins
 * the page may talk to. The CSP in `_headers` and the `<meta>` tag, the
 * app-side `isOriginAllowed` check, and the README's origin list all derive
 * from this file. Do not add an `https:` wildcard: `connect-src` is twain's
 * guard against data leaving the device. Self-hosters add their own endpoints
 * with `VITE_EXTRA_CONNECT_ORIGINS`.
 */

export type RemoteDirective = "connect-src" | "script-src" | "frame-src" | "img-src";

export type Integration = "basespace" | "s3" | "google" | "ena";

export interface RemoteOrigin {
  directive: RemoteDirective;
  source: string;
  integration: Integration;
  reason: string;
}

export const REMOTE_ORIGINS: readonly RemoteOrigin[] = [
  // BaseSpace
  {
    directive: "connect-src",
    source: "https://twain-basespace-auth.cloudflare-35b.workers.dev",
    integration: "basespace",
    reason: "OAuth token exchange proxy for BaseSpace sign-in (holds the client secret).",
  },
  {
    directive: "connect-src",
    source: "https://*.basespace.illumina.com",
    integration: "basespace",
    reason: "BaseSpace API in every region (projects, biosamples, file listings, presigned content URLs).",
  },
  {
    directive: "connect-src",
    source: "https://*.amazonaws.com",
    integration: "basespace",
    reason:
      "BaseSpace file content is served from presigned S3 URLs; also covers AWS S3 buckets in all regions with virtual-hosted and path-style addressing.",
  },

  // S3-compatible storage (presigned URLs)
  {
    directive: "connect-src",
    source: "https://*.r2.cloudflarestorage.com",
    integration: "s3",
    reason: "Cloudflare R2 presigned URLs.",
  },
  {
    directive: "connect-src",
    source: "https://storage.googleapis.com",
    integration: "s3",
    reason: "Google Cloud Storage presigned URLs, path-style.",
  },
  {
    directive: "connect-src",
    source: "https://*.storage.googleapis.com",
    integration: "s3",
    reason: "Google Cloud Storage presigned URLs, virtual-hosted style.",
  },

  // Google Drive + Sheets
  {
    directive: "connect-src",
    source: "https://www.googleapis.com",
    integration: "google",
    reason: "Google Drive API (file listing, FASTQ download, export upload).",
  },
  {
    directive: "connect-src",
    source: "https://sheets.googleapis.com",
    integration: "google",
    reason: "Google Sheets API (read sample sheets).",
  },
  {
    directive: "connect-src",
    source: "https://oauth2.googleapis.com",
    integration: "google",
    reason: "Google OAuth token endpoint.",
  },
  {
    directive: "connect-src",
    source: "https://accounts.google.com",
    integration: "google",
    reason: "Google Identity Services token client.",
  },
  {
    directive: "script-src",
    source: "https://accounts.google.com/gsi/client",
    integration: "google",
    reason: "Google Identity Services sign-in library.",
  },
  {
    directive: "script-src",
    source: "https://apis.google.com",
    integration: "google",
    reason: "Google API loader for the Drive Picker.",
  },
  {
    directive: "frame-src",
    source: "https://accounts.google.com",
    integration: "google",
    reason: "Google sign-in and consent popup frames.",
  },
  {
    directive: "frame-src",
    source: "https://docs.google.com",
    integration: "google",
    reason: "Google Drive Picker frame.",
  },
  {
    directive: "frame-src",
    source: "https://drive.google.com",
    integration: "google",
    reason: "Google Drive Picker frame.",
  },
  {
    directive: "img-src",
    source: "https://*.googleusercontent.com",
    integration: "google",
    reason: "Google account avatars and Drive file thumbnails.",
  },

  // ENA
  {
    directive: "connect-src",
    source: "https://www.ebi.ac.uk",
    integration: "ena",
    reason: "ENA Portal and Browser APIs (accession lookup, run file reports).",
  },
  {
    directive: "connect-src",
    source: "https://ftp.sra.ebi.ac.uk",
    integration: "ena",
    reason: "ENA FASTQ downloads over HTTPS.",
  },
];

/** Directive order and sources that are not remote origins. */
export const BASE_DIRECTIVES: ReadonlyArray<readonly [string, readonly string[]]> = [
  ["default-src", ["'self'"]],
  ["script-src", ["'self'", "'wasm-unsafe-eval'"]],
  ["worker-src", ["'self'", "blob:"]],
  ["style-src", ["'self'", "'unsafe-inline'"]],
  ["img-src", ["'self'", "data:", "blob:"]],
  ["connect-src", ["'self'"]],
  ["frame-src", ["'self'"]],
  ["font-src", ["'self'"]],
  ["object-src", ["'none'"]],
  ["base-uri", ["'self'"]],
  ["frame-ancestors", ["'none'"]],
];

/** Directives a `<meta>` CSP cannot carry; they only go in `_headers`. */
export const HEADER_ONLY_DIRECTIVES: ReadonlySet<string> = new Set(["frame-ancestors"]);

/** Non-CSP response headers shipped in `_headers`. */
export const OTHER_HEADERS: ReadonlyArray<readonly [string, string]> = [
  ["X-Content-Type-Options", "nosniff"],
  // Send only the origin on cross-origin requests so Google Identity Services and HTTP-referrer-restricted
  // Picker API keys can verify twain's origin; FASTQ downloads and analytics still pass `no-referrer` per request.
  ["Referrer-Policy", "strict-origin-when-cross-origin"],
  ["Permissions-Policy", "camera=(), microphone=(), geolocation=()"],
];

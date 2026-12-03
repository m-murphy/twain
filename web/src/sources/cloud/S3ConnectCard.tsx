import { useRef, useState } from "react";
import { Database, Loader2, PlugZap, ShieldCheck } from "lucide-react";
import type { FetchDiagnosis } from "../../lib/cloud/fetchDiagnosis";
import { createS3Client } from "../../lib/s3/client";
import { testS3Connection } from "../../lib/s3/connectionCheck";
import { isS3ProviderId, normalizeConnection, s3ConnectionProfiles, type S3ConnectionProfile } from "../../lib/s3/connectionProfiles";
import { s3CredentialSession } from "../../lib/s3/credentialSession";
import { parsePrefixInput } from "../../lib/s3/prefixBrowser";
import { DEFAULT_REGION, resolveConnection, S3ConfigError, type S3Connection, type S3ProviderId } from "../../lib/s3/providers";
import { DiagnosisSummary } from "./DiagnosisSummary";

interface ProviderOption {
  id: S3ProviderId;
  label: string;
  hint: string;
}

const PROVIDERS: readonly ProviderOption[] = [
  { id: "aws", label: "AWS S3", hint: "Virtual-hosted addressing in your bucket's region." },
  { id: "r2", label: "Cloudflare R2", hint: "Uses <account>.r2.cloudflarestorage.com with region auto." },
  { id: "gcs", label: "Google Cloud Storage (HMAC)", hint: "XML API at storage.googleapis.com with an HMAC key." },
  { id: "minio", label: "MinIO", hint: "Your HTTPS endpoint, path-style addressing." },
  { id: "custom", label: "Custom endpoint", hint: "Any S3-compatible HTTPS endpoint, path-style addressing." },
];

export interface S3ConnectCardProps {
  /** Pre-fills the non-secret fields (a saved profile). */
  profile?: S3ConnectionProfile;
  /** Message shown above the form, e.g. why a reconnect is needed. */
  notice?: string;
  onConnected(connectionId: string, startPrefix: string): void;
  onCancel?: () => void;
}

/** Local datetime-input value → epoch ms, or undefined. */
function parseExpiry(value: string): number | undefined {
  if (!value) return undefined;
  const t = new Date(value).getTime();
  return Number.isFinite(t) ? t : undefined;
}

/**
 * Connect card for "S3-compatible bucket": provider profile, bucket and location, keys, optional
 * expiry and tab-scoped "remember". Keys stay in this component's state until they move into the
 * credential session; nothing here writes them anywhere else.
 */
export function S3ConnectCard({ profile, notice, onConnected, onCancel }: S3ConnectCardProps) {
  const saved = s3ConnectionProfiles.list();
  const [provider, setProvider] = useState<S3ProviderId>(profile?.connection.provider ?? "aws");
  const [bucket, setBucket] = useState(profile?.connection.bucket ?? "");
  const [region, setRegion] = useState(profile?.connection.region ?? "");
  const [endpoint, setEndpoint] = useState(profile?.connection.endpoint ?? "");
  const [accountId, setAccountId] = useState(profile?.connection.accountId ?? "");
  const [startPrefix, setStartPrefix] = useState(profile?.lastPrefix ?? "");
  const [accessKeyId, setAccessKeyId] = useState("");
  const [secretAccessKey, setSecretAccessKey] = useState("");
  const [sessionToken, setSessionToken] = useState("");
  const [expiry, setExpiry] = useState("");
  const [remember, setRemember] = useState(false);
  const [testing, setTesting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [diagnosis, setDiagnosis] = useState<FetchDiagnosis | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  const option = PROVIDERS.find((p) => p.id === provider) ?? PROVIDERS[0]!;
  const usesRegion = provider === "aws" || provider === "minio" || provider === "custom";
  const usesEndpoint = provider === "minio" || provider === "custom";

  function loadProfile(p: S3ConnectionProfile) {
    setProvider(p.connection.provider);
    setBucket(p.connection.bucket);
    setRegion(p.connection.region ?? "");
    setEndpoint(p.connection.endpoint ?? "");
    setAccountId(p.connection.accountId ?? "");
    setStartPrefix(p.lastPrefix);
    setDiagnosis(null);
    setFormError(null);
  }

  /** A pasted `s3://bucket/prefix/` in the bucket field fills both. */
  function onBucketInput(value: string) {
    const m = /^s3:\/\/([^/\s]+)(\/.*)?$/i.exec(value.trim());
    if (m) {
      setBucket(m[1]!);
      if (m[2] && m[2] !== "/") setStartPrefix(m[2].replace(/^\/+/, ""));
    } else {
      setBucket(value);
    }
  }

  async function connect() {
    setFormError(null);
    setDiagnosis(null);
    const connection: S3Connection = normalizeConnection({ provider, bucket, region, endpoint, accountId });
    const expiresAt = parseExpiry(expiry);
    const credentials = { accessKeyId: accessKeyId.trim(), secretAccessKey: secretAccessKey.trim(), sessionToken: sessionToken.trim() || undefined };
    const prefix = parsePrefixInput(startPrefix, connection.bucket);
    try {
      resolveConnection(connection);
      if (!credentials.accessKeyId) throw new S3ConfigError("Enter an access key ID");
      if (!credentials.secretAccessKey) throw new S3ConfigError("Enter a secret access key");
      if (!prefix.ok) throw new S3ConfigError(prefix.error);
      if (expiresAt !== undefined && expiresAt <= Date.now()) throw new S3ConfigError("The expiry you entered is in the past. These credentials have expired; get fresh ones.");
    } catch (err) {
      setFormError(err instanceof S3ConfigError ? err.message : "Check the connection details.");
      return;
    }

    abortRef.current?.abort();
    const ctl = new AbortController();
    abortRef.current = ctl;
    setTesting(true);
    try {
      const doFetch = globalThis.fetch.bind(globalThis);
      const client = createS3Client({ connection, credentials, fetch: doFetch });
      const result = await testS3Connection({ client, connection, fetch: doFetch, signal: ctl.signal, prefix: prefix.prefix || undefined });
      if (ctl.signal.aborted) return;
      if (!result.ok) {
        setDiagnosis(result.diagnosis);
        return;
      }
      const info = s3CredentialSession.connect({ connection, credentials, expiresAt, remember });
      s3ConnectionProfiles.save(connection, { lastPrefix: prefix.prefix });
      setSecretAccessKey("");
      setSessionToken("");
      onConnected(info.connectionId, prefix.prefix);
    } catch (err) {
      if (!ctl.signal.aborted) setFormError(err instanceof S3ConfigError ? err.message : "The connection test failed unexpectedly.");
    } finally {
      if (abortRef.current === ctl) setTesting(false);
    }
  }

  return (
    <div className="bs-panel">
      <div className="bs-header">
        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <Database size={16} style={{ color: "var(--brand)" }} />
          <span style={{ fontWeight: 600, fontSize: 13.5 }}>Connect an S3-compatible bucket</span>
        </div>
        <span className="pill brand">Read-only</span>
      </div>

      {notice && <div className="alert-banner warn">{notice}</div>}

      {saved.length > 0 && (
        <div className="field">
          <label htmlFor="s3-saved">Saved connection</label>
          <select
            id="s3-saved"
            value={saved.find((p) => p.connection.bucket === bucket && p.connection.provider === provider)?.id ?? ""}
            onChange={(e) => {
              const p = saved.find((x) => x.id === e.target.value);
              if (p) loadProfile(p);
            }}
          >
            <option value="">New connection…</option>
            {saved.map((p) => (
              <option key={p.id} value={p.id}>
                {PROVIDERS.find((o) => o.id === p.connection.provider)?.label ?? p.connection.provider} · {p.connection.bucket}
              </option>
            ))}
          </select>
        </div>
      )}

      <div className="form-grid-2">
        <div className="field">
          <label htmlFor="s3-provider">Provider</label>
          <select id="s3-provider" value={provider} onChange={(e) => {
              const next = e.target.value;
              if (isS3ProviderId(next)) setProvider(next);
            }}>
            {PROVIDERS.map((p) => (
              <option key={p.id} value={p.id}>
                {p.label}
              </option>
            ))}
          </select>
          <span className="hint">{option.hint}</span>
        </div>
        <div className="field">
          <label htmlFor="s3-bucket">Bucket</label>
          <input
            id="s3-bucket"
            type="text"
            value={bucket}
            onChange={(e) => onBucketInput(e.target.value)}
            placeholder="my-sequencing-bucket or s3://bucket/prefix/"
            spellCheck={false}
            autoComplete="off"
          />
        </div>
        {provider === "r2" && (
          <div className="field">
            <label htmlFor="s3-account">Account ID</label>
            <input id="s3-account" type="text" value={accountId} onChange={(e) => setAccountId(e.target.value)} spellCheck={false} autoComplete="off" />
          </div>
        )}
        {usesEndpoint && (
          <div className="field">
            <label htmlFor="s3-endpoint">Endpoint</label>
            <input
              id="s3-endpoint"
              type="text"
              value={endpoint}
              onChange={(e) => setEndpoint(e.target.value)}
              placeholder="https://minio.example.org:9000"
              spellCheck={false}
              autoComplete="off"
            />
          </div>
        )}
        {usesRegion && (
          <div className="field">
            <label htmlFor="s3-region">Region</label>
            <input id="s3-region" type="text" value={region} onChange={(e) => setRegion(e.target.value)} placeholder={DEFAULT_REGION} spellCheck={false} autoComplete="off" />
          </div>
        )}
        <div className="field">
          <label htmlFor="s3-prefix">
            Start at prefix <span className="hint">optional</span>
          </label>
          <input
            id="s3-prefix"
            type="text"
            value={startPrefix}
            onChange={(e) => setStartPrefix(e.target.value)}
            placeholder="deliveries/2026-11/"
            spellCheck={false}
            autoComplete="off"
          />
        </div>
      </div>

      <div className="form-grid-2">
        <div className="field">
          <label htmlFor="s3-access-key">Access key ID</label>
          <input id="s3-access-key" type="text" value={accessKeyId} onChange={(e) => setAccessKeyId(e.target.value)} spellCheck={false} autoComplete="off" />
        </div>
        <div className="field">
          <label htmlFor="s3-secret">Secret access key</label>
          <input
            id="s3-secret"
            type="password"
            className="s3-secret-input"
            value={secretAccessKey}
            onChange={(e) => setSecretAccessKey(e.target.value)}
            spellCheck={false}
            autoComplete="off"
          />
        </div>
        <div className="field">
          <label htmlFor="s3-token">
            Session token <span className="hint">optional, for STS keys</span>
          </label>
          <input
            id="s3-token"
            type="password"
            className="s3-secret-input"
            value={sessionToken}
            onChange={(e) => setSessionToken(e.target.value)}
            spellCheck={false}
            autoComplete="off"
          />
        </div>
        <div className="field">
          <label htmlFor="s3-expiry">
            Credentials expire at <span className="hint">optional</span>
          </label>
          <input id="s3-expiry" type="datetime-local" className="s3-secret-input" value={expiry} onChange={(e) => setExpiry(e.target.value)} />
        </div>
      </div>

      <label className="s3-check">
        <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} />
        Remember keys for this tab (kept in session storage until the tab closes or you disconnect)
      </label>

      <div className="cloud-hint s3-privacy">
        <ShieldCheck size={13} /> Keys stay in this browser tab. twain signs each request locally and never sends your keys to a
        twain server, saves them to the browser database, writes them into run records or provenance, or puts them in the URL. Only
        the provider, bucket, endpoint, region and last folder are saved for next time.
      </div>

      {formError && <div className="alert-banner err">{formError}</div>}
      {diagnosis && <DiagnosisSummary items={[{ name: bucket, diagnosis }]} access="read-only" />}

      <div className="bs-select-bar">
        <span />
        <div style={{ display: "flex", gap: 8 }}>
          {onCancel && (
            <button type="button" className="btn ghost" onClick={onCancel} disabled={testing}>
              Cancel
            </button>
          )}
          <button type="button" className="btn primary" onClick={() => void connect()} disabled={testing || !bucket.trim()}>
            {testing ? <Loader2 size={14} className="spin" /> : <PlugZap size={14} />} {testing ? "Testing…" : "Test connection"}
          </button>
        </div>
      </div>
    </div>
  );
}

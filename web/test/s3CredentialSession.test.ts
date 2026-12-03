import { describe, expect, it } from "vitest";
import { connectionIdFor } from "../src/lib/s3/connectionProfiles";
import { createS3CredentialSession, CREDENTIAL_SESSION_KEY, type S3CredentialSessionDeps } from "../src/lib/s3/credentialSession";
import type { S3Connection } from "../src/lib/s3/providers";
import { memoryStorage } from "./fixtures/memoryStorage";

const MINIO: S3Connection = { provider: "minio", bucket: "seq-runs", endpoint: "https://minio.lab.example:9000" };
const CREDS = { accessKeyId: "AKIDEXAMPLE0001", secretAccessKey: "s3cr3t/SECRET+value", sessionToken: "SESSIONtoken==" };
const T0 = Date.UTC(2026, 11, 3, 10, 0, 0);
const HOUR = 3_600_000;

function setup(over: Partial<S3CredentialSessionDeps> = {}) {
  const session = memoryStorage();
  const requests: string[] = [];
  const fetch = (async (input: RequestInfo | URL) => {
    requests.push(String(input));
    return new Response(null, { status: 200 });
  }) as typeof globalThis.fetch;
  let now = T0;
  const deps: S3CredentialSessionDeps = {
    sessionStorage: () => session,
    fetch: () => fetch,
    now: () => now,
    isOriginAllowed: () => true,
    ...over,
  };
  return { store: createS3CredentialSession(deps), deps, session, requests, setNow: (t: number) => (now = t) };
}

describe("S3 credential session", () => {
  it("keeps credentials in memory only by default, keyed by connectionId", () => {
    const { store, session } = setup();
    const info = store.connect({ connection: MINIO, credentials: CREDS });
    expect(info.connectionId).toBe(connectionIdFor(MINIO));
    expect(store.getCredentials(info.connectionId)).toEqual(CREDS);
    expect(session.length).toBe(0);
  });

  it("exposes non-secret info without the keys", () => {
    const { store } = setup();
    const { connectionId } = store.connect({ connection: MINIO, credentials: CREDS, expiresAt: T0 + 5 * HOUR });
    const info = store.get(connectionId);
    expect(info).toMatchObject({ connectionId, connection: MINIO, expiresAt: T0 + 5 * HOUR, remember: false, hasSessionToken: true });
    expect(JSON.stringify(info)).not.toMatch(/AKIDEXAMPLE|s3cr3t|SESSIONtoken/);
    expect(JSON.stringify(store.list())).not.toMatch(/AKIDEXAMPLE|s3cr3t|SESSIONtoken/);
  });

  it("remembers credentials for the tab only when asked, and restores them after a reload", () => {
    const { store, session, deps } = setup();
    const { connectionId } = store.connect({ connection: MINIO, credentials: CREDS, remember: true });
    expect(session.getItem(CREDENTIAL_SESSION_KEY)).toContain("seq-runs");

    const reloaded = createS3CredentialSession(deps);
    expect(reloaded.getCredentials(connectionId)).toEqual(CREDS);
    expect(reloaded.get(connectionId)?.remember).toBe(true);
  });

  it("forgets a remembered entry when reconnecting without remember", () => {
    const { store, session } = setup();
    store.connect({ connection: MINIO, credentials: CREDS, remember: true });
    store.connect({ connection: MINIO, credentials: CREDS, remember: false });
    expect(session.getItem(CREDENTIAL_SESSION_KEY) ?? "").not.toMatch(/AKIDEXAMPLE|s3cr3t/);
  });

  it("disconnect wipes memory and sessionStorage", () => {
    const { store, session, deps } = setup();
    const a = store.connect({ connection: MINIO, credentials: CREDS, remember: true });
    store.disconnect(a.connectionId);
    expect(store.getCredentials(a.connectionId)).toBeUndefined();
    expect(store.getClient(a.connectionId)).toBeUndefined();
    expect(session.getItem(CREDENTIAL_SESSION_KEY) ?? "").not.toMatch(/AKIDEXAMPLE|s3cr3t/);
    expect(createS3CredentialSession(deps).getCredentials(a.connectionId)).toBeUndefined();
  });

  it("disconnectAll wipes every connection", () => {
    const { store, session } = setup();
    store.connect({ connection: MINIO, credentials: CREDS, remember: true });
    store.connect({ connection: { ...MINIO, bucket: "other-bucket" }, credentials: CREDS });
    store.disconnectAll();
    expect(store.list()).toEqual([]);
    expect(session.getItem(CREDENTIAL_SESSION_KEY)).toBeNull();
  });

  it("never writes to localStorage", () => {
    const local = memoryStorage();
    const g = globalThis as { localStorage?: Storage };
    const prev = g.localStorage;
    g.localStorage = local;
    try {
      const { store } = setup();
      store.connect({ connection: MINIO, credentials: CREDS, remember: true });
      expect(local.length).toBe(0);
    } finally {
      g.localStorage = prev;
    }
  });

  it("ignores a corrupt sessionStorage entry", () => {
    const { session, deps } = setup();
    session.setItem(CREDENTIAL_SESSION_KEY, "{not json");
    expect(createS3CredentialSession(deps).list()).toEqual([]);
    session.setItem(CREDENTIAL_SESSION_KEY, JSON.stringify({ v: 1, entries: { x: { connection: MINIO, credentials: { accessKeyId: 1 } } } }));
    expect(createS3CredentialSession(deps).list()).toEqual([]);
    const bogus = { connection: { ...MINIO, provider: "ftp" }, credentials: CREDS };
    session.setItem(CREDENTIAL_SESSION_KEY, JSON.stringify({ v: 1, entries: { x: bogus } }));
    expect(createS3CredentialSession(deps).list()).toEqual([]);
  });

  it("rejects an invalid connection or missing keys without echoing secrets", () => {
    const { store } = setup();
    expect(() => store.connect({ connection: { ...MINIO, endpoint: "http://minio.local" }, credentials: CREDS })).toThrow(/https/);
    let message = "";
    try {
      store.connect({ connection: MINIO, credentials: { accessKeyId: "AKIDEXAMPLE0001", secretAccessKey: " " } });
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toMatch(/secret access key/i);
    expect(message).not.toContain("AKIDEXAMPLE0001");
  });

  it("reports expiry status from the user-entered expiry", () => {
    const { store, setNow } = setup();
    const { connectionId } = store.connect({ connection: MINIO, credentials: CREDS, expiresAt: T0 + 3 * HOUR });
    expect(store.status(connectionId).state).toBe("connected");
    setNow(T0 + 2.5 * HOUR);
    expect(store.status(connectionId)).toMatchObject({ state: "expiring-soon", expiresAt: T0 + 3 * HOUR });
    setNow(T0 + 3 * HOUR + 1);
    expect(store.status(connectionId).state).toBe("expired");
    expect(store.status("s3c_unknown").state).toBe("disconnected");
  });

  it("marks a connection as needing reconnect until fresh keys arrive", () => {
    const { store } = setup();
    const { connectionId } = store.connect({ connection: MINIO, credentials: CREDS });
    store.markNeedsReconnect(connectionId, "rejected");
    expect(store.status(connectionId)).toMatchObject({ state: "needs-reconnect", reason: "rejected" });
    store.connect({ connection: MINIO, credentials: { ...CREDS, secretAccessKey: "fresh" } });
    expect(store.status(connectionId).state).toBe("connected");
  });

  it("hands out one cached client per connection, replaced on reconnect", async () => {
    const { store, requests } = setup();
    const { connectionId } = store.connect({ connection: MINIO, credentials: CREDS });
    const client = store.getClient(connectionId)!;
    expect(store.getClient(connectionId)).toBe(client);
    await client.headBucket();
    expect(requests[0]).toMatch(/^https:\/\/minio\.lab\.example:9000\/seq-runs\?/);
    store.connect({ connection: MINIO, credentials: CREDS });
    expect(store.getClient(connectionId)).not.toBe(client);
  });

  it("notifies subscribers on change", () => {
    const { store } = setup();
    let calls = 0;
    const off = store.subscribe(() => calls++);
    const { connectionId } = store.connect({ connection: MINIO, credentials: CREDS });
    store.markNeedsReconnect(connectionId, "expired");
    store.disconnect(connectionId);
    off();
    store.connect({ connection: MINIO, credentials: CREDS });
    expect(calls).toBe(3);
  });
});

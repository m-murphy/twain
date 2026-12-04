import { describe, expect, it } from "vitest";
import { dispatchWithResolvers, type PausedState } from "../src/engine/remoteDispatch";
import { needsGestureError } from "../src/lib/google/errors";
import type { PickedItem } from "../src/lib/google/picker";
import {
  IdentityGatewayError,
  createGoogleSession,
  type GoogleTokenResponse,
  type IdentityGateway,
} from "../src/lib/google/session";
import { buildInputSources, inputSourcesProvenanceJson } from "../src/lib/inputSources";
import { RemoteFetchError } from "../src/lib/remote/fetchPipeline";
import { CredentialError, type WorkerFastqInput } from "../src/lib/remote/fetchPlan";
import { getReconnect, pauseBanner, reconnectAndResume } from "../src/lib/remote/reconnect";
import { buildResolverRegistry, resolverRegistry } from "../src/lib/remote/resolverRegistry";
import { createGDriveReconnect, createGDriveResolver } from "../src/lib/remote/resolvers/gdrive";
import { addDrivePicks, commonDriveParent, driveStagePayload } from "../src/sources/gdriveSelection";
import { matchStagePayload } from "../src/sources/staging";
import { isRemoteFastq, type FastqInput, type GDriveRemoteFastq, type InputSourceRecord } from "../src/types";
import { memoryStorage } from "./fixtures/memoryStorage";

const noSleep = { sleep: async () => {}, random: () => 0 };

// ---------------------------------------------------------------------------
// gdrive resolver
// ---------------------------------------------------------------------------

const desc: GDriveRemoteFastq = {
  kind: "gdrive",
  fileId: "F1",
  name: "S1_S1_L001_R1_001.fastq.gz",
  size: 1234,
  parentId: "folder-1",
};

function fakeSession(token: string | Error = "tok-1") {
  const asked: number[] = [];
  let current = token;
  return {
    asked,
    set(next: string | Error) {
      current = next;
    },
    session: {
      async getAccessToken({ minValiditySeconds }: { minValiditySeconds: number }) {
        asked.push(minValiditySeconds);
        if (current instanceof Error) throw current;
        return current;
      },
    },
  };
}

function metaFetch(
  status = 200,
  body: unknown = { id: "F1", name: desc.name, mimeType: "application/gzip", size: "1234", md5Checksum: "ABCDEF0123" }
) {
  const calls: { url: string; headers: Headers }[] = [];
  const fn = async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), headers: new Headers(init?.headers) });
    return new Response(JSON.stringify(body), { status });
  };
  return { fn: fn as typeof fetch, calls };
}

describe("gdrive resolver", () => {
  it("is discovered from the plug-in directory", () => {
    expect(resolverRegistry.kinds()).toContain("gdrive");
  });

  it("plans an alt=media download with a bearer token and Drive's size and MD5", async () => {
    const s = fakeSession("tok-1");
    const f = metaFetch();
    const r = createGDriveResolver({ session: s.session, fetch: f.fn, retry: noSleep });
    const plan = await r.resolve(desc, { purpose: "download" });
    expect(plan).toEqual({
      url: "https://www.googleapis.com/drive/v3/files/F1?alt=media&supportsAllDrives=true",
      headers: { Authorization: "Bearer tok-1" },
      expected: { bytes: 1234, md5: "abcdef0123" },
      displayName: "S1_S1_L001_R1_001.fastq.gz",
    });
    expect(new URL(f.calls[0]!.url).searchParams.get("supportsAllDrives")).toBe("true");
    expect(f.calls[0]!.headers.get("Authorization")).toBe("Bearer tok-1");
  });

  it("sends the resource key on metadata and media requests", async () => {
    const f = metaFetch();
    const r = createGDriveResolver({ session: fakeSession().session, fetch: f.fn, retry: noSleep });
    const plan = await r.resolve({ ...desc, resourceKey: "rk-1" }, { purpose: "download" });
    expect(plan.headers?.["X-Goog-Drive-Resource-Keys"]).toBe("F1/rk-1");
    expect(f.calls[0]!.headers.get("X-Goog-Drive-Resource-Keys")).toBe("F1/rk-1");
  });

  it("omits MD5 when Drive has none and falls back to the picked size", async () => {
    const f = metaFetch(200, { id: "F1", name: desc.name, mimeType: "application/gzip" });
    const r = createGDriveResolver({ session: fakeSession().session, fetch: f.fn, retry: noSleep });
    const plan = await r.resolve(desc, { purpose: "download" });
    expect(plan.expected).toEqual({ bytes: 1234 });
  });

  it("probes without a metadata call", async () => {
    const f = metaFetch();
    const r = createGDriveResolver({ session: fakeSession().session, fetch: f.fn, retry: noSleep });
    const plan = await r.resolve(desc, { purpose: "probe" });
    expect(plan.url).toBe("https://www.googleapis.com/drive/v3/files/F1?alt=media&supportsAllDrives=true");
    expect(f.calls).toHaveLength(0);
  });

  it("refreshes for at least 10 minutes and resolves with the replaced token", async () => {
    const s = fakeSession("old");
    const r = createGDriveResolver({ session: s.session, fetch: metaFetch().fn, retry: noSleep });
    s.set("new");
    await r.refreshBeforeDispatch!([desc], {});
    expect(s.asked).toContain(600);
    const plan = await r.resolve(desc, { purpose: "download" });
    expect(plan.headers?.Authorization).toBe("Bearer new");
  });

  it("surfaces a needed click as the foundation's needs-user-gesture CredentialError", async () => {
    const s = fakeSession(needsGestureError());
    const r = createGDriveResolver({ session: s.session, fetch: metaFetch().fn, retry: noSleep });
    const err = await r.refreshBeforeDispatch!([desc], {}).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CredentialError);
    expect(err).toMatchObject({ kind: "gdrive", reason: "needs-user-gesture" });
    await expect(r.resolve(desc, { purpose: "probe" })).rejects.toMatchObject({ reason: "needs-user-gesture" });
  });

  it.each([
    [401, "needs-user-gesture"],
    [403, "rejected"],
  ] as const)("maps metadata HTTP %i to a %s CredentialError", async (status, reason) => {
    const r = createGDriveResolver({ session: fakeSession().session, fetch: metaFetch(status, {}).fn, retry: noSleep });
    const err = await r.resolve(desc, { purpose: "download" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CredentialError);
    expect(err).toMatchObject({ kind: "gdrive", reason });
    expect(String((err as Error).message)).toContain(desc.name);
  });

  it("invalidates the refused token on a 401 (not on a 403), so a reconnect replaces it", async () => {
    for (const [status, expected] of [
      [401, ["tok-1"]],
      [403, []],
    ] as const) {
      const invalidated: string[] = [];
      const s = fakeSession("tok-1");
      const session = { ...s.session, invalidateAccessToken: (t: string) => void invalidated.push(t) };
      const r = createGDriveResolver({ session, fetch: metaFetch(status, {}).fn, retry: noSleep });
      await r.resolve(desc, { purpose: "download" }).catch(() => {});
      expect(invalidated).toEqual(expected);
    }
  });

  it("fails a removed file with a non-retryable error naming the file and status", async () => {
    const r = createGDriveResolver({ session: fakeSession().session, fetch: metaFetch(404, {}).fn, retry: noSleep });
    const err = await r.resolve(desc, { purpose: "download" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RemoteFetchError);
    expect(err).toMatchObject({ status: 404, retryable: false, displayName: desc.name });
  });

  it("records a secret-free gdrive:// input source with the parent folder", () => {
    const r = createGDriveResolver({ session: fakeSession().session });
    expect(r.toInputSource(desc)).toEqual({ uri: "gdrive://files/F1", attributes: { parent_id: "folder-1" } });
    expect(r.toInputSource({ ...desc, parentId: undefined })).toEqual({ uri: "gdrive://files/F1", attributes: {} });
  });

  it("links the parent folder in Google Drive", () => {
    const r = createGDriveResolver({ session: fakeSession().session });
    const record: InputSourceRecord = { sample: "S1", provider: "gdrive", mates: [], attributes: { parent_id: "folder-1" } };
    expect(r.presentInputSource!(record)).toEqual([
      { label: "Open folder in Google Drive", href: "https://drive.google.com/drive/folders/folder-1" },
    ]);
    expect(r.presentInputSource!({ ...record, attributes: {} })).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Drive FASTQ selection
// ---------------------------------------------------------------------------

const pick = (id: string, name: string, sizeBytes?: number, extra: Partial<PickedItem> = {}): PickedItem => ({
  id,
  name,
  mimeType: "application/gzip",
  ...(sizeBytes !== undefined ? { sizeBytes } : {}),
  parentId: "run-folder",
  ...extra,
});

describe("Drive FASTQ selection", () => {
  it("turns picks into secret-free gdrive descriptors and skips non-FASTQ files", () => {
    const { selection, skipped } = addDrivePicks([], [
      pick("1", "S1_R1_001.fastq.gz", 1000, { resourceKey: "rk" }),
      pick("2", "S1_R2_001.fq", undefined, { parentId: undefined }),
      pick("3", "SampleSheet.csv", 20, { mimeType: "text/plain" }),
    ]);
    expect(selection).toEqual([
      { kind: "gdrive", fileId: "1", name: "S1_R1_001.fastq.gz", size: 1000, resourceKey: "rk", parentId: "run-folder" },
      { kind: "gdrive", fileId: "2", name: "S1_R2_001.fq", size: null },
    ]);
    expect(skipped).toEqual(["SampleSheet.csv"]);
  });

  it("adds more picks to an existing selection without duplicating a file", () => {
    const first = addDrivePicks([], [pick("1", "A_R1.fastq.gz", 10)]).selection;
    const { selection } = addDrivePicks(first, [pick("1", "A_R1.fastq.gz", 10), pick("2", "A_R2.fastq.gz", 12)]);
    expect(selection.map((d) => d.fileId)).toEqual(["1", "2"]);
  });

  it("finds the common parent folder, or none when picks span folders", () => {
    const same = addDrivePicks([], [pick("1", "A_R1.fastq.gz"), pick("2", "A_R2.fastq.gz")]).selection;
    expect(commonDriveParent(same)).toBe("run-folder");
    const mixed = addDrivePicks(same, [pick("3", "B_R1.fastq.gz", 1, { parentId: "other" })]).selection;
    expect(commonDriveParent(mixed)).toBeNull();
    expect(commonDriveParent([])).toBeNull();
  });

  it("suggests the run name from the common folder name and records the folder name", () => {
    const sel = addDrivePicks([], [pick("1", "A_R1.fastq.gz", 5)]).selection;
    expect(driveStagePayload(sel, { folderName: "Run 42 / MAD4HatTeR" })).toEqual({
      files: sel,
      sourceLabel: "Google Drive",
      suggestedRunName: "Run_42_MAD4HatTeR",
      inputSourceHints: { parent_name: "Run 42 / MAD4HatTeR" },
    });
    expect(driveStagePayload(sel, {})).toEqual({ files: sel, sourceLabel: "Google Drive" });
  });

  it("pairs Drive R1/R2 files and detects controls like the generic matcher", () => {
    const { selection } = addDrivePicks([], [
      pick("1", "SIMPLSEQ-10_S10_L001_R1_001.fastq.gz", 1000),
      pick("2", "SIMPLSEQ-10_S10_L001_R2_001.fastq.gz", 1100),
      pick("3", "SIMPLSEQ-NEG-CTRL_S4_L001_R1_001.fastq.gz", 500),
      pick("4", "SIMPLSEQ-NEG-CTRL_S4_L001_R2_001.fastq.gz", 500),
      pick("5", "Orphan_S9_L001_R1_001.fastq.gz", 200),
    ]);

    const res = matchStagePayload(driveStagePayload(selection, {}));
    expect(res.pairs).toHaveLength(2);
    expect(res.orphans).toEqual(["Orphan_S9_L001_R1_001.fastq.gz"]);
    expect(res.negCount).toBe(1);
    expect(res.totalBytes).toBe(3100);
    expect(isRemoteFastq(res.pairs[0]!.r1)).toBe(true);
    expect(res.pairs[0]!.r1).toMatchObject({ kind: "gdrive" });
  });

  it("records Drive file ids, names and the folder in input sources, never a token", () => {
    const { selection } = addDrivePicks([], [pick("f1", "S1_R1_001.fastq.gz", 10), pick("f2", "S1_R2_001.fastq.gz", 12)]);
    const { pairs } = matchStagePayload(driveStagePayload(selection, { folderName: "Run 42" }));
    const registry = buildResolverRegistry([createGDriveResolver({ session: fakeSession("ya29.secret-token").session })]);
    const [record] = buildInputSources(pairs, {}, registry);
    expect(record).toMatchObject({
      provider: "gdrive",
      mates: [
        { mate: 1, name: "S1_R1_001.fastq.gz", uri: "gdrive://files/f1", bytes: 10 },
        { mate: 2, name: "S1_R2_001.fastq.gz", uri: "gdrive://files/f2", bytes: 12 },
      ],
      attributes: { parent_id: "run-folder", parent_name: "Run 42" },
    });
    expect(inputSourcesProvenanceJson([record!])).not.toContain("ya29");
  });
});

// ---------------------------------------------------------------------------
// Drive run reconnect
// ---------------------------------------------------------------------------

const SCOPE = "openid email profile https://www.googleapis.com/auth/drive.file";
const HOUR_S = 3600;
type Reply = GoogleTokenResponse | IdentityGatewayError;

function fakeGateway(replies: Reply[]): IdentityGateway {
  return {
    async prepare() {},
    async requestToken() {
      const reply = replies.shift();
      if (!reply) throw new Error("unexpected token request");
      if (reply instanceof IdentityGatewayError) throw reply;
      return reply;
    },
    async revoke() {},
  };
}

const token = (access_token: string): GoogleTokenResponse => ({ access_token, expires_in: HOUR_S, scope: SCOPE });

const googleFetch = (async (input: RequestInfo | URL) => {
  const url = String(input);
  const body = url.includes("userinfo")
    ? { sub: "42", name: "Ada", email: "ada@example.org" }
    : { id: "x", name: "x", mimeType: "application/gzip", size: "10" };
  return new Response(JSON.stringify(body), { status: 200 });
}) as typeof fetch;

const fastqDesc = (name: string): GDriveRemoteFastq => ({ kind: "gdrive", fileId: name, name, size: 10 });
const item = (sample: string): { sample: string; inputs: FastqInput[] } => ({
  sample,
  inputs: [fastqDesc(`${sample}_R1.fastq.gz`), fastqDesc(`${sample}_R2.fastq.gz`)],
});

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

async function flushMicrotasks() {
  for (let i = 0; i < 8; i++) await Promise.resolve();
}

function bearer(input: WorkerFastqInput): string | undefined {
  return input instanceof File ? undefined : input.headers?.Authorization;
}

async function driveRun(samples: string[], signal?: AbortSignal) {
  let now = 1_000_000;
  const replies: Reply[] = [token("tok-1")];
  const storage = memoryStorage();
  const session = createGoogleSession({
    gateway: fakeGateway(replies),
    storage: () => storage,
    now: () => now,
    fetch: googleFetch,
    silentTimeoutMs: 50,
  });
  await session.connect();

  const registry = buildResolverRegistry([createGDriveResolver({ session, fetch: googleFetch, retry: noSleep })]);
  const gates = new Map(samples.map((s) => [s, deferred()]));
  const ran: { sample: string; auth: (string | undefined)[] }[] = [];
  let paused: PausedState | null = null;
  let pauseWaiter: ((state: PausedState) => void) | null = null;
  let ranWaiter: { count: number; resolve: () => void } | null = null;

  const done = dispatchWithResolvers({
    items: samples.map(item),
    concurrency: 2,
    registry,
    purpose: "download",
    ...(signal ? { signal } : {}),
    inputsOf: (it) => it.inputs,
    onPause: (p) => {
      paused = p;
      if (p && pauseWaiter) {
        const resolve = pauseWaiter;
        pauseWaiter = null;
        resolve(p);
      }
    },
    run: async (it, ctx) => {
      ran.push({ sample: it.sample, auth: ctx.inputs.map(bearer) });
      if (ranWaiter && ran.length >= ranWaiter.count) {
        const resolve = ranWaiter.resolve;
        ranWaiter = null;
        resolve();
      }
      await gates.get(it.sample)!.promise;
      return it.sample;
    },
  });

  const waitForRan = (count: number) =>
    ran.length >= count ? Promise.resolve() : new Promise<void>((resolve) => (ranWaiter = { count, resolve }));
  const waitForPause = () =>
    paused ? Promise.resolve(paused) : new Promise<PausedState>((resolve) => (pauseWaiter = resolve));

  return {
    session,
    done,
    ran,
    paused: () => paused,
    waitForRan,
    waitForPause,
    gate: (s: string) => gates.get(s)!.resolve(),
    reply: (r: Reply) => replies.push(r),
    expireToken: () => (now += (HOUR_S - 60) * 1000),
  };
}

describe("Drive run reconnect", () => {
  it("registers a Google reconnect for gdrive", () => {
    expect(getReconnect("gdrive")?.label).toBe("Google");
    expect(pauseBanner({ providerKind: "gdrive" })).toEqual({ title: "Reconnect Google to continue", action: "Reconnect Google" });
  });

  it("pauses when the token can't refresh silently, and Reconnect resumes the rest exactly once with a new token", async () => {
    const run = await driveRun(["A", "B", "C", "D", "E"]);
    await run.waitForRan(2);
    expect(run.ran.map((r) => r.sample)).toEqual(["A", "B"]);
    expect(run.ran[0]!.auth).toEqual(["Bearer tok-1", "Bearer tok-1"]);

    run.expireToken();
    run.reply(new IdentityGatewayError("popup_failed_to_open", "Popup blocked"));
    const pausePromise = run.waitForPause();
    run.gate("A");
    const paused = await pausePromise;
    expect(paused).toMatchObject({ providerKind: "gdrive" });
    expect(run.ran.map((r) => r.sample)).toEqual(["A", "B"]);

    // In-flight B finishes while paused; nothing new starts.
    run.gate("B");
    await flushMicrotasks();
    expect(run.ran.map((r) => r.sample)).toEqual(["A", "B"]);

    run.reply(token("tok-2"));
    await reconnectAndResume(paused, () => createGDriveReconnect(run.session));
    for (const s of ["C", "D", "E"]) run.gate(s);
    const results = await run.done;

    expect(results).toEqual(["A", "B", "C", "D", "E"].map((value) => ({ ok: true, value })));
    expect(run.ran.map((r) => r.sample).sort()).toEqual(["A", "B", "C", "D", "E"]);
    expect(run.ran.filter((r) => ["C", "D", "E"].includes(r.sample)).flatMap((r) => r.auth)).toEqual(Array(6).fill("Bearer tok-2"));
    expect(run.paused()).toBeNull();
  });

  it("stays paused when the user closes the reconnect popup", async () => {
    const run = await driveRun(["A", "B", "C"]);
    await run.waitForRan(2);
    run.expireToken();
    run.reply(new IdentityGatewayError("popup_failed_to_open", "Popup blocked"));
    const pausePromise = run.waitForPause();
    run.gate("A");
    const paused = await pausePromise;

    run.reply(new IdentityGatewayError("popup_closed", "Closed"));
    await expect(reconnectAndResume(paused, () => createGDriveReconnect(run.session))).rejects.toThrow();
    await flushMicrotasks();
    expect(run.paused()).toBe(paused);
    expect(run.ran.map((r) => r.sample)).toEqual(["A", "B"]);
  });

  it("cancelling while paused ends the run without dispatching (or downloading) anything else", async () => {
    const ac = new AbortController();
    const run = await driveRun(["A", "B", "C", "D"], ac.signal);
    await run.waitForRan(2);
    run.expireToken();
    run.reply(new IdentityGatewayError("popup_failed_to_open", "Popup blocked"));
    const pausePromise = run.waitForPause();
    run.gate("A");
    run.gate("B");
    expect(await pausePromise).not.toBeNull();

    ac.abort();
    await expect(run.done).rejects.toMatchObject({ name: "AbortError" });
    expect(run.ran.map((r) => r.sample)).toEqual(["A", "B"]);
  });
});

import { describe, expect, it } from "vitest";
import { dispatchWithResolvers, type PausedState } from "../src/engine/remoteDispatch";
import { IdentityGatewayError, createGoogleSession, type GoogleTokenResponse, type IdentityGateway } from "../src/lib/google/session";
import type { WorkerFastqInput } from "../src/lib/remote/fetchPlan";
import { getReconnect, pauseBanner, reconnectAndResume } from "../src/lib/remote/reconnect";
import { buildResolverRegistry } from "../src/lib/remote/resolverRegistry";
import { createGDriveReconnect, createGDriveResolver } from "../src/lib/remote/resolvers/gdrive";
import type { FastqInput, GDriveRemoteFastq } from "../src/types";

const SCOPE = "openid email profile https://www.googleapis.com/auth/drive.file";
const HOUR_S = 3600;

type Reply = GoogleTokenResponse | IdentityGatewayError;

/** Identity Services stand-in: replies are consumed in order, one per token request. */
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

/** Answers the userinfo call (connect) and Drive metadata calls (download resolve). */
const googleFetch = (async (input: RequestInfo | URL) => {
  const url = String(input);
  const body = url.includes("userinfo")
    ? { sub: "42", name: "Ada", email: "ada@example.org" }
    : { id: "x", name: "x", mimeType: "application/gzip", size: "10" };
  return new Response(JSON.stringify(body), { status: 200 });
}) as typeof fetch;

function memoryStorage() {
  const data = new Map<string, string>();
  return {
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => void data.set(k, v),
    removeItem: (k: string) => void data.delete(k),
  };
}

const d = (name: string): GDriveRemoteFastq => ({ kind: "gdrive", fileId: name, name, size: 10 });
type Item = { sample: string; inputs: FastqInput[] };
const item = (sample: string): Item => ({ sample, inputs: [d(`${sample}_R1.fastq.gz`), d(`${sample}_R2.fastq.gz`)] });

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}
const tick = () => new Promise((r) => setTimeout(r, 0));

function bearer(input: WorkerFastqInput): string | undefined {
  return input instanceof File ? undefined : input.headers?.Authorization;
}

/**
 * A Drive run mid-flight: a connected session whose hourly token is about to lapse, a gateway that
 * can't refresh silently (popup blocked) and then succeeds when the user clicks Reconnect.
 */
async function driveRun(samples: string[], signal?: AbortSignal) {
  let now = 1_000_000;
  const replies: Reply[] = [token("tok-1")];
  const storage = memoryStorage();
  const session = createGoogleSession({ gateway: fakeGateway(replies), storage: () => storage, now: () => now, fetch: googleFetch, silentTimeoutMs: 50 });
  await session.connect();

  const registry = buildResolverRegistry([createGDriveResolver({ session, fetch: googleFetch, retry: { sleep: async () => {} } })]);
  const gates = new Map(samples.map((s) => [s, deferred()]));
  const ran: { sample: string; auth: (string | undefined)[] }[] = [];
  let paused: PausedState | null = null;

  const done = dispatchWithResolvers({
    items: samples.map(item),
    concurrency: 2,
    registry,
    purpose: "download",
    ...(signal ? { signal } : {}),
    inputsOf: (it) => it.inputs,
    onPause: (p) => (paused = p),
    run: async (it, ctx) => {
      ran.push({ sample: it.sample, auth: ctx.inputs.map(bearer) });
      await gates.get(it.sample)!.promise;
      return it.sample;
    },
  });

  return {
    session,
    done,
    ran,
    paused: () => paused,
    gate: (s: string) => gates.get(s)!.resolve(),
    reply: (r: Reply) => replies.push(r),
    /** Moves the clock past the point where the token has < 10 min left. */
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
    await tick();
    expect(run.ran.map((r) => r.sample)).toEqual(["A", "B"]);
    expect(run.ran[0]!.auth).toEqual(["Bearer tok-1", "Bearer tok-1"]);

    // An hour later the silent re-request is blocked, so the next dispatch pauses for a click.
    run.expireToken();
    run.reply(new IdentityGatewayError("popup_failed_to_open", "Popup blocked"));
    run.gate("A");
    for (let i = 0; i < 5 && !run.paused(); i++) await tick();
    const paused = run.paused();
    expect(paused).toMatchObject({ providerKind: "gdrive" });
    expect(run.ran.map((r) => r.sample)).toEqual(["A", "B"]);

    // In-flight B finishes while paused; nothing new starts.
    run.gate("B");
    await tick();
    expect(run.ran.map((r) => r.sample)).toEqual(["A", "B"]);

    // The click: interactive token request succeeds, then the queue resumes.
    run.reply(token("tok-2"));
    await reconnectAndResume(paused!, () => createGDriveReconnect(run.session));
    for (const s of ["C", "D", "E"]) run.gate(s);
    const results = await run.done;

    expect(results).toEqual(["A", "B", "C", "D", "E"].map((value) => ({ ok: true, value })));
    expect(run.ran.map((r) => r.sample).sort()).toEqual(["A", "B", "C", "D", "E"]);
    expect(run.ran.filter((r) => ["C", "D", "E"].includes(r.sample)).flatMap((r) => r.auth)).toEqual(Array(6).fill("Bearer tok-2"));
    expect(run.paused()).toBeNull();
  });

  it("stays paused when the user closes the reconnect popup", async () => {
    const run = await driveRun(["A", "B", "C"]);
    await tick();
    run.expireToken();
    run.reply(new IdentityGatewayError("popup_failed_to_open", "Popup blocked"));
    run.gate("A");
    for (let i = 0; i < 5 && !run.paused(); i++) await tick();
    const paused = run.paused()!;

    run.reply(new IdentityGatewayError("popup_closed", "Closed"));
    await expect(reconnectAndResume(paused, () => createGDriveReconnect(run.session))).rejects.toThrow();
    await tick();
    expect(run.paused()).toBe(paused);
    expect(run.ran.map((r) => r.sample)).toEqual(["A", "B"]);
  });

  it("cancelling while paused ends the run without dispatching (or downloading) anything else", async () => {
    const ac = new AbortController();
    const run = await driveRun(["A", "B", "C", "D"], ac.signal);
    await tick();
    run.expireToken();
    run.reply(new IdentityGatewayError("popup_failed_to_open", "Popup blocked"));
    run.gate("A");
    run.gate("B");
    for (let i = 0; i < 5 && !run.paused(); i++) await tick();
    expect(run.paused()).not.toBeNull();

    ac.abort();
    await expect(run.done).rejects.toMatchObject({ name: "AbortError" });
    expect(run.ran.map((r) => r.sample)).toEqual(["A", "B"]);
  });
});

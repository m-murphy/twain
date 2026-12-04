/** Opening the app database (blocked upgrades, retries, version changes) and commit-durable `txDone`. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type FakeRequest = {
  result?: unknown;
  error?: unknown;
  onupgradeneeded?: () => void;
  onsuccess?: () => void;
  onerror?: () => void;
  onblocked?: () => void;
};

function fakeIndexedDb() {
  const requests: FakeRequest[] = [];
  const factory = {
    open: vi.fn(() => {
      const req: FakeRequest = {};
      requests.push(req);
      return req;
    }),
  };
  const db = () => ({ close: vi.fn(), onversionchange: null as null | (() => void) });
  return { factory, requests, db };
}

async function freshDbModule() {
  vi.resetModules();
  return import("../src/storage/db");
}

let fake: ReturnType<typeof fakeIndexedDb>;
beforeEach(() => {
  fake = fakeIndexedDb();
  vi.stubGlobal("indexedDB", fake.factory);
});
afterEach(() => vi.unstubAllGlobals());

describe("openDb", () => {
  it("doesn't cache a failed open, so the next call tries again", async () => {
    const mod = await freshDbModule();
    const first = mod.openDb();
    fake.requests[0]!.error = new Error("disk full");
    fake.requests[0]!.onerror!();
    await expect(first).rejects.toThrow(/disk full/);

    const second = mod.openDb();
    expect(fake.factory.open).toHaveBeenCalledTimes(2);
    const db = fake.db();
    fake.requests[1]!.result = db;
    fake.requests[1]!.onsuccess!();
    await expect(second).resolves.toBe(db);
  });

  it("closes its connection when another tab upgrades, and reopens on the next call", async () => {
    const mod = await freshDbModule();
    const opening = mod.openDb();
    const db = fake.db();
    fake.requests[0]!.result = db;
    fake.requests[0]!.onsuccess!();
    await opening;
    expect(mod.openDb()).toBe(opening);

    db.onversionchange!();
    expect(db.close).toHaveBeenCalledTimes(1);
    void mod.openDb();
    expect(fake.factory.open).toHaveBeenCalledTimes(2);
  });

  it("tells listeners to close other tabs when an older tab blocks the upgrade, then finishes once it's gone", async () => {
    const mod = await freshDbModule();
    const messages: string[] = [];
    const off = mod.onDbBlocked((m) => messages.push(m));
    const opening = mod.openDb();
    fake.requests[0]!.onblocked!();
    expect(messages).toEqual([mod.DB_BLOCKED_MESSAGE]);
    expect(messages[0]).toMatch(/Close other twain tabs/);
    const db = fake.db();
    fake.requests[0]!.result = db;
    fake.requests[0]!.onsuccess!();
    await expect(opening).resolves.toBe(db);
    off();
  });
});

describe("txDone", () => {
  function fakeTx() {
    const tx = new EventTarget() as EventTarget & { error: unknown };
    tx.error = null;
    const req = new EventTarget() as EventTarget & { result: unknown; error: unknown; transaction: unknown };
    req.result = "value";
    req.error = null;
    req.transaction = tx;
    return { tx, req: req as unknown as IDBRequest<string> & EventTarget, txTarget: tx };
  }

  it("resolves only once the transaction has committed, not when the request succeeds", async () => {
    const { txDone } = await freshDbModule();
    const { req, txTarget } = fakeTx();
    let settled = false;
    const done = txDone(req).then((v) => {
      settled = true;
      return v;
    });
    req.dispatchEvent(new Event("success"));
    await Promise.resolve();
    await Promise.resolve();
    expect(settled).toBe(false);
    txTarget.dispatchEvent(new Event("complete"));
    await expect(done).resolves.toBe("value");
  });

  it("lets several requests of one transaction each be awaited, and rejects on abort", async () => {
    const { txDone } = await freshDbModule();
    const { req, txTarget } = fakeTx();
    const a = txDone(req);
    const b = txDone(req);
    txTarget.dispatchEvent(new Event("complete"));
    await expect(Promise.all([a, b])).resolves.toEqual(["value", "value"]);

    const second = fakeTx();
    const aborted = txDone(second.req);
    second.txTarget.dispatchEvent(new Event("abort"));
    await expect(aborted).rejects.toThrow(/aborted/);
  });
});

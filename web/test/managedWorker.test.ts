import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ManagedWorker } from "../src/engine/runner";

let spawned: FakeWorker[] = [];

class FakeWorker {
  onmessage: unknown = null;
  onerror: unknown = null;
  terminated = false;
  constructor() {
    spawned.push(this);
  }
  postMessage() {}
  terminate() {
    this.terminated = true;
  }
}

beforeEach(() => {
  spawned = [];
  vi.stubGlobal("Worker", FakeWorker);
});
afterEach(() => vi.unstubAllGlobals());

describe("ManagedWorker.recycle", () => {
  it("replaces a live worker", () => {
    const mw = new ManagedWorker();
    mw.recycle();
    expect(spawned).toHaveLength(2);
    expect(spawned[0]!.terminated).toBe(true);
    expect(spawned[1]!.terminated).toBe(false);
  });

  it("never spawns a worker after terminate (a reply that lands after Stop)", () => {
    const mw = new ManagedWorker();
    mw.terminate();
    mw.recycle();
    expect(spawned).toHaveLength(1);
    expect(spawned.every((w) => w.terminated)).toBe(true);
  });
});

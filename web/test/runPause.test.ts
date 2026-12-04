import { describe, expect, it } from "vitest";
import { inFlightSamples, installLeaveGuard, pausingMessage } from "../src/lib/runPause";
import type { ActiveRunProgress, LiveWorkerSlot } from "../src/types";

const unload = () => new Event("beforeunload", { cancelable: true });

describe("leave guard", () => {
  it("asks the browser to confirm leaving while installed, and not after it's removed", () => {
    const win = new EventTarget();
    const remove = installLeaveGuard(win);
    const during = unload();
    win.dispatchEvent(during);
    expect(during.defaultPrevented).toBe(true);

    remove();
    const after = unload();
    win.dispatchEvent(after);
    expect(after.defaultPrevented).toBe(false);
  });
});

describe("pausing copy", () => {
  const slot = (sample: string | null, phase: LiveWorkerSlot["phase"]): LiveWorkerSlot => ({
    workerIdx: 0, sample, phase, progress: 0.5, wasmBytes: 0,
  });
  const progress = (workers: LiveWorkerSlot[], phase: ActiveRunProgress["phase"] = "demux") =>
    ({ phase, telemetry: { workers } }) as unknown as ActiveRunProgress;

  it("counts samples still downloading or demultiplexing", () => {
    expect(inFlightSamples(progress([slot("A", "demux"), slot(null, "idle"), slot("B", "demux")]))).toBe(2);
    expect(inFlightSamples(progress([slot("A", "call")], "call"))).toBe(0);
    expect(inFlightSamples(progress([]))).toBe(0);
  });

  it("says how many in-flight samples Pause is waiting for", () => {
    expect(pausingMessage(3)).toBe("Pausing… waiting for 3 in-flight samples");
    expect(pausingMessage(1)).toBe("Pausing… waiting for 1 in-flight sample");
    expect(pausingMessage(0)).toBe("Pausing…");
  });
});

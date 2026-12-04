import { describe, expect, it } from "vitest";
import {
  calledCompletedMessage,
  callCompletedStoppedMessage,
  cancelAction,
  cancelledMessage,
  idleRunningMessage,
} from "../src/lib/runCancel";
import { inFlightSamples, installLeaveGuard, pausingMessage } from "../src/lib/runPause";
import type { ActiveRunProgress, LiveWorkerSlot, RunRecord } from "../src/types";

const NP = "Not processed (run cancelled before this sample finished)";

describe("cancelledMessage", () => {
  it("a cancel with nothing finished just says cancelled", () => {
    expect(cancelledMessage({ runName: "Plate 7", choice: "discard", completed: 0 })).toBe("Cancelled Plate 7.");
  });

  it("reports what the user chose for the finished samples", () => {
    expect(cancelledMessage({ runName: "Plate 7", choice: "discard", completed: 3 })).toBe(
      "Cancelled Plate 7. Its 3 finished samples were discarded, and its temporary downloads were removed."
    );
    expect(cancelledMessage({ runName: "Plate 7", choice: "call-completed", completed: 3 })).toBe(
      "Cancelled Plate 7. Calling its 3 finished samples now."
    );
  });
});

describe("calledCompletedMessage", () => {
  it("says the record was saved with N samples and how many weren't processed", () => {
    const record = {
      name: "Plate 7",
      sampleNames: ["A", "B", "C", "D"],
      failedSamples: [
        { sample: "E", error: "HTTP 404" },
        { sample: "F", error: NP },
        { sample: "G", error: NP },
      ],
    } as RunRecord;
    expect(calledCompletedMessage(record)).toBe(
      "Saved Plate 7 with 4 called samples. 2 weren't processed because the run was cancelled; 1 failed to download."
    );
  });

  it("omits the failure clause when every other sample was processed", () => {
    const record = { name: "P", sampleNames: ["A"], failedSamples: [{ sample: "B", error: NP }] } as RunRecord;
    expect(calledCompletedMessage(record)).toBe("Saved P with 1 called sample. 1 wasn't processed because the run was cancelled.");
  });
});

describe("cancelling the job running here", () => {
  it("asks only for a new run or resume with finished samples; Call completed samples now just stops", () => {
    expect(cancelAction("new-run", 2)).toBe("ask");
    expect(cancelAction("resume", 1)).toBe("ask");
    expect(cancelAction("new-run", 0)).toBe("stop");
    // Offering "Call completed samples now" again would restart the very Pass 2 being cancelled.
    expect(cancelAction("call-completed", 5)).toBe("stop");
    expect(cancelAction("recall", 0)).toBe("stop");
    expect(callCompletedStoppedMessage("Plate 1")).toMatch(/Plate 1.*kept/);
  });
});

describe("the Running view when this tab runs nothing", () => {
  it("says another tab owns the queue rather than showing an empty view", () => {
    expect(idleRunningMessage({ held: false, heldCount: 0, startable: 2 })).toMatch(/2 queued runs are waiting\. Another twain tab/);
    expect(idleRunningMessage({ held: true, heldCount: 1, startable: 1 })).toMatch(/paused here \(1 waiting\)/);
    expect(idleRunningMessage({ held: false, heldCount: 0, startable: 0 })).toBe("No runs are queued.");
  });
});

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

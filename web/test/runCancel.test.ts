import { describe, expect, it } from "vitest";
import { calledCompletedMessage, cancelledMessage } from "../src/lib/runCancel";
import type { RunRecord } from "../src/types";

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
  it("asks only for a new run or resume with finished samples; Call completed samples now just stops", async () => {
    const { cancelAction, callCompletedStoppedMessage } = await import("../src/lib/runCancel");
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
  it("says another tab owns the queue rather than showing an empty view", async () => {
    const { idleRunningMessage } = await import("../src/lib/runCancel");
    expect(idleRunningMessage({ held: false, heldCount: 0, startable: 2 })).toMatch(/2 queued runs are waiting\. Another twain tab/);
    expect(idleRunningMessage({ held: true, heldCount: 1, startable: 1 })).toMatch(/paused here \(1 waiting\)/);
    expect(idleRunningMessage({ held: false, heldCount: 0, startable: 0 })).toBe("No runs are queued.");
  });
});

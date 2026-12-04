/** Guards against stale or duplicate async work in the UI: latest-only starts and single-flight submits. */
import { describe, expect, it } from "vitest";
import { createLatestOnly } from "../src/lib/latestOnly";
import { createSingleFlight } from "../src/lib/singleFlight";

describe("latest-only async starts (New Run's FASTQ probe)", () => {
  it("lets only the latest start update the view: a late probe of an earlier staging is ignored", async () => {
    const gate = createLatestOnly();
    const view = { meta: null as string | null, probing: false };
    const probe = (result: string, delayMs: number) => {
      const mine = gate.begin();
      view.probing = true;
      return new Promise<void>((resolve) =>
        setTimeout(() => {
          if (mine.isCurrent()) {
            view.meta = result;
            view.probing = false;
          }
          resolve();
        }, delayMs)
      );
    };
    const first = probe("staging-1", 20);
    const second = probe("staging-2", 1);
    await second;
    expect(view).toEqual({ meta: "staging-2", probing: false });
    await first;
    // The first staging's probe finished last but neither overwrote the metadata nor touched the spinner.
    expect(view).toEqual({ meta: "staging-2", probing: false });

    const third = gate.begin();
    expect(third.isCurrent()).toBe(true);
    gate.begin(); // staging cleared
    expect(third.isCurrent()).toBe(false);
  });
});

describe("single-flight submit guard (New Run Start button)", () => {
  it("drops a second Start click while the first submission is still pending", async () => {
    const flight = createSingleFlight();
    const queued: string[] = [];
    let release!: () => void;
    const pending = new Promise<void>((r) => (release = r));
    const submit = () =>
      flight.run(async () => {
        await pending;
        queued.push("run");
        return true;
      });

    const first = submit();
    expect(flight.busy).toBe(true);
    const second = submit(); // the double click
    await expect(second).resolves.toBeUndefined();
    release();
    await expect(first).resolves.toBe(true);
    expect(queued).toEqual(["run"]);
    expect(flight.busy).toBe(false);
  });

  it("allows a new submission after the previous one fails", async () => {
    const flight = createSingleFlight();
    await expect(flight.run(async () => Promise.reject(new Error("quota")))).rejects.toThrow("quota");
    expect(flight.busy).toBe(false);
    await expect(flight.run(async () => 1)).resolves.toBe(1);
  });
});

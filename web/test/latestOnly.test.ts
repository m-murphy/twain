import { describe, expect, it } from "vitest";
import { createLatestOnly } from "../src/lib/latestOnly";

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

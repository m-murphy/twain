/** Download throughput over a sliding window, from cumulative byte counts. */
import { describe, expect, it } from "vitest";
import { SlidingRate } from "../src/lib/downloadRate";

describe("SlidingRate", () => {
  it("measures sparse updates over the time they actually span", () => {
    // 1000 B/s, reported every 2 s: the baseline before the 3 s window is 4 s back, not 3.
    const r = new SlidingRate(3000);
    r.record(0, 0);
    r.record(2000, 2000);
    r.record(4000, 4000);
    expect(r.rate(4000)).toBe(1000);
  });

  it("decays to zero once the window slides past the last new bytes", () => {
    const r = new SlidingRate(3000);
    r.record(0, 0);
    r.record(3000, 1000);
    expect(r.rate(1000)).toBe(3000);
    expect(r.rate(3000)).toBe(1000);
    expect(r.rate(4500)).toBe(0);
  });

  it("starts a new series when the count falls (a failed attempt's bytes taken back)", () => {
    const r = new SlidingRate(3000);
    r.record(0, 0);
    r.record(5000, 1000);
    r.record(0, 1500);
    r.record(1000, 2500);
    expect(r.rate(2500)).toBe(1000);
  });
});

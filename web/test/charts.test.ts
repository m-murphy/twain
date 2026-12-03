import { describe, expect, it } from "vitest";
import {
  computeAxisScale,
  deterministicJitter,
  formatCompact,
  niceIntegerTicks,
} from "../src/components/charts/scales";

describe("Chart scales & formatting", () => {
  it("formats compact numbers cleanly without trailing .0", () => {
    expect(formatCompact(0)).toBe("0");
    expect(formatCompact(950)).toBe("950");
    expect(formatCompact(1000)).toBe("1k");
    expect(formatCompact(2500)).toBe("2.5k");
    expect(formatCompact(12400)).toBe("12k");
    expect(formatCompact(1_000_000)).toBe("1M");
    expect(formatCompact(4_240_000)).toBe("4.2M");
  });

  it("allocates a dedicated zero lane on log axes when zeros exist so positives don't collapse", () => {
    const sc = computeAxisScale([0, 0, 2200, 2400, 2500], {
      scale: "log",
      kind: "continuous",
      rangeStart: 60,
      rangeEnd: 560,
    });
    expect(sc.hasZeroLane).toBe(true);
    expect(sc.zeroLanePx).not.toBeNull();
    expect(sc.zeroBreakPx).not.toBeNull();
    // Zeros map into the zero lane, strictly before the break
    expect(sc.toPx(0)).toBeLessThan(sc.zeroBreakPx!);
    // Positive values are spread across the main positive area, not crushed at the far right
    const px2200 = sc.toPx(2200);
    const px2500 = sc.toPx(2500);
    expect(px2200).toBeGreaterThan(sc.zeroBreakPx!);
    expect(px2500).toBeGreaterThan(px2200);
    // Fit domain shouldn't drag down to 0 or 1 when min positive is 2200
    expect(sc.min).toBeGreaterThan(1000);
  });

  it("produces clean integer ticks and deterministic jitter for count axes", () => {
    expect(niceIntegerTicks(0, 4)).toEqual([0, 1, 2, 3, 4]);
    const sc = computeAxisScale([1, 1, 2, 2], {
      scale: "linear",
      kind: "count",
      rangeStart: 300,
      rangeEnd: 20,
    });
    expect(sc.majorTicks.every((t) => Number.isInteger(t))).toBe(true);
    expect(sc.majorTicks).toContain(1);
    expect(sc.majorTicks).toContain(2);

    const j1 = deterministicJitter("locus_A", 0.25, "uniqueAlleles");
    const j2 = deterministicJitter("locus_A", 0.25, "uniqueAlleles");
    expect(j1).toBe(j2);
    expect(Math.abs(j1)).toBeLessThanOrEqual(0.25);
  });

  it("supports Fit vs Full domain modes on percent axes", () => {
    const fit = computeAxisScale([92, 95, 97], {
      scale: "linear",
      kind: "percent",
      fullDomain: [0, 100],
      domainMode: "fit",
      rangeStart: 300,
      rangeEnd: 20,
    });
    const full = computeAxisScale([92, 95, 97], {
      scale: "linear",
      kind: "percent",
      fullDomain: [0, 100],
      domainMode: "full",
      rangeStart: 300,
      rangeEnd: 20,
    });
    expect(fit.min).toBeGreaterThan(50);
    expect(fit.max).toBeGreaterThanOrEqual(100);
    expect(full.min).toBeLessThanOrEqual(0);
    expect(full.max).toBeGreaterThanOrEqual(100);
    expect(full.majorTicks[0]).toBe(0);
    expect(full.majorTicks[full.majorTicks.length - 1]).toBe(100);
  });
});

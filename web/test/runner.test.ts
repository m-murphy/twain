import { describe, expect, it } from "vitest";
import { buildDemuxOptionsJson } from "../src/engine/runner";
import { DEFAULT_RUN_OPTIONS } from "../src/types";

describe("buildDemuxOptionsJson", () => {
  it("sends only the chemistry key, defaulting to auto", () => {
    expect(buildDemuxOptionsJson({ ...DEFAULT_RUN_OPTIONS })).toBe('{"chemistry":"auto"}');
  });

  it("ignores extra keys carried by older persisted run options", () => {
    const legacy = { ...DEFAULT_RUN_OPTIONS, chemistry: "2colour", trunc_q: 2 } as typeof DEFAULT_RUN_OPTIONS;
    expect(buildDemuxOptionsJson(legacy)).toBe('{"chemistry":"2colour"}');
  });
});

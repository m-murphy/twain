import { describe, expect, it } from "vitest";
import { createSingleFlight } from "../src/lib/singleFlight";

describe("single-flight submit guard (M-c)", () => {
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

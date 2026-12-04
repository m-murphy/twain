import { describe, expect, it } from "vitest";
import { createTransferSession, summariseTransfers, type TransferOutcome } from "../src/lib/cloud/transferSession";

const items = ["a", "b", "c", "d"].map((id) => ({ id, label: `${id}.tsv`, bytes: 10 }));

describe("transfer session", () => {
  it("runs every item with bounded concurrency and records outcomes", async () => {
    let active = 0;
    let peak = 0;
    const session = createTransferSession(items, async (item): Promise<TransferOutcome> => {
      active++;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 1));
      active--;
      return item.id === "c" ? { ok: false, error: "HTTP 503" } : { ok: true, bytes: 10 };
    }, { concurrency: 2 });
    const seen: string[] = [];
    session.subscribe(() => seen.push(session.items().map((i) => i.status[0]).join("")));
    await session.start();
    expect(peak).toBe(2);
    expect(session.items().map((i) => i.status)).toEqual(["done", "done", "failed", "done"]);
    expect(session.items()[2]!.error).toBe("HTTP 503");
    expect(seen.at(-1)).toBe("ddfd");
    expect(summariseTransfers(session.items())).toEqual({ done: 3, failed: 1, pending: 0, active: 0, total: 4, bytesDone: 30 });
  });

  it("retries only the failed items", async () => {
    const calls: string[] = [];
    let fail = true;
    const session = createTransferSession(items, async (item): Promise<TransferOutcome> => {
      calls.push(item.id);
      return item.id === "b" && fail ? { ok: false, error: "network" } : { ok: true, bytes: 10 };
    });
    await session.start();
    fail = false;
    await session.retryFailed();
    expect(calls.sort()).toEqual(["a", "b", "b", "c", "d"]);
    expect(session.items().every((i) => i.status === "done")).toBe(true);
    expect(session.items()[1]!.attempts).toBe(2);
  });

  it("turns a thrown error into a failure with the URL query redacted", async () => {
    const session = createTransferSession(items.slice(0, 1), async () => {
      throw new Error("boom at https://h.example/x?X-Amz-Signature=secret");
    });
    await session.start();
    expect(session.items()[0]).toMatchObject({ status: "failed", error: "boom at https://h.example/x" });
  });

  it("cancel aborts the running item and marks the rest failed as cancelled", async () => {
    const session = createTransferSession(items, (_item, { signal }) =>
      new Promise<TransferOutcome>((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(new DOMException("x", "AbortError")));
      }), { concurrency: 1 });
    const done = session.start();
    session.cancel();
    await done;
    expect(session.items().map((i) => [i.status, i.error])).toEqual(items.map(() => ["failed", "Cancelled"]));
  });
});

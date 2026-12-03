import { describe, expect, it } from "vitest";
import { applySheetWriteBack } from "../src/lib/google/writeBackApply";
import { planSheetWriteBack, type ReadyWriteBackPlan } from "../src/lib/google/writeBack";

interface Recorded {
  url: URL;
  method: string;
  body: unknown;
}

function fakeFetch(respond: (call: Recorded) => Response) {
  const calls: Recorded[] = [];
  const fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const call = {
      url: new URL(String(input)),
      method: init?.method ?? "GET",
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
    };
    calls.push(call);
    return respond(call);
  };
  const deps = {
    fetch: fetch as typeof globalThis.fetch,
    getToken: async () => "tok",
    retry: { sleep: async () => {}, random: () => 0 },
  };
  return { deps, calls };
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

interface ValuesBody {
  valueInputOption: string;
  data: { range: string; values: unknown[][] }[];
}

const isValuesCall = (c: Recorded) => c.url.pathname.endsWith("/values:batchUpdate");

/** Echoes a successful values:batchUpdate response for whatever ranges were sent. */
function okValues(call: Recorded): Response {
  const body = call.body as ValuesBody;
  return json({ responses: body.data.map((d) => ({ updatedRange: d.range, updatedCells: d.values[0]!.length })) });
}

function longPlan(): ReadyWriteBackPlan {
  const cells = [
    ["Sample", "Well", "Notes"],
    ["S01", "A1", "keep"],
    ["S02", "A2", "keep"],
  ];
  const plan = planSheetWriteBack({
    tabs: [{ sheetId: 0, title: "Samples", layout: "long", cells, grid: { rowCount: 100, columnCount: 3 } }],
    qcTab: null,
    samples: [
      { sample: "S01", status: "pass", lociCalled: 20, lociTotal: 24, medianDepth: 300 },
      { sample: "S02", status: "fail", statusReason: "low depth", lociCalled: 2, lociTotal: 24, medianDepth: 4 },
    ],
    runName: "Run 4",
    updatedAt: "2026-12-03T10:00:00.000Z",
  });
  if (plan.kind !== "ready") throw new Error(plan.reason);
  return plan;
}

describe("applying a write-back plan", () => {
  it("grows the grid, then sends one RAW values batchUpdate holding only twain_* cells", async () => {
    const { deps, calls } = fakeFetch((c) => (isValuesCall(c) ? okValues(c) : json({ replies: [{}] })));
    const result = await applySheetWriteBack(deps, "ss1", longPlan());

    expect(calls.map((c) => `${c.method} ${c.url.pathname}`)).toEqual([
      "POST /v4/spreadsheets/ss1:batchUpdate",
      "POST /v4/spreadsheets/ss1/values:batchUpdate",
    ]);
    expect(calls[0]!.body).toEqual({
      requests: [{ appendDimension: { sheetId: 0, dimension: "COLUMNS", length: 6 } }],
    });
    const values = calls[1]!.body as ValuesBody;
    expect(values.valueInputOption).toBe("RAW");
    expect(values.data.map((d) => d.range)).toEqual(["'Samples'!D1:I1", "'Samples'!D2:I2", "'Samples'!D3:I3"]);
    // Columns A–C (the lab's own data) are never written.
    expect(values.data.every((d) => /^'Samples'!(D|E|F|G|H|I)\d+:/.test(d.range))).toBe(true);
    expect(values.data[0]!.values[0]!.every((h) => String(h).startsWith("twain_"))).toBe(true);

    expect(result).toEqual({ updatedRanges: 3, failed: [] });
  });

  it("creates the twain_qc tab before writing to it", async () => {
    const plan = planSheetWriteBack({
      tabs: [{ sheetId: 5, title: "Plate", layout: "grid", cells: [], grid: { rowCount: 9, columnCount: 13 } }],
      qcTab: null,
      samples: [{ sample: "S01", status: "pass", lociCalled: 20, lociTotal: 24, medianDepth: 300 }],
      runName: "Run 4",
      updatedAt: "2026-12-03T10:00:00.000Z",
    });
    if (plan.kind !== "ready") throw new Error(plan.reason);
    const { deps, calls } = fakeFetch((c) => (isValuesCall(c) ? okValues(c) : json({ replies: [{ addSheet: {} }] })));
    await applySheetWriteBack(deps, "ss1", plan);
    expect(calls[0]!.body).toEqual({
      requests: [{ addSheet: { properties: { title: "twain_qc", gridProperties: { rowCount: 1000, columnCount: 26 } } } }],
    });
    expect((calls[1]!.body as ValuesBody).data.every((d) => d.range.startsWith("'twain_qc'!"))).toBe(true);
  });

  it("reports a protected range per range, without claiming full success", async () => {
    const { deps, calls } = fakeFetch((c) => {
      if (!isValuesCall(c)) return json({ replies: [{}] });
      const body = c.body as ValuesBody;
      // Any request touching row 3 is rejected as a whole, like Sheets does for a protected range.
      if (body.data.some((d) => d.range.endsWith("3:I3"))) {
        return json({ error: { code: 400, message: "You are trying to edit a protected cell or object." } }, 400);
      }
      return okValues(c);
    });
    const result = await applySheetWriteBack(deps, "ss1", longPlan());
    expect(result.updatedRanges).toBe(2);
    expect(result.failed).toHaveLength(1);
    expect(result.failed[0]).toMatchObject({ range: "'Samples'!D3:I3", sample: "S02" });
    expect(result.failed[0]!.message).toMatch(/protected/i);
    // The retry is still one range at a time and still only twain_* ranges.
    const sent = calls.filter(isValuesCall).flatMap((c) => (c.body as ValuesBody).data.map((d) => d.range));
    expect(new Set(sent)).toEqual(new Set(["'Samples'!D1:I1", "'Samples'!D2:I2", "'Samples'!D3:I3"]));
  });

  it("writes nothing when the tab or grid can't be prepared", async () => {
    const { deps, calls } = fakeFetch(() => json({}, 403));
    await expect(applySheetWriteBack(deps, "ss1", longPlan())).rejects.toMatchObject({ kind: "forbidden" });
    expect(calls.some(isValuesCall)).toBe(false);
  });

  it("stops on an expired sign-in instead of retrying range by range", async () => {
    const { deps, calls } = fakeFetch((c) => (isValuesCall(c) ? json({}, 401) : json({ replies: [{}] })));
    await expect(applySheetWriteBack(deps, "ss1", longPlan())).rejects.toMatchObject({ kind: "unauthorized" });
    expect(calls.filter(isValuesCall)).toHaveLength(1);
  });
});

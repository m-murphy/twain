import { describe, expect, it } from "vitest";
import { GoogleApiError } from "../src/lib/google/errors";
import { batchGetValues, getSpreadsheet, sheetRangeForTab } from "../src/lib/google/rest/sheets";

interface Recorded {
  url: URL;
  method: string;
  auth: string | null;
}

function fakeFetch(respond: (url: URL) => Response) {
  const calls: Recorded[] = [];
  const fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    calls.push({ url, method: init?.method ?? "GET", auth: new Headers(init?.headers).get("Authorization") });
    return respond(url);
  };
  const deps = {
    fetch: fetch as typeof globalThis.fetch,
    getToken: async () => "tok-sheets",
    retry: { sleep: async () => {}, random: () => 0 },
  };
  return { deps, calls };
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

describe("Sheets spreadsheet metadata", () => {
  it("requests the title and tab properties and returns tabs in sheet order", async () => {
    const { deps, calls } = fakeFetch(() =>
      json({
        spreadsheetId: "ss1",
        properties: { title: "Zanzibar 2026" },
        sheets: [
          { properties: { sheetId: 7, title: "qPCR", index: 1, gridProperties: { rowCount: 120, columnCount: 6 } } },
          { properties: { sheetId: 0, title: "Plate map", index: 0, gridProperties: { rowCount: 1000, columnCount: 26 } } },
        ],
      })
    );
    const meta = await getSpreadsheet(deps, "ss1");
    expect(meta).toEqual({
      spreadsheetId: "ss1",
      title: "Zanzibar 2026",
      sheets: [
        { sheetId: 0, title: "Plate map", index: 0, rowCount: 1000, columnCount: 26 },
        { sheetId: 7, title: "qPCR", index: 1, rowCount: 120, columnCount: 6 },
      ],
    });
    expect(calls).toHaveLength(1);
    const [call] = calls;
    expect(call!.method).toBe("GET");
    expect(call!.auth).toBe("Bearer tok-sheets");
    expect(`${call!.url.origin}${call!.url.pathname}`).toBe("https://sheets.googleapis.com/v4/spreadsheets/ss1");
    expect(call!.url.searchParams.get("fields")).toBe(
      "spreadsheetId,properties.title,sheets.properties(sheetId,title,index,gridProperties(rowCount,columnCount))"
    );
  });

  it("maps a missing spreadsheet to a not_found error naming the operation", async () => {
    const { deps } = fakeFetch(() => json({ error: { code: 404 } }, 404));
    const err = await getSpreadsheet(deps, "gone").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GoogleApiError);
    expect(err).toMatchObject({ kind: "not_found", status: 404 });
    expect((err as Error).message).toMatch(/^Couldn't read the spreadsheet/);
  });

  it("maps a 403 to forbidden and a malformed body to a server error", async () => {
    await expect(getSpreadsheet(fakeFetch(() => json({}, 403)).deps, "x")).rejects.toMatchObject({ kind: "forbidden" });
    await expect(getSpreadsheet(fakeFetch(() => new Response("<html>", { status: 200 })).deps, "x")).rejects.toMatchObject({
      kind: "server",
    });
    await expect(getSpreadsheet(fakeFetch(() => json({ sheets: "nope" })).deps, "x")).rejects.toMatchObject({ kind: "server" });
  });
});

describe("Sheets values batchGet", () => {
  it("requests every tab as a quoted range with FORMATTED_VALUE and row-major values", async () => {
    const { deps, calls } = fakeFetch(() =>
      json({
        spreadsheetId: "ss1",
        valueRanges: [
          { range: "'Plate map'!A1:Z1000", values: [["", "1", "2"], ["A", "ZNZ_101"]] },
          { range: "'Bob''s qPCR'!A1:F120", values: [["sample", "density"], ["ZNZ_101", "12,500"]] },
        ],
      })
    );
    const ranges = await batchGetValues(deps, "ss1", ["Plate map", "Bob's qPCR"].map(sheetRangeForTab));
    expect(ranges).toEqual([
      { range: "'Plate map'!A1:Z1000", values: [["", "1", "2"], ["A", "ZNZ_101"]] },
      { range: "'Bob''s qPCR'!A1:F120", values: [["sample", "density"], ["ZNZ_101", "12,500"]] },
    ]);
    const [call] = calls;
    expect(`${call!.url.origin}${call!.url.pathname}`).toBe("https://sheets.googleapis.com/v4/spreadsheets/ss1/values:batchGet");
    expect(call!.url.searchParams.getAll("ranges")).toEqual(["'Plate map'", "'Bob''s qPCR'"]);
    expect(call!.url.searchParams.get("valueRenderOption")).toBe("FORMATTED_VALUE");
    expect(call!.url.searchParams.get("majorDimension")).toBe("ROWS");
  });

  it("returns an empty grid for a blank tab and stringifies stray non-string cells", async () => {
    const { deps } = fakeFetch(() =>
      json({ valueRanges: [{ range: "'Empty'!A1:Z1000" }, { range: "'N'!A1:B2", values: [["x", 5, true, null]] }] })
    );
    expect(await batchGetValues(deps, "ss1", ["'Empty'", "'N'"])).toEqual([
      { range: "'Empty'!A1:Z1000", values: [] },
      { range: "'N'!A1:B2", values: [["x", "5", "TRUE", ""]] },
    ]);
  });

  it("maps errors with the operation name and refuses a short response", async () => {
    const err = await batchGetValues(fakeFetch(() => json({}, 401)).deps, "ss1", ["'A'"]).catch((e: unknown) => e);
    expect(err).toMatchObject({ kind: "unauthorized", status: 401 });
    expect((err as Error).message).toMatch(/^Couldn't read the sheet tabs/);
    await expect(batchGetValues(fakeFetch(() => json({ valueRanges: [] })).deps, "ss1", ["'A'"])).rejects.toMatchObject({
      kind: "server",
    });
  });
});

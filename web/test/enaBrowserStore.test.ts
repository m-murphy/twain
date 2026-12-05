/** ENA browser store: outlives the source tab, so switching tabs keeps the catalog and selection. */
import { describe, expect, it } from "vitest";
import { createEnaBrowserStore } from "../src/lib/ena/browserStore";
import prjna1252738 from "./fixtures/ena/filereport-PRJNA1252738.tsv?raw";
import srp128900 from "./fixtures/ena/filereport-SRP128900.tsv?raw";

const bodies: Record<string, string> = { PRJNA1252738: prjna1252738, SRP128900: srp128900 };
const fixtureFetch: typeof fetch = async (input) =>
  new Response(bodies[new URL(String(input)).searchParams.get("accession")!] ?? "", { status: 200 });

describe("ENA browser store", () => {
  it("looks up accessions, selects stageable runs by default and keeps the state for later readers", async () => {
    const store = createEnaBrowserStore({ fetch: fixtureFetch });
    const pending = store.lookUp("PRJNA1252738");
    expect(store.getSnapshot()).toMatchObject({ text: "PRJNA1252738", status: "loading" });
    await pending;
    const s = store.getSnapshot();
    expect(s.status).toBe("ready");
    expect(s.catalog?.runs).toHaveLength(6);
    expect(s.selected.size).toBe(6);
    expect(store.selectedRuns().map((r) => r.runAccession)[0]).toBe("SRR33216244");
  });

  it("notifies subscribers and narrows select-all/clear-all to the filtered rows", async () => {
    const store = createEnaBrowserStore({ fetch: fixtureFetch });
    let notified = 0;
    const unsubscribe = store.subscribe(() => notified++);
    await store.lookUp("PRJNA1252738 SRP128900");
    store.clearVisible();
    expect(store.getSnapshot().selected.size).toBe(0);
    store.setFilter({ strategies: ["Targeted-Capture"] });
    store.selectVisible();
    expect(store.selectedRuns().map((r) => r.runAccession)).toEqual(["SRR33216233", "SRR33216241"]);
    store.setFilter({ strategies: [], query: "MaRS" });
    store.selectVisible();
    expect(store.getSnapshot().selected.size).toBe(5);
    expect(notified).toBeGreaterThan(4);
    unsubscribe();
  });

  it("resets to the first page when the filter or sort changes", async () => {
    const store = createEnaBrowserStore({ fetch: fixtureFetch });
    await store.lookUp("PRJNA1252738");
    store.setPage(3);
    store.setSort({ key: "size", dir: "desc" });
    expect(store.getSnapshot().page).toBe(0);
    store.setPage(2);
    store.setFilter({ query: "AG" });
    expect(store.getSnapshot().page).toBe(0);
  });

  it("drops a superseded lookup's result", async () => {
    let releaseSlow: () => void = () => {};
    const slowFetch: typeof fetch = async (input, init) => {
      const acc = new URL(String(input)).searchParams.get("accession")!;
      if (acc === "PRJNA1252738") {
        await new Promise<void>((resolve, reject) => {
          releaseSlow = resolve;
          init?.signal?.addEventListener("abort", () => reject(init.signal!.reason));
        });
      }
      return new Response(bodies[acc]);
    };
    const store = createEnaBrowserStore({ fetch: slowFetch });
    const first = store.lookUp("PRJNA1252738");
    await store.lookUp("SRP128900");
    releaseSlow();
    await first;
    const s = store.getSnapshot();
    expect(s.text).toBe("SRP128900");
    expect(s.catalog?.runs.map((r) => r.studyAccession)).toEqual(["PRJNA428490", "PRJNA428490", "PRJNA428490"]);
  });

  it("opens a deep link with its run subset selected and its panel hint, once per link", async () => {
    let requests = 0;
    const countingFetch: typeof fetch = (input, init) => {
      requests++;
      return fixtureFetch(input, init);
    };
    const store = createEnaBrowserStore({ fetch: countingFetch });
    const link = { accessions: ["PRJNA1252738"], runs: ["SRR33216256", "SRR33216244"], panel: "preset:d1.1" };
    await store.openDeepLink(link);
    expect(store.getSnapshot()).toMatchObject({ text: "PRJNA1252738", status: "ready", panelHint: "preset:d1.1" });
    expect(store.selectedRuns().map((r) => r.runAccession)).toEqual(["SRR33216244", "SRR33216256"]);

    store.toggle(store.selectedRuns()[0]!);
    await store.openDeepLink({ ...link });
    expect(requests).toBe(1);
    expect(store.selectedRuns().map((r) => r.runAccession)).toEqual(["SRR33216256"]);

    await store.lookUp("PRJNA1252738");
    expect(store.getSnapshot().panelHint).toBeNull();
    expect(store.getSnapshot().selected.size).toBe(6);
  });

  it("says the archive needs a network connection when the browser is offline", async () => {
    let requests = 0;
    const store = createEnaBrowserStore({
      fetch: async () => {
        requests++;
        return new Response("");
      },
      online: () => false,
    });
    await store.lookUp("PRJNA1252738");
    expect(requests).toBe(0);
    expect(store.getSnapshot()).toMatchObject({ status: "failed", catalog: null });
    expect(store.getSnapshot().error).toMatch(/needs a network connection/);
  });

  it("keeps a lookup's run roles until a lookup without them replaces it", async () => {
    const store = createEnaBrowserStore({ fetch: fixtureFetch });
    expect(store.getSnapshot().runRoles).toEqual({});
    await store.lookUp("PRJNA1252738", { runRoles: { SRR33216360: "pos" } });
    expect(store.getSnapshot().runRoles).toEqual({ SRR33216360: "pos" });
    await store.lookUp("SRP128900");
    expect(store.getSnapshot().runRoles).toEqual({});
  });
});

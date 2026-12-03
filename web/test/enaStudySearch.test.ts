/**
 * ENA study search seam: a keyword in → paired amplicon studies with run counts and sizes out,
 * replayed from recorded ENA Portal API `search` responses.
 */
import { describe, expect, it } from "vitest";
import { searchEnaStudies } from "../src/lib/ena/studySearch";
import readRuns from "./fixtures/ena/search-read_run-amplicon.tsv?raw";
import studies from "./fixtures/ena/search-study-mad4hatter.tsv?raw";

function recordingFetch(bodies: Record<string, string | Response>) {
  const queries: Record<string, string> = {};
  const f: typeof fetch = async (input) => {
    const url = new URL(String(input));
    const result = url.searchParams.get("result")!;
    queries[result] = url.searchParams.get("query") ?? "";
    const body = bodies[result];
    return body instanceof Response ? body : new Response(body ?? "", { status: 200 });
  };
  return { fetch: f, queries };
}

describe("searchEnaStudies", () => {
  it("lists keyword-matching studies that have paired amplicon runs, with run count and total size", async () => {
    const { fetch, queries } = recordingFetch({ study: studies, read_run: readRuns });
    const hits = await searchEnaStudies("  MAD4HatTeR ", { fetch });
    expect(hits).toEqual([
      {
        accession: "PRJNA1252738",
        secondaryAccession: "SRP579777",
        title:
          "Performance of Molecular Inversion Probe DR23K and Paragon MAD4HatTeR Amplicon Sequencing Panels for Detection of Plasmodium falciparum Mutations Associated with Antimalarial Drug Resistance",
        runCount: 5,
        totalBytes: 263_191_951,
      },
    ]);
    expect(queries.study).toBe('(study_title="*MAD4HatTeR*" OR study_description="*MAD4HatTeR*")');
    expect(queries.read_run).toContain('library_strategy="AMPLICON"');
    expect(queries.read_run).toContain('library_layout="PAIRED"');
    expect(queries.read_run).toContain('study_accession="PRJNA1204991"');
  });

  it("matches every word and drops characters that would break the query", async () => {
    const { fetch, queries } = recordingFetch({ study: "study_accession\tsecondary_study_accession\tstudy_title\n" });
    expect(await searchEnaStudies('falciparum "amplicon*', { fetch })).toEqual([]);
    expect(queries.study).toBe(
      '(study_title="*falciparum*" OR study_description="*falciparum*") AND (study_title="*amplicon*" OR study_description="*amplicon*")'
    );
    expect(queries.read_run).toBeUndefined();
  });

  it("returns nothing for a blank keyword without calling ENA", async () => {
    const { fetch, queries } = recordingFetch({});
    expect(await searchEnaStudies(" ", { fetch })).toEqual([]);
    expect(queries).toEqual({});
  });

  it("reports HTTP and network failures as readable errors", async () => {
    const { fetch } = recordingFetch({ study: new Response("Invalid query", { status: 400 }) });
    await expect(searchEnaStudies("malaria", { fetch })).rejects.toThrow(/ENA search failed \(HTTP 400\)/);
    const offline: typeof fetch = async () => {
      throw new TypeError("Failed to fetch");
    };
    await expect(searchEnaStudies("malaria", { fetch: offline })).rejects.toThrow(/ENA search failed: The browser blocked access to ENA/);
  });

  it("skips study and run rows without a study accession", async () => {
    const studyTsv = `${studies.trimEnd()}\n\tSRP000001\tNo accession\n`;
    const runTsv = `${readRuns.trimEnd()}\n\t1000;1000\n`;
    const { fetch, queries } = recordingFetch({ study: studyTsv, read_run: runTsv });
    const hits = await searchEnaStudies("MAD4HatTeR", { fetch });
    expect(hits.map((h) => h.accession)).toEqual(["PRJNA1252738"]);
    expect(hits[0]!.runCount).toBe(5);
    expect(queries.read_run).not.toContain('study_accession=""');
  });
});

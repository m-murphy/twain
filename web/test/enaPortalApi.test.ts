import { describe, expect, it } from "vitest";
import { enaUnreachableMessage, parseEnaTsv } from "../src/lib/ena/portalApi";

describe("parseEnaTsv", () => {
  it("keys each row by the header, trimming cells and reading missing cells as empty", () => {
    expect(parseEnaTsv("run_accession\tfastq_md5\r\nSRR1 \tabc\nSRR2\n")).toEqual([
      { run_accession: "SRR1", fastq_md5: "abc" },
      { run_accession: "SRR2", fastq_md5: "" },
    ]);
  });

  it("returns no rows for an empty or header-only body", () => {
    expect(parseEnaTsv("")).toEqual([]);
    expect(parseEnaTsv("run_accession\n")).toEqual([]);
  });
});

describe("enaUnreachableMessage", () => {
  const url = "https://www.ebi.ac.uk/ena/portal/api/filereport?accession=SRR1";

  it("says the browser blocked access to ENA and suggests checking the connection and blockers", () => {
    const message = enaUnreachableMessage(url);
    expect(message).toMatch(/browser blocked access to ENA/);
    expect(message).toMatch(/connection/);
    expect(message).toMatch(/content blocker/);
    expect(message).toContain("https://www.ebi.ac.uk");
    // The deployed policy allows ENA, so there's no self-hosting hint.
    expect(message).not.toMatch(/VITE_EXTRA_CONNECT_ORIGINS/);
  });

  it("adds a self-hosting hint when the Content Security Policy doesn't allow the origin", () => {
    const message = enaUnreachableMessage(url, ["'self'"]);
    expect(message).toMatch(/Content Security Policy doesn't allow https:\/\/www\.ebi\.ac\.uk/);
    expect(message).toMatch(/VITE_EXTRA_CONNECT_ORIGINS/);
  });
});

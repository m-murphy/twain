/** Run Detail's Sources card for ENA runs: how each sample's reads arrived, why any fell back, and the .sra's verification. */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { SourcesCard } from "../src/components/SourcesCard";
import { buildResolverRegistry } from "../src/lib/remote/resolverRegistry";
import { createEnaResolver } from "../src/lib/remote/resolvers/ena";
import type { InputSourceRecord } from "../src/types";

const registry = buildResolverRegistry([createEnaResolver()]);
const ODP = "https://sra-pub-run-odp.s3.amazonaws.com";
const MD5 = "0123456789abcdef0123456789abcdef";

const enaMates = (acc: string): InputSourceRecord["mates"] =>
  [1, 2].map((mate) => ({
    mate: mate as 1 | 2,
    name: `${acc}_${mate}.fastq.gz`,
    bytes: 14_000_000,
    bytesVerified: true,
    md5Verified: true,
    md5: "f".repeat(32),
  }));

const odp = (acc: string, crcVerified = true, blobChecksum = crcVerified ? "crc32" : "none"): InputSourceRecord => ({
  sample: acc,
  provider: "ena",
  mates: [],
  container: {
    name: `${acc}.sra`,
    bytes: 26_608_227,
    uri: `${ODP}/sra/${acc}/${acc}`,
    md5: MD5,
    bytesVerified: true,
    md5Verified: false,
    crcVerified,
    format: "sra",
  },
  attributes: { run_accession: acc, transport: "aws-odp-sra", sra_url: `${ODP}/sra/${acc}/${acc}`, sra_blob_checksum: blobChecksum },
});
const fellBack = (acc: string, reason: string): InputSourceRecord => ({
  sample: acc,
  provider: "ena",
  mates: enaMates(acc),
  attributes: { run_accession: acc, transport: "ena-fastq", fallback_reason: reason },
});
const plainEna = (acc: string, transport?: string): InputSourceRecord => ({
  sample: acc,
  provider: "ena",
  mates: enaMates(acc),
  attributes: { run_accession: acc, ...(transport ? { transport } : {}) },
});

const render = (inputSources: InputSourceRecord[]) => renderToStaticMarkup(createElement(SourcesCard, { inputSources, registry }));
const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/\s+/g, " ");

describe("SourcesCard transports", () => {
  it("shows an ODP sample's transport, the .sra's size, MD5 and verification, and its AWS Open Data link", () => {
    const html = render([odp("SRR33216516", false), odp("SRR11867614")]);
    const t = text(html);
    expect(t).toContain("AWS Open Data · .sra");
    expect(t).toContain("SRR33216516.sra");
    expect(t).toContain("25.4 MB");
    expect(t).toContain(MD5);
    // Size checked against Content-Length on both; blob checksums only on the archive that carries them.
    expect(t).toMatch(/size ✓/);
    expect(t).toMatch(/SRR11867614\.sra .*CRC-32 ✓/);
    expect(t).toMatch(/SRR33216516\.sra .*no blob checksums/);
    expect(html).toContain(`href="${ODP}/sra/SRR33216516/SRR33216516"`);
    expect(t).toContain("AWS Open Data SRR33216516");
    expect(t).not.toContain("fell back");
  });

  it("names the blob checksum kind it verified", () => {
    const t = text(render([odp("SRR1", true, "md5"), odp("SRR2", false, "mixed"), { ...odp("SRR3", true), attributes: { transport: "aws-odp-sra" } }]));
    expect(t).toMatch(/SRR1\.sra .*MD5 ✓/);
    expect(t).not.toMatch(/SRR1\.sra [^S]*CRC/);
    expect(t).toMatch(/SRR2\.sra .*some blobs without checksums/);
    // A record without the kind (none recorded) still says what was checked.
    expect(t).toMatch(/SRR3\.sra .*blob checksums ✓/);
  });

  it("shows a fallback sample as ENA FASTQ with its reason, counted by reason", () => {
    const t = text(
      render([odp("SRR1"), fellBack("SRR2", "not-in-odp"), fellBack("SRR3", "not-in-odp"), fellBack("SRR4", "aligned")])
    );
    expect(t).toContain("ENA · .fastq.gz");
    expect(t).toMatch(/3 fell back to ENA: not in AWS Open Data ×2, aligned cSRA ×1/);
    expect(t).toMatch(/SRR4 ENA · \.fastq\.gz .*aligned cSRA/);
  });

  it("an ENA FASTQ run that never tried the fast path shows its transport with no reason, and an old run shows none", () => {
    const t = text(render([plainEna("SRR5", "ena-fastq")]));
    expect(t).toContain("ENA · .fastq.gz");
    expect(t).not.toContain("fell back");
    expect(t).not.toContain("AWS Open Data");
    // Runs recorded before transports existed: the card is as it was.
    const old = text(render([plainEna("SRR6")]));
    expect(old).not.toContain("Transport");
    expect(old).not.toContain(".fastq.gz ·");
  });
});

/**
 * ENA remote fetch resolver (main thread). ENA FASTQs are public HTTPS files on
 * `ftp.sra.ebi.ac.uk`, so the plan is the descriptor's URL with no credentials and no API call.
 */
import type { InputSourceRecord } from "../../../types";
import { enaAccessionListFromInputSources } from "../../ena/accessionList";
import { classifyAccession, type EnaAccessionKind } from "../../ena/accessions";
import { isEnaFastqUrl } from "../../ena/catalog";
import { ENA_FASTQ_ORIGIN, INSTRUMENT_MODEL_ATTRIBUTE, enaBrowserUrl } from "../../ena/endpoints";
import { RemoteFetchError } from "../fetchPipeline";
import type { FetchPlan } from "../fetchPlan";
import { odpSraUrl } from "../../sraTransport";
import { defineResolver, type InputSourceLink, type RemoteFetchResolver } from "../resolver";

/** The descriptor attributes recorded as the input source, in provenance order. */
const INPUT_SOURCE_ATTRIBUTES = [
  "study_accession",
  "secondary_study_accession",
  "run_accession",
  "sample_accession",
  "experiment_accession",
  INSTRUMENT_MODEL_ATTRIBUTE,
  "ena_query_time",
] as const;

const LINKED_ACCESSIONS: ReadonlyArray<readonly [attribute: string, kind: EnaAccessionKind]> = [
  ["study_accession", "study"],
  ["sample_accession", "sample"],
  ["run_accession", "run"],
];

/** ENA browser links for the record's study, sample and run, skipping any value that isn't one. */
function enaBrowserLinks(record: InputSourceRecord): InputSourceLink[] {
  const links: InputSourceLink[] = [];
  for (const [attribute, kind] of LINKED_ACCESSIONS) {
    const value = record.attributes[attribute];
    const acc = value === undefined ? null : classifyAccession(value);
    if (acc?.kind !== kind) continue;
    links.push({ label: `ENA ${kind} ${acc.accession}`, href: enaBrowserUrl(acc.accession) });
  }
  // The `.sra` the reads came from on the fast path: its canonical bucket URL, never the proxy.
  const sraUrl = record.container?.uri;
  const run = record.attributes.run_accession;
  if (record.attributes.transport === "aws-odp-sra" && run && sraUrl === odpSraUrl(run)) {
    links.push({ label: `AWS Open Data ${run}`, href: sraUrl });
  }
  return links;
}

export function createEnaResolver(): RemoteFetchResolver<"ena"> {
  return defineResolver({
    kind: "ena",

    toInputSource(d) {
      const source = d.sourceAttributes ?? {};
      const attributes: Record<string, string> = { run_accession: d.runAccession };
      for (const key of INPUT_SOURCE_ATTRIBUTES) {
        const value = source[key];
        if (value) attributes[key] = value;
      }
      // The archive's chemistry hint, applied as the sample's demux chemistry under a run-level
      // `auto`; provenance keeps the run-level options, so this records the per-sample choice.
      if (d.chemistryHint) attributes.chemistry_hint = d.chemistryHint;
      return { uri: d.url, attributes };
    },

    presentInputSource: enaBrowserLinks,

    citeInputSources(records) {
      const text = enaAccessionListFromInputSources(records);
      return text ? { label: "Copy accession list", text } : null;
    },

    async resolve(d): Promise<FetchPlan> {
      const plan: FetchPlan = { url: d.url, displayName: d.name };
      if (!isEnaFastqUrl(d.url)) {
        throw new RemoteFetchError({
          plan,
          failure: "http",
          detail: `not an ENA FASTQ URL on ${ENA_FASTQ_ORIGIN}`,
          retryable: false,
        });
      }
      const expected: NonNullable<FetchPlan["expected"]> = {};
      if (typeof d.size === "number" && d.size > 0) expected.bytes = d.size;
      if (d.expectedMd5) expected.md5 = d.expectedMd5;
      if (Object.keys(expected).length > 0) plan.expected = expected;
      return plan;
    },
  });
}

export default createEnaResolver();

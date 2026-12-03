/**
 * ENA remote fetch resolver (main thread). ENA FASTQs are public HTTPS files on
 * `ftp.sra.ebi.ac.uk`, so the plan is the descriptor's URL with no credentials and no API call.
 */
import { isEnaFastqUrl } from "../../ena/catalog";
import { RemoteFetchError } from "../fetchPipeline";
import type { FetchPlan } from "../fetchPlan";
import { defineResolver, type RemoteFetchResolver } from "../resolver";

export function createEnaResolver(): RemoteFetchResolver<"ena"> {
  return defineResolver({
    kind: "ena",

    toInputSource(d) {
      return { uri: d.url, attributes: { run_accession: d.runAccession } };
    },

    async resolve(d): Promise<FetchPlan> {
      const plan: FetchPlan = { url: d.url, displayName: d.name };
      if (!isEnaFastqUrl(d.url)) {
        throw new RemoteFetchError({
          plan,
          failure: "http",
          detail: "not an ENA FASTQ URL on https://ftp.sra.ebi.ac.uk",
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

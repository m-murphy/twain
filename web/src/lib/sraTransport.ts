/**
 * Transport planner (pure, main thread): decides how a staged pair's reads reach the worker.
 * A paired ENA run can download as one `.sra` from the AWS Open Data bucket through the SRA proxy
 * (`aws-odp-sra`) instead of as two `.fastq.gz` from ENA (`ena-fastq`). Staging is unchanged; the
 * choice is made per dispatch, so a later fallback can flip one sample back to ENA.
 */
import type { ContainerVerification, FetchPlan } from "./remote/fetchPlan";
import { sraProxyRunUrl } from "./sraProxy";
import { isRemoteFastq, type EnaRemoteFastq } from "../types";

/** How a sample's reads reach the worker. Pairs that aren't ENA runs have none (`null`). */
export type SampleTransport = "aws-odp-sra" | "ena-fastq";

/**
 * The `SraUnsupportedError` codes the `.sra` reader throws (`code: message`). Canonical list:
 * `SraError::code` in `src/sra/error.rs`; `ts/src/types.ts` keeps its own copy.
 */
const SRA_ERROR_CODES = [
  "not-sra",
  "aligned",
  "no-quality",
  "single-end",
  "unsupported-layout",
  "unsupported-codec",
  "corrupt",
  "io",
] as const;
export type SraErrorCode = (typeof SRA_ERROR_CODES)[number];

/** Why an ODP attempt failed, recorded as the sample's `fallback_reason`: a reader code or a transport reason. */
const ODP_FAILURE_REASONS = [...SRA_ERROR_CODES, "not-in-odp", "proxy-unavailable", "spot-count-mismatch", "sra-error"] as const;
export type OdpFailureReason = (typeof ODP_FAILURE_REASONS)[number];

const sraErrorCodes: ReadonlySet<string> = new Set(SRA_ERROR_CODES);
const odpFailureReasons: ReadonlySet<string> = new Set(ODP_FAILURE_REASONS);

export function isSraErrorCode(v: unknown): v is SraErrorCode {
  return typeof v === "string" && sraErrorCodes.has(v);
}

/** The code of a WASM `SraUnsupportedError` (`"<code>: …"`), or `null` for any other error. Mirrors `sraErrorCode` in `ts/src/parsers.ts`. */
export function sraErrorCodeOf(err: unknown): SraErrorCode | null {
  if (!(err instanceof Error) || err.name !== "SraUnsupportedError") return null;
  const code = err.message.slice(0, Math.max(0, err.message.indexOf(":")));
  return isSraErrorCode(code) ? code : null;
}

export function isOdpFailureReason(v: unknown): v is OdpFailureReason {
  return typeof v === "string" && odpFailureReasons.has(v);
}

/** The transport chip and Sources card label. */
export const TRANSPORT_LABELS: Record<SampleTransport, string> = {
  "aws-odp-sra": "AWS Open Data · .sra",
  "ena-fastq": "ENA · .fastq.gz",
};

/** Why a sample fell back to ENA FASTQ, in words. */
export const FALLBACK_REASON_LABELS: Record<OdpFailureReason, string> = {
  "not-in-odp": "not in AWS Open Data",
  "proxy-unavailable": "SRA proxy unavailable",
  "spot-count-mismatch": "spot count differs from ENA",
  "sra-error": "unexpected .sra error",
  "not-sra": "not an .sra file",
  aligned: "aligned cSRA",
  "no-quality": "no quality scores",
  "single-end": "single-end .sra",
  "unsupported-layout": "unsupported .sra layout",
  "unsupported-codec": "unsupported .sra encoding",
  corrupt: "corrupt .sra",
  io: ".sra read error",
};

export function isSampleTransport(v: unknown): v is SampleTransport {
  return v === "aws-odp-sra" || v === "ena-fastq";
}

/** How a sample's reads arrived, kept on its completed checkpoint entry and recorded in provenance. */
export interface SampleTransportResult {
  transport: SampleTransport;
  /** Set for `aws-odp-sra`: the `.sra` file's verification. */
  container?: ContainerVerification;
  /** Set for `ena-fastq` after a failed ODP attempt in this session: why it fell back. */
  fallbackReason?: OdpFailureReason;
}

/** Run accessions the proxy serves (it refuses anything else with 400). Keep in step with `RUN_ACCESSION` in `web/sra-odp-proxy/src/index.ts`. */
const ODP_RUN_ACCESSION = /^[SED]RR\d{1,12}$/;

/** The public AWS Open Data bucket that mirrors SRA runs. */
export const AWS_ODP_SRA_ORIGIN = "https://sra-pub-run-odp.s3.amazonaws.com";

export interface TransportContext {
  /** `sraProxyBaseUrl()`: `null` when the build has no proxy. */
  proxyBaseUrl: string | null;
  /** The run's fast-path switch (defaults on; the ENA tab sets it). */
  fastPath: boolean;
  /** The run's fast-path breaker opened after repeated proxy failures. */
  breakerOpen?: boolean;
  /** This sample already fell back to ENA FASTQ in this run. */
  fellBack?: boolean;
}

/** Both mates when the pair is two `ena` descriptors, else `null`. */
function enaMates(pair: { r1: unknown; r2: unknown }): [EnaRemoteFastq, EnaRemoteFastq] | null {
  const { r1, r2 } = pair;
  return isRemoteFastq(r1) && isRemoteFastq(r2) && r1.kind === "ena" && r2.kind === "ena" ? [r1, r2] : null;
}

/** The run accession both mates share when the pair is two `ena` descriptors, else `null`. */
export function enaPairRunAccession(pair: { r1: unknown; r2: unknown }): string | null {
  const mates = enaMates(pair);
  return mates && mates[0].runAccession === mates[1].runAccession ? mates[0].runAccession : null;
}

/**
 * `aws-odp-sra` when the pair is eligible for the fast path, `ena-fastq` for other ENA pairs, and
 * `null` for pairs that aren't ENA runs or when the build has no proxy (ENA runs then behave as
 * before the fast path existed: no transport is recorded or shown).
 */
export function planTransport(pair: { r1: unknown; r2: unknown }, ctx: TransportContext): SampleTransport | null {
  if (ctx.proxyBaseUrl === null || !enaMates(pair)) return null;
  const acc = enaPairRunAccession(pair);
  const eligible = ctx.fastPath && !ctx.breakerOpen && !ctx.fellBack && acc !== null && ODP_RUN_ACCESSION.test(acc);
  return eligible ? "aws-odp-sra" : "ena-fastq";
}

/** The fetch plan for a run's `.sra` through the proxy. The bucket publishes no MD5, and the size comes from `Content-Length`. */
export function odpSraFetchPlan(proxyBaseUrl: string, runAccession: string): FetchPlan {
  return { url: sraProxyRunUrl(proxyBaseUrl, runAccession), displayName: `${runAccession}.sra` };
}

/** The canonical public URL of a run's `.sra`, recorded in provenance instead of the deployment's proxy. */
export function odpSraUrl(runAccession: string): string {
  const acc = encodeURIComponent(runAccession);
  return `${AWS_ODP_SRA_ORIGIN}/sra/${acc}/${acc}`;
}

/** Consecutive `proxy-unavailable` fallbacks that open a run's fast-path breaker. */
export const FAST_PATH_BREAKER_THRESHOLD = 3;

/**
 * A run's fast-path breaker (in memory only, so a resumed run tries ODP again). It opens after
 * `FAST_PATH_BREAKER_THRESHOLD` consecutive `proxy-unavailable` fallbacks; any other ODP outcome (a
 * success, or a per-run reason such as `not-in-odp`, which the proxy answered) resets the streak.
 */
export interface FastPathBreaker {
  readonly open: boolean;
  /** Records a finished ODP attempt: its fallback reason, or `null` when it succeeded. True when this opened the breaker. */
  record(reason: OdpFailureReason | null): boolean;
}

export function createFastPathBreaker(threshold = FAST_PATH_BREAKER_THRESHOLD): FastPathBreaker {
  let streak = 0;
  let open = false;
  return {
    get open() {
      return open;
    },
    record(reason) {
      if (open) return false;
      streak = reason === "proxy-unavailable" ? streak + 1 : 0;
      if (streak < threshold) return false;
      open = true;
      return true;
    },
  };
}

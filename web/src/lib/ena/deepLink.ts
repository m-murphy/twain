/**
 * ENA deep links: `#/new?source=ena&acc=PRJNA1252738&runs=SRR…+SRR…&panel=…` opens New Run on the
 * ENA tab with the accessions looked up, the run subset selected and the panel hint applied. The
 * hash itself goes through the URL state module; this module only reads and writes its params.
 */
import { DEFAULT_RUN_VIEW, serializeAppHash } from "../urlState";
import { classifyAccessions } from "./accessions";
import type { EnaCatalog } from "./catalog";
import { defaultSelection } from "./catalogView";

export interface EnaDeepLink {
  /** Accessions to look up, normalised. */
  accessions: string[];
  /** Runs to select once the catalog resolves; empty keeps the default selection. */
  runs: string[];
  /** A panel preset id to preselect in New Run. */
  panel?: string;
}

const accessionsIn = (text: string | undefined) =>
  classifyAccessions(text ?? "").accessions.map((a) => a.accession);

/** The ENA link in a New Run route's params, or `null` when the params aren't an ENA link. */
export function parseEnaDeepLink(params: Readonly<Record<string, string>> | undefined): EnaDeepLink | null {
  if (params?.source !== "ena") return null;
  const accessions = accessionsIn(params.acc);
  if (accessions.length === 0) return null;
  const link: EnaDeepLink = { accessions, runs: accessionsIn(params.runs) };
  if (params.panel) link.panel = params.panel;
  return link;
}

/** New Run route params for a link. Lists are space-separated, which reads as `+` in the URL. */
export function enaDeepLinkParams(link: EnaDeepLink): Record<string, string> {
  const params: Record<string, string> = { source: "ena", acc: link.accessions.join(" ") };
  if (link.runs.length > 0) params.runs = link.runs.join(" ");
  if (link.panel) params.panel = link.panel;
  return params;
}

/** The full share URL: `base` (origin and path of the app) plus the New Run hash. */
export function enaShareUrl(link: EnaDeepLink, base: string): string {
  const hash = serializeAppHash({
    route: { kind: "new-run", params: enaDeepLinkParams(link) },
    runView: { ...DEFAULT_RUN_VIEW },
  });
  return `${base.replace(/#.*$/, "")}${hash}`;
}

/**
 * The link that reproduces the current catalog and selection. Runs are listed (in catalog order)
 * only when the selection differs from what the recipient would get by default.
 */
export function enaDeepLinkFromCatalog(
  catalog: EnaCatalog,
  selected: ReadonlySet<string>,
  panel?: string | null
): EnaDeepLink {
  const defaults = defaultSelection(catalog.runs);
  const isDefault = defaults.size === selected.size && [...selected].every((r) => defaults.has(r));
  const link: EnaDeepLink = {
    accessions: catalog.resolved.map((a) => a.accession),
    runs: isDefault ? [] : catalog.runs.filter((r) => selected.has(r.runAccession)).map((r) => r.runAccession),
  };
  if (panel) link.panel = panel;
  return link;
}

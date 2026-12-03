/** ENA hosts, URLs and attribute keys shared by the catalog, resolver, download limits and UI. */

/** Host that serves ENA's public FASTQ files over HTTPS. */
export const ENA_FASTQ_HOST = "ftp.sra.ebi.ac.uk";
export const ENA_FASTQ_ORIGIN = `https://${ENA_FASTQ_HOST}`;

/** Input-source attribute holding the archive's instrument model (e.g. "Illumina NextSeq 500"). */
export const INSTRUMENT_MODEL_ATTRIBUTE = "instrument_model";

const ENA_BROWSER_VIEW = "https://www.ebi.ac.uk/ena/browser/view/";

/** The ENA browser page for a study, sample, experiment or run accession. */
export function enaBrowserUrl(accession: string): string {
  return `${ENA_BROWSER_VIEW}${encodeURIComponent(accession)}`;
}

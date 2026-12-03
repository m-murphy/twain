import {
  illuminaSheetToRows,
  looksLikeIlluminaSampleSheet,
  parseIlluminaSampleSheet,
} from "../../lib/illuminaSampleSheet";
import type { SampleSheetSniffer } from "../types";

/**
 * Claims Illumina `SampleSheet.csv` text (`[Header]` / `[Data]` / `[BCLConvert_Data]`). Throws when the
 * text has Illumina sections but no data section, so the upload reports a clear error instead of
 * falling through to the plate-map parser.
 */
const illumina: SampleSheetSniffer = {
  id: "illumina",
  order: 10,
  sniff: (text) => {
    if (!looksLikeIlluminaSampleSheet(text)) return null;
    const sheet = parseIlluminaSampleSheet(text);
    return { rows: illuminaSheetToRows(sheet), rowOrder: true, sheetVersion: sheet.version };
  },
};

export default illumina;

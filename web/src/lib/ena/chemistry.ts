/**
 * Chemistry hints from the archive's `instrument_model`. SRA-normalised headers (`@SRR….1 1/1`)
 * carry no instrument, so the demux detector can't tell 2-colour from 4-colour on archive reads.
 * The table is explicit: an instrument it doesn't list gets no hint and keeps `auto` detection.
 */
import type { ChemistryHint, ChemistryMode, InputSourceRecord } from "../../types";
import { INPUT_PROVIDER_LABELS } from "../inputSources";
import { INSTRUMENT_MODEL_ATTRIBUTE } from "./endpoints";

/** Matched against the model with any leading "Illumina " removed, case-insensitively. */
const INSTRUMENT_CHEMISTRY: ReadonlyArray<readonly [RegExp, ChemistryHint]> = [
  [/^nextseq\b/, "2colour"],
  [/^novaseq\b/, "2colour"],
  [/^iseq\b/, "2colour"],
  [/^miniseq\b/, "2colour"],
  [/^miseq\b/, "4colour"],
  [/^hiseq (2000|2500|3000|4000|x)\b/, "4colour"],
  [/^genome analyzer\b/, "4colour"],
];

export function chemistryHintForInstrument(instrumentModel: string): ChemistryHint | undefined {
  const model = instrumentModel
    .trim()
    .toLowerCase()
    .replace(/^illumina\s+/, "")
    .replace(/\s+/g, " ");
  return INSTRUMENT_CHEMISTRY.find(([pattern]) => pattern.test(model))?.[1];
}

export const CHEMISTRY_HINT_LABELS: Record<ChemistryHint, string> = { "2colour": "2-colour", "4colour": "4-colour" };

/**
 * Where a sample's chemistry came from, for QC and live telemetry. The demux summary reports
 * `explicit` for both a user-forced chemistry and an archive hint, so the source is reconstructed
 * from the run option and the sample's recorded input-source attributes.
 */
export function chemistrySourceLabel(args: {
  runChemistry: ChemistryMode;
  inputSource: Pick<InputSourceRecord, "provider" | "attributes"> | undefined;
}): string {
  const { runChemistry, inputSource } = args;
  if (runChemistry !== "auto") return `Run option (${CHEMISTRY_HINT_LABELS[runChemistry]})`;
  const model = inputSource?.attributes[INSTRUMENT_MODEL_ATTRIBUTE];
  if (inputSource && model && chemistryHintForInstrument(model)) {
    return `${INPUT_PROVIDER_LABELS[inputSource.provider]} ${INSTRUMENT_MODEL_ATTRIBUTE}: ${model}`;
  }
  return "Detected from reads";
}

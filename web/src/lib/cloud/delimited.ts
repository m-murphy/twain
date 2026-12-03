/**
 * Delimited text (TSV/CSV) shared by the manifest parsers: one line at a time, since manifests
 * never quote line breaks. Pure and UI-free.
 */

export type Delimiter = "\t" | ",";

/** Tab when the line has one, else comma when it has one, else `null`. */
export function detectDelimiter(line: string): Delimiter | null {
  if (line.includes("\t")) return "\t";
  if (line.includes(",")) return ",";
  return null;
}

/**
 * Splits one line into trimmed cells. A double quote opens a quoted cell only at the start of the
 * cell (leading spaces allowed); inside it the delimiter is literal and `""` is a quote. A quote
 * anywhere else is kept as written.
 */
export function splitDelimitedLine(line: string, delim: Delimiter): string[] {
  const out: string[] = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quoted) {
      if (ch === '"' && line[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"' && cell.trim() === "") {
      quoted = true;
      cell = "";
    } else if (ch === delim) {
      out.push(cell.trim());
      cell = "";
    } else cell += ch;
  }
  out.push(cell.trim());
  return out;
}

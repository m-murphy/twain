/** "1 file", "2 files", "1,204 files": a count with its noun, pluralised by adding "s". */
export function plural(n: number, word: string): string {
  return `${n.toLocaleString("en-US")} ${word}${n === 1 ? "" : "s"}`;
}

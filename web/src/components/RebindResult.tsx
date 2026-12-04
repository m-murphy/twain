import type { RebindSummary } from "../lib/runRecovery";

function Section({ title, lines, error }: { title: string; lines: readonly string[] | undefined; error?: boolean }) {
  if (!lines || lines.length === 0) return null;
  return (
    <div>
      <div style={{ fontWeight: 600, ...(error ? { color: "var(--err)" } : {}) }}>
        {title} ({lines.length})
      </div>
      <ul style={{ margin: "2px 0 0", paddingLeft: 18, overflowWrap: "anywhere" }}>
        {lines.map((line) => (
          <li key={line}>{line}</li>
        ))}
      </ul>
    </div>
  );
}

/**
 * What a resume matched among the files or links it was given (a folder walk, a re-selection or a
 * re-paste): found samples, missing files, files with the wrong size, names pasted twice and links
 * that aren't needed. Shown on the resume card before the user confirms.
 */
export function RebindResult({ summary }: { summary: RebindSummary }) {
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 6, fontSize: 13 }}>
      <div>{summary.found}</div>
      <Section title="Missing" lines={summary.missing} />
      <Section title="Wrong size" lines={summary.sizeMismatch} error />
      <Section title="Pasted twice" lines={summary.duplicates} error />
      <Section title="Not needed (ignored)" lines={summary.extra} />
    </div>
  );
}

import { rebindSummary, type LocalRebindResult } from "../lib/runRecovery";

/**
 * What a resume matched among the files it was given (a folder walk or a re-selection): found
 * samples, missing files and files with the wrong size. Shown on the resume card before the user
 * confirms.
 */
export function RebindResult({ result }: { result: LocalRebindResult }) {
  const summary = rebindSummary(result);
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 6, fontSize: 13 }}>
      <div>{summary.found}</div>
      {summary.missing.length > 0 && (
        <div>
          <div style={{ fontWeight: 600 }}>Missing ({summary.missing.length})</div>
          <ul style={{ margin: "2px 0 0", paddingLeft: 18 }}>
            {summary.missing.map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
        </div>
      )}
      {summary.sizeMismatch.length > 0 && (
        <div>
          <div style={{ fontWeight: 600, color: "var(--err)" }}>Wrong size ({summary.sizeMismatch.length})</div>
          <ul style={{ margin: "2px 0 0", paddingLeft: 18 }}>
            {summary.sizeMismatch.map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

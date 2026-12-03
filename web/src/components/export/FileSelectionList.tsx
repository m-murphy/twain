import { formatBytes } from "../../lib/format";
import type { ExportFileOption } from "../../lib/cloud/exportTransfer";

export interface FileSelectionListProps {
  files: readonly ExportFileOption[];
  selected: ReadonlySet<string>;
  onChange(next: Set<string>): void;
  disabled?: boolean;
}

/** Sum of the known sizes of `paths`, and how many have no size until read. */
export function selectionTotal(files: readonly ExportFileOption[], selected: ReadonlySet<string>) {
  let bytes = 0;
  let unknown = 0;
  for (const f of files) {
    if (!selected.has(f.path)) continue;
    if (f.size === null) unknown++;
    else bytes += f.size;
  }
  return { bytes, unknown };
}

export function formatSelectionTotal(files: readonly ExportFileOption[], selected: ReadonlySet<string>): string {
  const { bytes, unknown } = selectionTotal(files, selected);
  const count = `${selected.size} file${selected.size === 1 ? "" : "s"}`;
  if (unknown === selected.size) return count;
  return `${count} · ${formatBytes(bytes)}${unknown > 0 ? ` + ${unknown} sized on upload` : ""}`;
}

/** Checkbox list of export files with sizes, select all/none and a running total. */
export function FileSelectionList({ files, selected, onChange, disabled }: FileSelectionListProps) {
  const selectable = files.filter((f) => !f.disabledReason);
  const toggle = (path: string) => {
    const next = new Set(selected);
    if (next.has(path)) next.delete(path);
    else next.add(path);
    onChange(next);
  };
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
      <div className="xd-list-head">
        <span>{formatSelectionTotal(files, selected)}</span>
        <span style={{ display: "flex", gap: 4 }}>
          <button type="button" className="btn sm ghost" disabled={disabled} onClick={() => onChange(new Set(selectable.map((f) => f.path)))}>
            All
          </button>
          <button type="button" className="btn sm ghost" disabled={disabled} onClick={() => onChange(new Set())}>
            None
          </button>
        </span>
      </div>
      <div className="xd-list">
        {files.map((f) => (
          <label key={f.path} className={`xd-row${f.disabledReason ? " disabled" : ""}`}>
            <input
              type="checkbox"
              checked={selected.has(f.path)}
              disabled={disabled || !!f.disabledReason}
              onChange={() => toggle(f.path)}
            />
            <span className="xd-name">{f.path}</span>
            {f.disabledReason ? (
              <span className="pill err">{f.disabledReason}</span>
            ) : (
              <span className="xd-meta">{f.size === null ? "—" : formatBytes(f.size)}</span>
            )}
          </label>
        ))}
      </div>
    </div>
  );
}

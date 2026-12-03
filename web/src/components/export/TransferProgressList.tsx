import { AlertCircle, CheckCircle2, Circle, Loader2 } from "lucide-react";
import { formatBytes } from "../../lib/format";
import type { CorsAccess } from "../../lib/cloud/corsConfig";
import { summariseTransfers, type TransferItemState } from "../../lib/cloud/transferSession";
import { DiagnosisSummary } from "../../sources/cloud/DiagnosisSummary";
import "../../sources/cloud/cloud.css";

export interface TransferProgressListProps {
  items: readonly TransferItemState[];
  corsAccess: CorsAccess;
}

function StatusIcon({ status }: { status: TransferItemState["status"] }) {
  switch (status) {
    case "done":
      return <CheckCircle2 size={14} style={{ color: "var(--ok)" }} />;
    case "failed":
      return <AlertCircle size={14} style={{ color: "var(--err)" }} />;
    case "active":
      return <Loader2 size={14} className="spin" style={{ color: "var(--brand)" }} />;
    case "pending":
      return <Circle size={14} style={{ color: "var(--fg-3)" }} />;
  }
}

function meta(item: TransferItemState): string {
  switch (item.status) {
    case "done":
      return formatBytes(item.bytesSent ?? 0);
    case "active":
      return item.detail ?? "Uploading";
    case "failed":
      return item.diagnosis?.title ?? "Failed";
    case "pending":
      return item.bytes === null ? "Waiting" : `Waiting · ${formatBytes(item.bytes)}`;
  }
}

/** Per-file upload status, an overall bar, and grouped diagnoses (with CORS guidance) for failures. */
export function TransferProgressList({ items, corsAccess }: TransferProgressListProps) {
  const sum = summariseTransfers(items);
  const pct = sum.total === 0 ? 0 : Math.round(((sum.done + sum.failed) / sum.total) * 100);
  const diagnosed = items.flatMap((i) => (i.status === "failed" && i.diagnosis ? [{ name: i.label, diagnosis: i.diagnosis }] : []));
  const undiagnosed = items.filter((i) => i.status === "failed" && !i.diagnosis);
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
      <div className="xd-list-head">
        <span>
          {sum.done} of {sum.total} uploaded
          {sum.failed > 0 ? ` · ${sum.failed} failed` : ""}
          {sum.bytesDone > 0 ? ` · ${formatBytes(sum.bytesDone)}` : ""}
        </span>
      </div>
      <div className="xd-progress" aria-hidden>
        <div style={{ width: `${pct}%` }} />
      </div>
      <div className="xd-list" role="list">
        {items.map((item) => (
          <div key={item.id} className="xd-row" role="listitem">
            <StatusIcon status={item.status} />
            <span className="xd-name">{item.label}</span>
            <span className="xd-meta">{meta(item)}</span>
          </div>
        ))}
      </div>
      <DiagnosisSummary items={diagnosed} access={corsAccess} />
      {undiagnosed.map((i) => (
        <div key={i.id} className="alert-banner err">
          {i.label}: {i.error ?? "Failed"}
        </div>
      ))}
    </div>
  );
}

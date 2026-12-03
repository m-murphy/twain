import { corsProviderFor, type CorsAccess } from "../../lib/cloud/corsConfig";
import type { FetchDiagnosis } from "../../lib/cloud/fetchDiagnosis";
import { CorsConfigPanel } from "./CorsConfigPanel";

export interface DiagnosedItem {
  /** File or object name. */
  name: string;
  diagnosis: FetchDiagnosis;
}

export interface DiagnosisSummaryProps {
  items: readonly DiagnosedItem[];
  /** CORS guidance mode: imports need read-only, exports read-write. */
  access?: CorsAccess;
}

interface Group {
  key: string;
  diagnosis: FetchDiagnosis;
  names: string[];
}

const MAX_NAMES = 8;

/**
 * One callout per (cause, host): the diagnosis text, the affected names, and for CORS failures the
 * provider-specific CORS configuration. Shared by every Cloud storage mode.
 */
export function DiagnosisSummary({ items, access = "read-only" }: DiagnosisSummaryProps) {
  const groups = new Map<string, Group>();
  for (const { name, diagnosis } of items) {
    const key = `${diagnosis.code}|${diagnosis.host}|${diagnosis.providerCode ?? ""}`;
    const g = groups.get(key) ?? { key, diagnosis, names: [] };
    g.names.push(name);
    groups.set(key, g);
  }
  if (groups.size === 0) return null;
  return (
    <div className="cloud-diagnoses">
      {[...groups.values()].map((g) => (
        <div key={g.key} className={`alert-banner ${g.diagnosis.retryable ? "warn" : "err"} cloud-diagnosis`}>
          <div style={{ minWidth: 0, flex: 1 }}>
            <div style={{ fontWeight: 600 }}>
              {g.diagnosis.title} · {g.names.length} file{g.names.length === 1 ? "" : "s"}
            </div>
            <div>{g.diagnosis.message}</div>
            {g.diagnosis.detail && <div className="cloud-mono">{g.diagnosis.detail}</div>}
            <div className="cloud-mono cloud-names">
              {g.names.slice(0, MAX_NAMES).join(", ")}
              {g.names.length > MAX_NAMES ? ` and ${g.names.length - MAX_NAMES} more` : ""}
            </div>
            {g.diagnosis.showCorsConfig && (
              <CorsConfigPanel provider={corsProviderFor(g.diagnosis.provider)} access={access} />
            )}
          </div>
        </div>
      ))}
    </div>
  );
}

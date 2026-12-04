import { ShieldCheck } from "lucide-react";
import { useUsageNotice } from "../analytics";

interface UsageNoticeBarProps {
  onOpenDetails: () => void;
}

export function UsageNoticeBar({ onOpenDetails }: UsageNoticeBarProps) {
  const { showNotice, dismiss, optOut } = useUsageNotice();

  if (!showNotice) return null;

  return (
    <div className="usage-notice-bar" role="region" aria-label="Anonymous usage counts notice">
      <div className="usage-notice-text">
        <ShieldCheck size={15} style={{ color: "var(--brand)", flexShrink: 0, marginTop: 1 }} />
        <span>
          <strong>Anonymous usage counts are on.</strong> twain sends aggregate counts (panels,
          sample &amp; read totals, exports, and country) to help show impact to funders—never
          FASTQs, sequences, sample names, or cookies.
        </span>
      </div>
      <div className="usage-notice-actions">
        <button type="button" className="btn ghost sm" onClick={onOpenDetails}>
          Details
        </button>
        <button type="button" className="btn sm" onClick={optOut}>
          Turn off
        </button>
        <button type="button" className="btn primary sm" onClick={dismiss}>
          OK
        </button>
      </div>
    </div>
  );
}

/**
 * Haplotypes (`rv=haplotypes`). Placeholder for Ticket 07.
 *
 * Ticket 07 builds the `Within-amplicon` (curated physically phased windows from
 * `bundle.phased_windows`) and `Multi-locus profiles` (`bundle.sample_profiles` →
 * `computeProfilePrevalence`, already in `props.profilePrevalence`) tables here, switched by the
 * inner `.seg.sm` bound to `hapMode` / `resHapMode` (`rh`). Row clicks select `hap:<id>`
 * (HaplotypeInspector).
 */
import type { ResistanceViewProps } from "./types";

export function HaplotypesView({ hapMode, onPatchView, bundle, profilePrevalence }: ResistanceViewProps) {
  const windows = new Set(bundle.phased_windows.map((w) => w.window_id));
  return (
    <div className="res-overview">
      <div className="seg sm" role="group" aria-label="Haplotype mode" style={{ alignSelf: "flex-start" }}>
        <button type="button" className={hapMode === "within" ? "active" : ""} aria-pressed={hapMode === "within"} onClick={() => onPatchView({ resHapMode: "within" }, "push")}>
          Within-amplicon
        </button>
        <button type="button" className={hapMode === "multi" ? "active" : ""} aria-pressed={hapMode === "multi"} onClick={() => onPatchView({ resHapMode: "multi" }, "push")}>
          Multi-locus profiles
        </button>
      </div>
      <div className="card empty-state" role="status">
        <h3>{hapMode === "within" ? "Physically phased haplotypes" : "Multi-locus profiles"}</h3>
        <p>
          {hapMode === "within"
            ? `${windows.size} curated phased ${windows.size === 1 ? "window" : "windows"} projected.`
            : `${profilePrevalence.length} multi-locus ${profilePrevalence.length === 1 ? "profile" : "profiles"} evaluated.`}{" "}
          The haplotype tables are not built yet.
        </p>
      </div>
    </div>
  );
}

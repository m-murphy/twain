/**
 * Novel & Controls (`rv=novel`). Placeholder for Ticket 08.
 *
 * Ticket 08 builds the `Novel variants` table (`bundle.novel_variants`, already filtered by the
 * calling profile) and the `Controls` validation table (`bundle.control_validations`,
 * `bundle.negative_control_leaks`, with `CallGenotypeCell expected/mismatch`) here, switched by the
 * inner `.seg.sm` bound to `novelMode` / `resNovelMode` (`rn`). Control rows select
 * `control:SAMPLE` (ControlInspector).
 */
import type { ResistanceViewProps } from "./types";

export function NovelControlsView({ novelMode, onPatchView, bundle }: ResistanceViewProps) {
  const variants = new Set(bundle.novel_variants.map((v) => `${v.gene}:${v.aa_position}:${v.aa}`)).size;
  const controls = new Set(bundle.control_validations.map((v) => v.sample)).size;
  const mismatches = bundle.control_validations.filter((v) => v.verdict === "mismatch" || v.verdict === "mixed_unexpected").length;
  return (
    <div className="res-overview">
      <div className="seg sm" role="group" aria-label="Novel or controls" style={{ alignSelf: "flex-start" }}>
        <button type="button" className={novelMode === "novel" ? "active" : ""} aria-pressed={novelMode === "novel"} onClick={() => onPatchView({ resNovelMode: "novel" }, "push")}>
          Novel variants
        </button>
        <button type="button" className={novelMode === "controls" ? "active" : ""} aria-pressed={novelMode === "controls"} onClick={() => onPatchView({ resNovelMode: "controls" }, "push")}>
          Controls
        </button>
      </div>
      <div className="card empty-state" role="status">
        <h3>{novelMode === "novel" ? "Novel coding variants" : "Control validation"}</h3>
        <p>
          {novelMode === "novel"
            ? `${variants} distinct novel ${variants === 1 ? "variant" : "variants"} pass the active calling profile.`
            : `${controls} positive ${controls === 1 ? "control" : "controls"} validated · ${mismatches} expected-genotype ${mismatches === 1 ? "mismatch" : "mismatches"} · ${bundle.negative_control_leaks.length} negative-control leak ${bundle.negative_control_leaks.length === 1 ? "row" : "rows"}.`}{" "}
          The detail table is not built yet.
        </p>
      </div>
    </div>
  );
}

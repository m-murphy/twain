/**
 * Shared contract between the Resistance tab shell and its sub-views / inspectors
 * (Overview, Matrix, Haplotypes, Novel & Controls). Every view receives the same
 * `ResistanceViewProps`; views own their tables, the shell owns layout, toolbar and URL state.
 */
import type { AllelePrevalence, ProfilePrevalence, ResistanceCohort } from "../../lib/resistance/aggregate";
import type { ResSelection } from "../../lib/resistance/selection";
import type { ResistanceViewPrefs } from "../../lib/resistance/viewPrefs";
import type { ResistanceBundle, ResistanceCall } from "../../lib/resistanceBundle";
import type { ResistanceFilterSettings } from "../../lib/resistanceProfiles";
import type { SampleDisplayMap } from "../../lib/sampleNames";
import type { ResistanceHapMode, ResistanceNovelMode, ResistanceView, RunViewState } from "../../lib/urlState";
import type { RunRecord, SampleMeta, SampleQcRow } from "../../types";

export interface ResistanceViewProps {
  run: RunRecord;
  /** Projected bundle (never null inside a view). */
  bundle: ResistanceBundle;
  /** `bundle.calls` restricted to the active marker categories (all samples, controls included). */
  calls: readonly ResistanceCall[];
  /** Effective calling + aggregation settings. */
  settings: ResistanceFilterSettings;
  /** QC-scoped clinical cohort ∩ brush. */
  cohort: ResistanceCohort;
  /** Overall cohort per-allele prevalence under the active convention (`computeAllelePrevalence`). */
  prevalence: readonly AllelePrevalence[];
  /** Cohort multi-locus profile prevalence ranges (`computeProfilePrevalence`). */
  profilePrevalence: readonly ProfilePrevalence[];
  /** QC rows under the active QC profile (roles, verdicts, strains). */
  qcSamples: readonly SampleQcRow[];
  sampleMeta: Readonly<Record<string, SampleMeta | undefined>>;
  displayMap: SampleDisplayMap;
  /** URL-backed filters. */
  gene: string;
  query: string;
  groupBy: string | null;
  expandWt: boolean;
  hapMode: ResistanceHapMode;
  novelMode: ResistanceNovelMode;
  /** Keep only rows with discordant overlapping-target calls (set by the Alerts strip). */
  discordantOnly: boolean;
  prefs: ResistanceViewPrefs;
  /** Updates the `View ▾` layout preferences (e.g. the matrix Controls section collapse). */
  onChangePrefs?: (prefs: ResistanceViewPrefs) => void;
  /** The shared `brushedSamples` (unscoped; may include non-cohort samples). */
  brushedSamples?: readonly string[];
  /** Raw `rsel` plus its parsed form. */
  selection: string | null;
  parsedSelection: ResSelection | null;
  onSelect: (selection: string | null) => void;
  /** Patch Resistance URL state (e.g. `resExpandWt`, `resHapMode`). */
  onPatchView: (patch: Partial<RunViewState>, mode?: "push" | "replace" | "none") => void;
  /** Writes the shared `brushedSamples` (visible on every tab). */
  onBrushSamples: (samples: readonly string[], mode?: "push" | "none") => void;
  /** Switch sub-view (e.g. cards → Matrix). */
  onSwitchView: (view: ResistanceView) => void;
  /** Rows currently visible in this view, in order (inspector prev/next). Views report it here. */
  onVisibleSelectionsChange?: (selections: readonly string[]) => void;
}

/** Props shared by every Resistance inspector. */
export interface ResistanceInspectorProps {
  run: RunRecord;
  bundle: ResistanceBundle;
  calls: readonly ResistanceCall[];
  settings: ResistanceFilterSettings;
  cohort: ResistanceCohort;
  prevalence: readonly AllelePrevalence[];
  profilePrevalence: readonly ProfilePrevalence[];
  displayMap: SampleDisplayMap;
  /** QC rows under the active QC profile (control roles and strains). */
  qcSamples?: readonly SampleQcRow[];
  selection: ResSelection;
  /** `"3 / 41"` within the visible rows. */
  positionLabel?: string;
  onPrev?: () => void;
  onNext?: () => void;
  onClose: () => void;
  onSelect: (selection: string | null) => void;
  onBrushSamples: (samples: readonly string[], mode?: "push" | "none") => void;
  onInspectSample: (sample: string) => void;
  onJumpToLocus: (target: string) => void;
}

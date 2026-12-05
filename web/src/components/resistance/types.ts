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
  bundle: ResistanceBundle;
  /** `bundle.calls` restricted to the active marker categories (all samples, controls included). */
  calls: readonly ResistanceCall[];
  settings: ResistanceFilterSettings;
  cohort: ResistanceCohort;
  prevalence: readonly AllelePrevalence[];
  profilePrevalence: readonly ProfilePrevalence[];
  qcSamples: readonly SampleQcRow[];
  sampleMeta: Readonly<Record<string, SampleMeta | undefined>>;
  displayMap: SampleDisplayMap;
  gene: string;
  query: string;
  groupBy: string | null;
  expandWt: boolean;
  hapMode: ResistanceHapMode;
  novelMode: ResistanceNovelMode;
  discordantOnly: boolean;
  prefs: ResistanceViewPrefs;
  onChangePrefs?: (prefs: ResistanceViewPrefs) => void;
  /** Shared `brushedSamples` (unscoped; may include non-cohort samples). */
  brushedSamples?: readonly string[];
  selection: string | null;
  parsedSelection: ResSelection | null;
  onSelect: (selection: string | null) => void;
  onPatchView: (patch: Partial<RunViewState>, mode?: "push" | "replace" | "none") => void;
  onBrushSamples: (samples: readonly string[], mode?: "push" | "none") => void;
  onSwitchView: (view: ResistanceView) => void;
  /** Visible row selections in display order (for inspector prev/next). */
  onVisibleSelectionsChange?: (selections: readonly string[]) => void;
  /** Clears gene / search / discordant filters (empty-state and "no matches" actions). */
  onClearFilters?: () => void;
  /** Opens the control-assignment flow, preselecting `samples` (e.g. suspected lab controls). */
  onAssignControls?: (samples?: readonly string[]) => void;
  /** `true` when the run has any positive or negative control assigned. */
  hasControlsDefined?: boolean;
}

export interface ResistanceInspectorProps {
  run: RunRecord;
  bundle: ResistanceBundle;
  calls: readonly ResistanceCall[];
  settings: ResistanceFilterSettings;
  cohort: ResistanceCohort;
  prevalence: readonly AllelePrevalence[];
  profilePrevalence: readonly ProfilePrevalence[];
  displayMap: SampleDisplayMap;
  qcSamples?: readonly SampleQcRow[];
  selection: ResSelection;
  positionLabel?: string;
  onPrev?: () => void;
  onNext?: () => void;
  onClose: () => void;
  onSelect: (selection: string | null) => void;
  onBrushSamples: (samples: readonly string[], mode?: "push" | "none") => void;
  onInspectSample: (sample: string) => void;
  onJumpToLocus: (target: string) => void;
  /** Returns to the previous inspector selection (breadcrumb). */
  onBack?: () => void;
  /** Label for the back affordance, e.g. `crt CVIET`. */
  backLabel?: string;
  /** Switches to the Matrix view, optionally filtered to `gene`. */
  onViewInMatrix?: (gene?: string) => void;
  /** Opens the within-amplicon window inspector (`hap:<windowId>`). */
  onOpenWindow?: (windowId: string) => void;
}

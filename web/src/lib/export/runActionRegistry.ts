/**
 * Run actions: things a user can do with a finished run that aren't exports (no bundle, no
 * receipt), such as writing QC status back to a source sheet. Add a module to `./actions/`
 * whose default export implements `RunActionPlugin`, and the Run Detail Export menu lists it
 * and mounts its component as a modal; nothing else needs editing.
 */
import type { ComponentType } from "react";
import { discoverPlugins } from "../discoverPlugins";
import type { QcProfile } from "../qcThresholds";
import type { RunQcSummary, RunRecord } from "../../types";

export interface RunActionProps {
  run: RunRecord;
  /** The run's QC under the active profile (what Run Detail shows). */
  qc: RunQcSummary;
  profile: QcProfile;
  notify(msg: string): void;
  onClose(): void;
}

export interface RunActionPlugin {
  id: string;
  /** Menu label. */
  label: string;
  /** Sort key among run actions in the Export menu. */
  order: number;
  /** One-line description shown when the menu item is hovered. */
  description: string;
  available(run: RunRecord): boolean;
  /** Mounted as a modal while the action runs; calls `onClose` when done or cancelled. */
  component: ComponentType<RunActionProps>;
}

const modules = import.meta.glob<{ default?: RunActionPlugin }>("./actions/*.ts", { eager: true });

const ACTIONS: RunActionPlugin[] = discoverPlugins(modules, (a) => a.id, "run action").sort(
  (a, b) => a.order - b.order || a.label.localeCompare(b.label)
);

/** Every registered run action, in menu order. */
export function listRunActions(): RunActionPlugin[] {
  return ACTIONS;
}

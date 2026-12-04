/**
 * Run actions: modal operations on a finished run that aren't exports (no bundle, no receipt).
 * Add a module to `./actions/` whose default export implements `RunActionPlugin`.
 */
import type { ComponentType } from "react";
import { discoverPlugins } from "../discoverPlugins";
import type { QcProfile } from "../qcThresholds";
import type { RunQcSummary, RunRecord } from "../../types";

export interface RunActionProps {
  run: RunRecord;
  qc: RunQcSummary;
  profile: QcProfile;
  notify(msg: string): void;
  onClose(): void;
}

export interface RunActionPlugin {
  id: string;
  label: string;
  order: number;
  description: string;
  available(run: RunRecord): boolean;
  component: ComponentType<RunActionProps>;
}

const modules = import.meta.glob<{ default?: RunActionPlugin }>("./actions/*.ts", { eager: true });

const ACTIONS: RunActionPlugin[] = discoverPlugins(modules, (a) => a.id, "run action").sort(
  (a, b) => a.order - b.order || a.label.localeCompare(b.label)
);

export function listRunActions(): RunActionPlugin[] {
  return ACTIONS;
}

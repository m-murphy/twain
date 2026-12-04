/**
 * The resume card's state, without React. A run can need several things from the user at once
 * (local files and a BaseSpace reconnect, say). Each card action contributes what it got (live
 * inputs from allow-access, re-select or re-paste; reconnected providers; samples to resume
 * without) to one accumulated `ResumeCardState`. The action that meets the last requirement
 * resumes straight away with the combined `ResumeBindings`, so a single-requirement run stays one
 * click.
 */
import type { FastqInput } from "../types";
import { unmetRequirements, type ResumeBindings } from "./runController";
import {
  providerLabel,
  reconnectActionLabel,
  type LocalRebindResult,
  type PresignedRebindResult,
  type ReconnectRequirement,
  type ResumePlan,
  type ResumeRequirement,
} from "./runRecovery";

/** What the card's actions have supplied so far. */
export interface ResumeCardState {
  inputs: ReadonlyMap<string, { r1: FastqInput; r2: FastqInput }>;
  reconnected: ReadonlyArray<ReconnectRequirement["provider"]>;
  skip: readonly string[];
}

export const emptyResumeCard: ResumeCardState = { inputs: new Map(), reconnected: [], skip: [] };

/** Requirements whose samples are bound by giving files or links back (the ones a skip applies to). */
export type InputRequirementKind = Extract<
  ResumeRequirement["kind"],
  "local-permission" | "local-reselect" | "presigned-repaste"
>;

/** What still stops the run, network aside (the controller waits for that itself). Blocked stays. */
export function unmetSteps(plan: ResumePlan, state: ResumeCardState): ResumeRequirement[] {
  return unmetRequirements(plan.requirements, state).filter((r) => r.kind !== "online");
}

/**
 * Adds one action's result to the card. `resumeWith` is the combined bindings when nothing is left
 * to do (resume now), else `null` (keep the new state and show what's left).
 */
export function contribute(
  plan: ResumePlan,
  state: ResumeCardState,
  c: ResumeBindings
): { state: ResumeCardState; resumeWith: ResumeBindings | null } {
  const next: ResumeCardState = {
    inputs: c.inputs ? new Map([...state.inputs, ...c.inputs]) : state.inputs,
    reconnected: [...new Set([...state.reconnected, ...(c.reconnected ?? [])])],
    skip: [...new Set([...state.skip, ...(c.skip ?? [])])],
  };
  const ready = unmetSteps(plan, next).length === 0;
  return { state: next, resumeWith: ready ? { ...next } : null };
}

/** The contribution that resumes without the samples of `kind` nothing bound yet. */
export function skipUnbound(plan: ResumePlan, state: ResumeCardState, kind: InputRequirementKind): { skip: string[] } {
  const r = unmetSteps(plan, state).find((x) => x.kind === kind);
  return { skip: r && "samples" in r ? [...r.samples] : [] };
}

/** The button that resumes (or, with other steps left, continues) without `n` unfound samples. */
export function skipLabel(n: number, resumes: boolean): string {
  const count = `${n} sample${n === 1 ? "" : "s"}`;
  return `${resumes ? "Resume" : "Continue"} without ${n === 1 ? "it" : "them"} (${count})`;
}

/**
 * A rebind result (local or presigned) as the card shows it after earlier selections or pastes:
 * samples bound before count as found, and their files are no longer reported missing, the wrong
 * size or pasted twice.
 */
export function outstandingRebind(result: LocalRebindResult, state: ResumeCardState): LocalRebindResult;
export function outstandingRebind(result: PresignedRebindResult, state: ResumeCardState): PresignedRebindResult;
export function outstandingRebind(
  result: LocalRebindResult | PresignedRebindResult,
  state: ResumeCardState
): LocalRebindResult | PresignedRebindResult {
  const open = <T extends { sample: string }>(list: T[]) => list.filter((u) => !state.inputs.has(u.sample));
  const bound = new Map([...state.inputs, ...result.bound]);
  switch (result.kind) {
    case "local":
      return { ...result, bound, missing: open(result.missing), sizeMismatch: open(result.sizeMismatch) };
    case "presigned":
      return { ...result, bound, missing: open(result.missing), duplicates: open(result.duplicates) };
  }
}

/** The card's button for a requirement; it says "& Resume" only when it meets the last one. */
export function actionLabel(r: ResumeRequirement, plan: ResumePlan, state: ResumeCardState): string {
  const unmet = unmetSteps(plan, state);
  const current = unmet.find(
    (x) => x.kind === r.kind && (x.kind !== "reconnect" || (r.kind === "reconnect" && x.provider === r.provider))
  );
  const last = unmet.length === 1 && current !== undefined;
  const n = current && "samples" in current ? current.samples.length : "samples" in r ? r.samples.length : 0;
  const remaining = `the remaining ${n} sample${n === 1 ? "" : "s"}`;
  const done = `(${plan.completedCount}/${plan.totalCount} done)`;
  switch (r.kind) {
    case "reconnect":
      return last ? reconnectActionLabel(r, plan) : `Reconnect ${providerLabel(r.provider)}`;
    case "local-permission":
      return last ? `Allow access & Resume ${done}` : "Allow folder access";
    case "local-reselect":
      return `Re-select folder to resume ${remaining}`;
    case "presigned-repaste":
      return `Re-paste links to resume ${remaining}`;
    default:
      return "Resume";
  }
}

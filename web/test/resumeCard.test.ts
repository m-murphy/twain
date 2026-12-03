/**
 * The resume card's requirement accumulation: each action (allow access, re-select, reconnect,
 * resume without unfound samples) contributes to one set of bindings, and the action that meets
 * the last requirement resumes.
 */
import { describe, expect, it } from "vitest";
import {
  actionLabel,
  contribute,
  emptyResumeCard,
  outstandingRebind,
  skipLabel,
  skipUnbound,
  unmetSteps,
} from "../src/lib/resumeCard";
import type { LocalRebindResult, PresignedRebindResult, ResumePlan, ResumeRequirement } from "../src/lib/runRecovery";

const file = (name: string) => new File([new Uint8Array(1)], name);
const live = (s: string) => ({ r1: file(`${s}_R1.fastq.gz`), r2: file(`${s}_R2.fastq.gz`) });

const plan = (requirements: ResumeRequirement[], remaining = ["L1", "L2", "B1"]): ResumePlan => ({
  completedCount: 2,
  totalCount: 5,
  remaining,
  requirements,
  auto: false,
});

const localAndBaseSpace = plan([
  { kind: "local-reselect", samples: ["L1", "L2"] },
  { kind: "reconnect", provider: "basespace", samples: ["B1"] },
]);

describe("contribute", () => {
  it("a single requirement met by one action resumes at once with its bindings", () => {
    const p = plan([{ kind: "local-reselect", samples: ["L1", "L2"] }], ["L1", "L2"]);
    const inputs = new Map([["L1", live("L1")], ["L2", live("L2")]]);
    const { resumeWith } = contribute(p, emptyResumeCard, { inputs });
    expect(resumeWith).toEqual({ inputs, reconnected: [], skip: [] });
  });

  it("a run needing local files and BaseSpace resumes only after both, with one combined set of bindings", () => {
    const inputs = new Map([["L1", live("L1")], ["L2", live("L2")]]);
    const first = contribute(localAndBaseSpace, emptyResumeCard, { inputs });
    expect(first.resumeWith).toBeNull();
    expect(unmetSteps(localAndBaseSpace, first.state)).toEqual([{ kind: "reconnect", provider: "basespace", samples: ["B1"] }]);

    const second = contribute(localAndBaseSpace, first.state, { reconnected: ["basespace"] });
    expect(second.resumeWith).toEqual({ inputs, reconnected: ["basespace"], skip: [] });
  });

  it("the other order works too", () => {
    const first = contribute(localAndBaseSpace, emptyResumeCard, { reconnected: ["basespace"] });
    expect(first.resumeWith).toBeNull();
    const inputs = new Map([["L1", live("L1")], ["L2", live("L2")]]);
    expect(contribute(localAndBaseSpace, first.state, { inputs }).resumeWith).toMatchObject({ reconnected: ["basespace"] });
  });

  it("accumulates inputs across re-selections: a sample bound earlier stays bound", () => {
    const p = plan([{ kind: "local-reselect", samples: ["L1", "L2"] }], ["L1", "L2"]);
    const l1 = live("L1");
    const first = contribute(p, emptyResumeCard, { inputs: new Map([["L1", l1]]) });
    expect(first.resumeWith).toBeNull();
    expect(unmetSteps(p, first.state)).toEqual([{ kind: "local-reselect", samples: ["L2"] }]);
    const second = contribute(p, first.state, { inputs: new Map([["L2", live("L2")]]) });
    expect(second.resumeWith?.inputs?.get("L1")).toBe(l1);
    expect([...(second.resumeWith?.inputs?.keys() ?? [])]).toEqual(["L1", "L2"]);
  });

  it("never resumes a blocked run", () => {
    const p = plan([{ kind: "blocked", reason: "panel-missing" }], []);
    expect(contribute(p, emptyResumeCard, {}).resumeWith).toBeNull();
  });

  it("leaves waiting for the network to the controller", () => {
    const p = plan([{ kind: "online" }], ["E1"]);
    expect(unmetSteps(p, emptyResumeCard)).toEqual([]);
    expect(contribute(p, emptyResumeCard, {}).resumeWith).toEqual({ inputs: new Map(), reconnected: [], skip: [] });
  });
});

describe("resuming without unfound samples", () => {
  it("skips the unbound samples of that requirement and resumes when nothing else is left", () => {
    const p = plan([{ kind: "local-reselect", samples: ["L1", "L2"] }], ["L1", "L2"]);
    const first = contribute(p, emptyResumeCard, { inputs: new Map([["L1", live("L1")]]) });
    const skip = skipUnbound(p, first.state, "local-reselect");
    expect(skip).toEqual({ skip: ["L2"] });
    expect(contribute(p, first.state, skip).resumeWith).toMatchObject({ skip: ["L2"] });
  });

  it("keeps waiting for a reconnect after skipping", () => {
    const skip = skipUnbound(localAndBaseSpace, emptyResumeCard, "local-reselect");
    expect(skip).toEqual({ skip: ["L1", "L2"] });
    const { state, resumeWith } = contribute(localAndBaseSpace, emptyResumeCard, skip);
    expect(resumeWith).toBeNull();
    expect(unmetSteps(localAndBaseSpace, state).map((r) => r.kind)).toEqual(["reconnect"]);
  });

  it("names the count, and says whether it resumes", () => {
    expect(skipLabel(2, true)).toBe("Resume without them (2 samples)");
    expect(skipLabel(1, false)).toBe("Continue without it (1 sample)");
  });
});

describe("outstandingRebind", () => {
  it("drops missing and wrong-size files of samples already bound by an earlier selection", () => {
    const result: LocalRebindResult = {
      kind: "local",
      bound: new Map([["L2", live("L2")]]),
      missing: [{ sample: "L1", mate: "r1", name: "L1_R1.fastq.gz", size: 3 }],
      sizeMismatch: [{ sample: "L3", mate: "r2", name: "L3_R2.fastq.gz", size: 4, actualSize: 9 }],
    };
    const state = contribute(plan([]), emptyResumeCard, { inputs: new Map([["L1", live("L1")]]) }).state;
    const out = outstandingRebind(result, state);
    expect(out.missing).toEqual([]);
    expect(out.sizeMismatch).toEqual(result.sizeMismatch);
    expect([...out.bound.keys()]).toEqual(["L1", "L2"]);
  });

  it("does the same for a re-paste: earlier-bound samples are no longer missing or duplicated", () => {
    const result: PresignedRebindResult = {
      kind: "presigned",
      bound: new Map(),
      missing: [{ sample: "P1", mate: "r1", name: "P1_R1.fastq.gz" }],
      duplicates: [{ sample: "P1", mate: "r2", name: "P1_R2.fastq.gz", count: 2 }, { sample: "P2", mate: "r1", name: "P2_R1.fastq.gz", count: 2 }],
      extra: ["https://x/Z.fastq.gz"],
    };
    const state = contribute(plan([]), emptyResumeCard, { inputs: new Map([["P1", live("P1")]]) }).state;
    const out = outstandingRebind(result, state);
    expect(out.missing).toEqual([]);
    expect(out.duplicates.map((d) => d.sample)).toEqual(["P2"]);
    expect(out.extra).toEqual(result.extra);
    expect([...out.bound.keys()]).toEqual(["P1"]);
  });
});

describe("actionLabel", () => {
  it("says & Resume only on the action that meets the last requirement", () => {
    const reconnect = localAndBaseSpace.requirements[1]!;
    const reselect = localAndBaseSpace.requirements[0]!;
    expect(actionLabel(reselect, localAndBaseSpace, emptyResumeCard)).toBe("Re-select folder to resume the remaining 2 samples");
    expect(actionLabel(reconnect, localAndBaseSpace, emptyResumeCard)).toBe("Reconnect BaseSpace");
    const onlyReconnectLeft = contribute(localAndBaseSpace, emptyResumeCard, {
      inputs: new Map([["L1", live("L1")], ["L2", live("L2")]]),
    }).state;
    expect(actionLabel(reconnect, localAndBaseSpace, onlyReconnectLeft)).toBe("Reconnect BaseSpace & Resume (2/5 done)");
  });

  it("counts only the samples a re-selection still has to find", () => {
    const p = plan([{ kind: "local-reselect", samples: ["L1", "L2"] }], ["L1", "L2"]);
    const state = contribute(p, emptyResumeCard, { inputs: new Map([["L1", live("L1")]]) }).state;
    expect(actionLabel(p.requirements[0]!, p, state)).toBe("Re-select folder to resume the remaining 1 sample");
  });

  it("offers folder access with or without resuming", () => {
    const access: ResumeRequirement = { kind: "local-permission", samples: ["L1"] };
    expect(actionLabel(access, plan([access], ["L1"]), emptyResumeCard)).toBe("Allow access & Resume (2/5 done)");
    const both = plan([access, { kind: "reconnect", provider: "s3", samples: ["B1"] }], ["L1", "B1"]);
    expect(actionLabel(access, both, emptyResumeCard)).toBe("Allow folder access");
  });
});

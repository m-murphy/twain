import { describe, expect, it } from "vitest";
import {
  BUILTIN_RESISTANCE_PROFILES,
  DEFAULT_RESISTANCE_SETTINGS,
  RESISTANCE_PROFILES_STORAGE_KEY,
  clearRunOverride,
  deleteResistanceProfile,
  duplicateResistanceProfile,
  emptyResistanceProfileStore,
  getAllResistanceProfiles,
  loadResistanceProfileStore,
  pruneRunOverrides,
  pruneStoredRunOverrides,
  renameResistanceProfile,
  resetResistanceProfile,
  resolveRunResistance,
  runsPinnedToProfile,
  saveResistanceProfile,
  saveResistanceProfileAsNew,
  saveResistanceProfileStore,
  selectResistanceProfile,
  setDefaultResistanceProfile,
  updateResistanceSettings,
  type ResistanceProfileStore,
} from "../src/lib/resistanceProfiles";

const STRICT = BUILTIN_RESISTANCE_PROFILES[1]!;
const DEFAULT = { scope: "default" } as const;
const run = (runId: string) => ({ scope: "run", runId }) as const;

function memoryStorage(init: Record<string, string> = {}) {
  const data = new Map(Object.entries(init));
  return {
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => void data.set(k, v),
    data,
  };
}

/** A store with one custom profile "Lab" (minReads 8) set as default. */
function withLab(): ResistanceProfileStore {
  return saveResistanceProfileAsNew(
    updateResistanceSettings(emptyResistanceProfileStore(), DEFAULT, { minReads: 8 }),
    DEFAULT,
    "Lab",
    { id: "res_lab", now: 1000 }
  );
}

describe("resistance profile store persistence", () => {
  it("starts on Standard with no custom profiles, working copy or overrides", () => {
    const store = loadResistanceProfileStore(memoryStorage());
    expect(store).toEqual(emptyResistanceProfileStore());
    expect(store.version).toBe(1);
    const r = resolveRunResistance(store, "run1");
    expect(r).toMatchObject({ scope: "default", modified: false, orphaned: false });
    expect(r.profile.id).toBe("builtin:res-standard");
    expect(r.settings).toEqual(DEFAULT_RESISTANCE_SETTINGS);
  });

  it("round-trips through storage under twain-resistance-profiles-v1", () => {
    const storage = memoryStorage();
    const store = selectResistanceProfile(withLab(), run("r1"), STRICT.id);
    saveResistanceProfileStore(store, storage);
    expect([...storage.data.keys()]).toEqual([RESISTANCE_PROFILES_STORAGE_KEY]);
    expect(RESISTANCE_PROFILES_STORAGE_KEY).toBe("twain-resistance-profiles-v1");
    expect(loadResistanceProfileStore(storage)).toEqual(store);
  });

  it("recovers from corrupt storage", () => {
    expect(loadResistanceProfileStore(memoryStorage({ [RESISTANCE_PROFILES_STORAGE_KEY]: "{not json" }))).toEqual(
      emptyResistanceProfileStore()
    );
    const messy = {
      version: 1,
      defaultProfileId: "res_gone",
      customProfiles: [
        { id: "res_a", name: "  A  ", settings: { minSharePct: 99, dropFlags: ["bogus"] } },
        { id: "builtin:res-strict", name: "spoof", settings: {} },
        { id: "res_b", name: "   ", settings: {} },
        null,
        { id: "res_a", name: "dup", settings: {} },
      ],
      workingSettings: { minReads: -5 },
      runOverrides: {
        good: { profileId: "res_a", profileName: "A", settings: { minReads: 2 } },
        bad1: { profileId: 4 },
        bad2: "x",
      },
    };
    const store = loadResistanceProfileStore(
      memoryStorage({ [RESISTANCE_PROFILES_STORAGE_KEY]: JSON.stringify(messy) })
    );
    expect(store.defaultProfileId).toBe("builtin:res-standard");
    expect(store.customProfiles.map((p) => [p.id, p.name])).toEqual([["res_a", "A"]]);
    expect(store.customProfiles[0]!.settings).toMatchObject({ minSharePct: 50, dropFlags: [] });
    expect(store.workingSettings).toMatchObject({ minReads: 0 });
    expect(Object.keys(store.runOverrides)).toEqual(["good"]);
    expect(store.runOverrides.good!.settings.minReads).toBe(2);
  });
});

describe("explicit working copy", () => {
  it("edits to a built-in land in the working copy and Reset drops them", () => {
    const edited = updateResistanceSettings(emptyResistanceProfileStore(), DEFAULT, { minReads: 9 });
    const r = resolveRunResistance(edited, null);
    expect(r).toMatchObject({ modified: true, scope: "default" });
    expect(r.settings.minReads).toBe(9);
    expect(BUILTIN_RESISTANCE_PROFILES[0]!.settings.minReads).toBe(5);
    expect(saveResistanceProfile(edited, DEFAULT)).toBe(edited); // built-ins can't be saved over
    const reset = resetResistanceProfile(edited, DEFAULT);
    expect(reset.workingSettings).toBeNull();
    expect(resolveRunResistance(reset, null).modified).toBe(false);
  });

  it("editing back to the saved values clears the modified state", () => {
    const edited = updateResistanceSettings(emptyResistanceProfileStore(), DEFAULT, { minReads: 9 });
    const back = updateResistanceSettings(edited, DEFAULT, { minReads: 5 });
    expect(back.workingSettings).toBeNull();
  });

  it("edits never mutate a saved custom profile until Save", () => {
    const lab = withLab();
    expect(lab.defaultProfileId).toBe("res_lab");
    expect(lab.workingSettings).toBeNull();
    const edited = updateResistanceSettings(lab, DEFAULT, { minSharePct: 3 });
    expect(edited.customProfiles[0]!.settings.minSharePct).toBe(1);
    expect(lab.customProfiles[0]!.settings.minSharePct).toBe(1);
    expect(resolveRunResistance(edited, "r").modified).toBe(true);

    const saved = saveResistanceProfile(edited, DEFAULT, { now: 2000 });
    expect(saved.customProfiles[0]).toMatchObject({ updatedAt: 2000, settings: { minReads: 8, minSharePct: 3 } });
    expect(saved.workingSettings).toBeNull();
    expect(resolveRunResistance(saved, "r").modified).toBe(false);
  });

  it("switching profiles discards the working copy", () => {
    const edited = updateResistanceSettings(emptyResistanceProfileStore(), DEFAULT, { minReads: 9 });
    const switched = selectResistanceProfile(edited, DEFAULT, STRICT.id);
    expect(switched.workingSettings).toBeNull();
    expect(resolveRunResistance(switched, null).settings).toEqual(STRICT.settings);
  });
});

describe("custom profile CRUD", () => {
  it("rename, duplicate, set default and delete", () => {
    let s = withLab();
    s = renameResistanceProfile(s, "res_lab", "  Lab v2 ");
    expect(s.customProfiles[0]!.name).toBe("Lab v2");
    expect(renameResistanceProfile(s, STRICT.id, "nope")).toBe(s);
    expect(renameResistanceProfile(s, "res_lab", "   ")).toBe(s);

    s = duplicateResistanceProfile(s, DEFAULT, STRICT.id, { id: "res_copy", now: 5 });
    expect(s.customProfiles.map((p) => p.name)).toEqual(["Lab v2", "Strict (Clinical) copy"]);
    expect(s.defaultProfileId).toBe("res_copy");
    expect(s.customProfiles[1]!.settings).toEqual(STRICT.settings);
    expect(getAllResistanceProfiles(s).map((p) => p.id)).toEqual([
      ...BUILTIN_RESISTANCE_PROFILES.map((p) => p.id),
      "res_lab",
      "res_copy",
    ]);

    s = setDefaultResistanceProfile(s, "res_lab");
    expect(s.defaultProfileId).toBe("res_lab");
    expect(deleteResistanceProfile(s, STRICT.id)).toBe(s);
    s = deleteResistanceProfile(s, "res_lab");
    expect(s.defaultProfileId).toBe("builtin:res-standard");
    expect(s.customProfiles.map((p) => p.id)).toEqual(["res_copy"]);
  });

  it("generates res_* ids for new profiles", () => {
    const s = saveResistanceProfileAsNew(emptyResistanceProfileStore(), DEFAULT, "X");
    expect(s.customProfiles[0]!.id).toMatch(/^res_[0-9a-z]+_[0-9a-z]{4}$/);
  });
});

describe("per-run pinned overrides", () => {
  it("pins a run to a profile without changing the default", () => {
    const s = selectResistanceProfile(emptyResistanceProfileStore(), run("trial"), STRICT.id);
    expect(s.defaultProfileId).toBe("builtin:res-standard");
    expect(resolveRunResistance(s, "trial")).toMatchObject({ scope: "run", modified: false, profile: { id: STRICT.id } });
    expect(resolveRunResistance(s, "other").scope).toBe("default");
  });

  it("run-scope edits go into the run's snapshot; Reset re-snapshots the live profile", () => {
    let s = updateResistanceSettings(withLab(), run("r1"), { minLocusReads: 99 });
    expect(s.workingSettings).toBeNull();
    expect(s.runOverrides.r1).toMatchObject({ profileId: "res_lab", profileName: "Lab" });
    const r = resolveRunResistance(s, "r1");
    expect(r).toMatchObject({ scope: "run", modified: true, settings: { minReads: 8, minLocusReads: 99 } });
    expect(resolveRunResistance(s, "r2").settings.minLocusReads).toBe(20);

    s = resetResistanceProfile(s, run("r1"));
    expect(resolveRunResistance(s, "r1")).toMatchObject({ scope: "run", modified: false, settings: { minLocusReads: 20 } });
  });

  it("keeps the snapshot when the pinned profile changes or is deleted", () => {
    let s = selectResistanceProfile(withLab(), run("r1"), "res_lab");
    s = saveResistanceProfile(updateResistanceSettings(s, DEFAULT, { minReads: 30 }), DEFAULT);
    expect(resolveRunResistance(s, "r1")).toMatchObject({ settings: { minReads: 8 }, modified: true });

    expect(runsPinnedToProfile(s, "res_lab")).toEqual(["r1"]);
    s = deleteResistanceProfile(s, "res_lab");
    const r = resolveRunResistance(s, "r1");
    expect(r).toMatchObject({ scope: "run", orphaned: true, settings: { minReads: 8 } });
    expect(r.profile).toMatchObject({ id: "res_lab", name: "Lab" });
  });

  it("Save as new in run scope pins the run to the new profile; set default promotes and clears the pin", () => {
    let s = updateResistanceSettings(emptyResistanceProfileStore(), run("r1"), { minReads: 12 });
    s = saveResistanceProfileAsNew(s, run("r1"), "Trial", { id: "res_trial" });
    expect(s.defaultProfileId).toBe("builtin:res-standard");
    expect(resolveRunResistance(s, "r1")).toMatchObject({ modified: false, profile: { id: "res_trial" } });
    s = setDefaultResistanceProfile(s, "res_trial", "r1");
    expect(s.defaultProfileId).toBe("res_trial");
    expect(s.runOverrides.r1).toBeUndefined();
  });

  it("clears and prunes overrides for deleted runs", () => {
    let s = selectResistanceProfile(emptyResistanceProfileStore(), run("a"), STRICT.id);
    s = selectResistanceProfile(s, run("b"), STRICT.id);
    s = selectResistanceProfile(s, run("c"), STRICT.id);
    s = clearRunOverride(s, "a");
    expect(Object.keys(s.runOverrides)).toEqual(["b", "c"]);
    const pruned = pruneRunOverrides(s, ["c", "z"]);
    expect(Object.keys(pruned.runOverrides)).toEqual(["c"]);
    expect(pruneRunOverrides(pruned, ["c"])).toBe(pruned);
  });
});

describe("pruneStoredRunOverrides", () => {
  it("drops overrides for deleted runs in storage and leaves storage untouched when nothing changes", () => {
    const storage = memoryStorage();
    let s = selectResistanceProfile(emptyResistanceProfileStore(), run("keep"), STRICT.id);
    s = selectResistanceProfile(s, run("gone"), STRICT.id);
    saveResistanceProfileStore(s, storage);
    expect(Object.keys(pruneStoredRunOverrides(["keep"], storage).runOverrides)).toEqual(["keep"]);
    expect(Object.keys(loadResistanceProfileStore(storage).runOverrides)).toEqual(["keep"]);
    let writes = 0;
    const setItem = storage.setItem;
    storage.setItem = (k, v) => {
      writes++;
      setItem(k, v);
    };
    pruneStoredRunOverrides(["keep"], storage);
    expect(writes).toBe(0);
    pruneStoredRunOverrides([], storage);
    expect(writes).toBe(1);
  });
});

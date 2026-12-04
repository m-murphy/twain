import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { commitNumericDraft, parseLiveNumericDraft } from "../src/components/NumericInput";
import { pinnedProfileDeleteNote } from "../src/components/ResistanceProfilePopover";
import { selectVisibleWorkerLanes } from "../src/components/RunProgressView";
import { Sidebar } from "../src/components/Sidebar";

describe("component input, copy, and layout edge cases", () => {
  it("NumericInput helpers allow clearing and entering 0 without snapping to defaults", () => {
    // Clearing to empty or partial signs/decimals must not commit 0/default mid-edit.
    expect(parseLiveNumericDraft("", { min: 0 })).toBeNull();
    expect(parseLiveNumericDraft("-", { min: 0 })).toBeNull();
    expect(parseLiveNumericDraft(".", { min: 0 })).toBeNull();

    // Explicit 0 and decimal prefixes are handled cleanly.
    expect(parseLiveNumericDraft("0", { min: 0 })).toBe(0);
    expect(parseLiveNumericDraft("0.", { min: 0 })).toBe(0);
    expect(parseLiveNumericDraft("0.5", { min: 0 })).toBe(0.5);
    expect(commitNumericDraft("0", 1.0, { min: 0 })).toBe(0);
    expect(commitNumericDraft("0", 0.03, { min: 0 })).toBe(0);

    // Negative values clamp to min on commit instead of concatenating onto defaults.
    expect(commitNumericDraft("-5", 5.0, { min: 0 })).toBe(0);
    // Leaving empty on blur restores fallback cleanly.
    expect(commitNumericDraft("", 5.0, { min: 0 })).toBe(5);
    expect(commitNumericDraft("", 20, { min: 0 })).toBe(20);
    // Integer + max clamping for worker counts.
    expect(commitNumericDraft("12", 4, { min: 1, max: 8, integer: true })).toBe(8);
  });

  it("pinnedProfileDeleteNote uses singular/plural grammar correctly", () => {
    expect(pinnedProfileDeleteNote(0)).toBe("");
    expect(pinnedProfileDeleteNote(1)).toBe(" 1 pinned run keeps a snapshot.");
    expect(pinnedProfileDeleteNote(2)).toBe(" 2 pinned runs keep a snapshot.");
  });

  it("selectVisibleWorkerLanes trims idle lanes to activeWorkers while preserving original lane order", () => {
    const lanes = [
      { workerIdx: 0, phase: "idle" },
      { workerIdx: 1, phase: "idle" },
      { workerIdx: 2, phase: "demux" },
      { workerIdx: 3, phase: "idle" },
      { workerIdx: 4, phase: "idle" },
      { workerIdx: 5, phase: "idle" },
    ];
    expect(selectVisibleWorkerLanes(lanes, 1).map((w) => w.workerIdx)).toEqual([2]);
    // Keeps original worker order (W1 before W3) so lanes don't jump as workers transition.
    expect(selectVisibleWorkerLanes(lanes, 2).map((w) => w.workerIdx)).toEqual([0, 2]);
    expect(selectVisibleWorkerLanes(lanes, 6).map((w) => w.workerIdx)).toEqual([0, 1, 2, 3, 4, 5]);
  });

  it("Sidebar never renders collapsed icon-only rail when mobile drawer is open", () => {
    const html = renderToStaticMarkup(
      createElement(Sidebar, {
        open: true,
        collapsed: true,
        route: { kind: "new-run" },
        runs: [],
        activeRun: null,
        queuedRuns: [],
        checkpoints: [],
        storageUsageBytes: 0,
        theme: "dark",
        updateAvailable: false,
        onNavigate: () => {},
        onRemoveQueued: () => {},
        onToggleTheme: () => {},
        onToggleCollapse: () => {},
        onOpenPrivacy: () => {},
      })
    );
    const classes = html.match(/<aside class="([^"]*)"/)?.[1]?.split(/\s+/);
    expect(classes).toContain("open");
    expect(classes).not.toContain("collapsed");
    expect(html).toContain("New Run");
    expect(html).toContain("Panels &amp; Priors");
  });
});

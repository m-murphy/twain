import { describe, expect, it } from "vitest";
import {
  cancelledWhilePausedMessage,
  pauseBanner,
  reconnectAndResume,
  reconnectForResume,
  type ReconnectProvider,
} from "../src/lib/remote/reconnect";

function pausedFor(providerKind: "gdrive" | "s3") {
  const events: string[] = [];
  return { events, paused: { providerKind, message: "Token expired.", resume: () => events.push("resume") } };
}

describe("pause banner", () => {
  it("offers 'Reconnect <label> to continue' when the paused provider can reconnect", () => {
    const { paused } = pausedFor("gdrive");
    const lookup = () => ({ label: "Google", reconnect: async () => {} });
    expect(pauseBanner(paused, lookup)).toEqual({ title: "Reconnect Google to continue", action: "Reconnect Google" });
  });

  it("falls back to a generic Resume when no reconnect is registered", () => {
    const { paused } = pausedFor("s3");
    expect(pauseBanner(paused, () => undefined)).toEqual({ title: "Paused — s3 needs you to re-authorise.", action: "Resume" });
    expect(pauseBanner({ providerKind: "presigned" }, () => undefined)).toEqual({ title: "Presigned links expired.", action: "Try again" });
  });
});

describe("reconnectAndResume", () => {
  it("reconnects first, then resumes", async () => {
    const { paused, events } = pausedFor("gdrive");
    const lookup = () => ({
      label: "Google",
      reconnect: async () => {
        events.push("reconnect");
      },
    });
    await reconnectAndResume(paused, lookup);
    expect(events).toEqual(["reconnect", "resume"]);
  });

  it("stays paused and rethrows when reconnecting fails", async () => {
    const { paused, events } = pausedFor("gdrive");
    const lookup = () => ({
      label: "Google",
      reconnect: async () => {
        throw new Error("Popup closed");
      },
    });
    await expect(reconnectAndResume(paused, lookup)).rejects.toThrow("Popup closed");
    expect(events).toEqual([]);
  });

  it("just resumes when no reconnect is registered", async () => {
    const { paused, events } = pausedFor("s3");
    await reconnectAndResume(paused, () => undefined);
    expect(events).toEqual(["resume"]);
  });
});

describe("cancelledWhilePausedMessage", () => {
  const lookup = () => ({ label: "Google", reconnect: async () => {} });
  it("with no finished samples, names the provider the run was waiting on and says nothing was saved", () => {
    expect(
      cancelledWhilePausedMessage({ runName: "Plate 7", paused: { providerKind: "gdrive" }, choice: "discard", completed: 0, lookup })
    ).toBe(
      "Cancelled Plate 7 while it was waiting for you to reconnect Google. The run wasn't saved, and its temporary downloads were removed."
    );
  });

  it("reports Call completed samples now instead of saying the run wasn't saved", () => {
    expect(
      cancelledWhilePausedMessage({ runName: "Plate 7", paused: { providerKind: "gdrive" }, choice: "call-completed", completed: 4, lookup })
    ).toBe("Cancelled Plate 7 while it was waiting for you to reconnect Google. Calling its 4 finished samples now.");
  });

  it("reports a discard of the finished samples", () => {
    expect(
      cancelledWhilePausedMessage({ runName: "Plate 7", paused: { providerKind: "gdrive" }, choice: "discard", completed: 1, lookup })
    ).toBe(
      "Cancelled Plate 7 while it was waiting for you to reconnect Google. Its 1 finished sample was discarded, and its temporary downloads were removed."
    );
  });

  it("falls back to the provider kind when no reconnect is registered", () => {
    expect(
      cancelledWhilePausedMessage({
        runName: "Plate 7",
        paused: { providerKind: "s3" },
        choice: "discard",
        completed: 0,
        lookup: () => undefined,
      })
    ).toMatch(/^Cancelled Plate 7 while it was waiting for you to reconnect s3\./);
  });
});

describe("reconnectForResume", () => {
  function recording(events: string[], fail = false): ReconnectProvider {
    return {
      label: "X",
      reconnect: async (target) => {
        events.push(`reconnect:${target?.descriptors.length ?? 0}`);
        if (fail) throw new Error("Popup closed");
      },
    };
  }

  it("resumes only after reconnect() resolves, passing the providers it reconnected", async () => {
    const events: string[] = [];
    const reconnected = await reconnectForResume(
      {
        provider: "basespace",
        descriptors: [{ kind: "basespace", name: "f1.fastq.gz", size: 10, fileId: "f1", apiBase: "https://api.basespace.illumina.com" }],
        reconnected: [],
        required: ["basespace"],
        resume: async (providers) => {
          events.push(`resume:${providers.join(",")}`);
        },
      },
      () => recording(events)
    );
    expect(events).toEqual(["reconnect:1", "resume:basespace"]);
    expect(reconnected).toEqual(["basespace"]);
  });

  it("waits for every provider of a mixed run before resuming", async () => {
    const events: string[] = [];
    const resume = async (providers: string[]) => {
      events.push(`resume:${providers.join(",")}`);
    };
    const lookup = () => recording(events);
    const first = await reconnectForResume({ provider: "s3", descriptors: [], reconnected: [], required: ["basespace", "s3"], resume }, lookup);
    expect(events).toEqual(["reconnect:0"]);
    await reconnectForResume({ provider: "basespace", descriptors: [], reconnected: first, required: ["basespace", "s3"], resume }, lookup);
    expect(events).toEqual(["reconnect:0", "reconnect:0", "resume:s3,basespace"]);
  });

  it("doesn't resume when reconnecting fails or no reconnect is registered", async () => {
    const events: string[] = [];
    const resume = async () => {
      events.push("resume");
    };
    await expect(
      reconnectForResume({ provider: "gdrive", descriptors: [], reconnected: [], required: ["gdrive"], resume }, () => recording(events, true))
    ).rejects.toThrow("Popup closed");
    await expect(
      reconnectForResume({ provider: "gdrive", descriptors: [], reconnected: [], required: ["gdrive"], resume }, () => undefined)
    ).rejects.toThrow(/isn't available/);
    expect(events).toEqual(["reconnect:0"]);
  });
});

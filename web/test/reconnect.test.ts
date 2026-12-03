import { describe, expect, it } from "vitest";
import { cancelledWhilePausedMessage, pauseBanner, reconnectAndResume, registerReconnect, getReconnect } from "../src/lib/remote/reconnect";

function pausedFor(providerKind: "gdrive" | "s3") {
  const events: string[] = [];
  return { events, paused: { providerKind, message: "Token expired.", resume: () => events.push("resume") } };
}

describe("reconnect registry", () => {
  it("returns the provider registered for a kind, and nothing for others", () => {
    const provider = { label: "Test", reconnect: async () => {} };
    registerReconnect("presigned", provider);
    expect(getReconnect("presigned")).toBe(provider);
    expect(getReconnect("ena")).toBeUndefined();
  });
});

describe("pause banner", () => {
  it("offers 'Reconnect <label> to continue' when the paused provider can reconnect", () => {
    const { paused } = pausedFor("gdrive");
    const lookup = () => ({ label: "Google", reconnect: async () => {} });
    expect(pauseBanner(paused, lookup)).toEqual({ title: "Reconnect Google to continue", action: "Reconnect Google" });
  });

  it("falls back to a generic Resume when no reconnect is registered", () => {
    const { paused } = pausedFor("s3");
    expect(pauseBanner(paused, () => undefined)).toEqual({ title: "Paused — s3 needs you to re-authorise.", action: "Resume" });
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
  it("names the provider the run was waiting on and says nothing was saved", () => {
    const lookup = () => ({ label: "Google", reconnect: async () => {} });
    expect(cancelledWhilePausedMessage({ runName: "Plate 7", paused: { providerKind: "gdrive" }, lookup })).toBe(
      "Cancelled Plate 7 while it was waiting for you to reconnect Google. The run wasn't saved, and its temporary downloads were removed."
    );
  });

  it("falls back to the provider kind when no reconnect is registered", () => {
    expect(cancelledWhilePausedMessage({ runName: "Plate 7", paused: { providerKind: "s3" }, lookup: () => undefined })).toMatch(
      /^Cancelled Plate 7 while it was waiting for you to reconnect s3\./
    );
  });
});

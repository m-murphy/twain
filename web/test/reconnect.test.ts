import { describe, expect, it } from "vitest";
import {
  cancelledWhilePausedMessage,
  getReconnect,
  pauseBanner,
  reconnectAndResume,
  reconnectForResume,
  registerReconnect,
  type ReconnectProvider,
} from "../src/lib/remote/reconnect";
import { createBaseSpaceReconnect } from "../src/lib/remote/resolvers/basespace";
import { createS3Reconnect } from "../src/lib/remote/resolvers/s3";
import type { BaseSpaceSession } from "../src/lib/basespace";
import type { S3ConnectionProfile } from "../src/lib/s3/connectionProfiles";
import type { BaseSpaceRemoteFastq, S3RemoteFastq } from "../src/types";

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

// ---------------------------------------------------------------------------------------------
// BaseSpace and S3 reconnect providers (resuming a checkpoint after the tab died)
// ---------------------------------------------------------------------------------------------

const US_API = "https://api.basespace.illumina.com";
const bsFile = (fileId: string, projectId?: string): BaseSpaceRemoteFastq => ({
  kind: "basespace",
  name: `${fileId}.fastq.gz`,
  size: 10,
  fileId,
  apiBase: US_API,
  ...(projectId ? { projectId } : {}),
});

function bsSession(projectTokens: Record<string, string> = {}): BaseSpaceSession {
  return {
    regionId: "us",
    webBase: "https://basespace.illumina.com",
    apiBase: US_API,
    browseToken: "browse-tok",
    user: { id: "u1", name: "U", email: "u@example.org", isWorkgroup: false },
    projectTokens,
    runTokens: {},
  };
}

function fakeBaseSpace(initial: BaseSpaceSession | null) {
  let session = initial;
  const popups: Array<{ scope: string; webBase: string; apiBase: string }> = [];
  let decline = false;
  const provider = createBaseSpaceReconnect({
    loadSession: () => session,
    saveSession: (s) => (session = s),
    authorize: async (p) => {
      popups.push(p);
      if (decline) throw new Error("BaseSpace sign-in window was closed before authorization completed.");
      return { accessToken: `tok:${p.scope}`, expiresIn: null, scope: p.scope, apiBase: p.apiBase };
    },
    fetchUser: async () => ({ id: "u1", name: "U", email: "u@example.org", isWorkgroup: false }),
  });
  return {
    provider,
    popups,
    session: () => session,
    declineNext: () => (decline = true),
  };
}

describe("BaseSpace reconnect", () => {
  it("is offered on the pause banner as 'Reconnect BaseSpace'", () => {
    const { provider } = fakeBaseSpace(null);
    expect(pauseBanner({ providerKind: "basespace" }, () => provider)).toEqual({
      title: "Reconnect BaseSpace to continue",
      action: "Reconnect BaseSpace",
    });
  });

  it("re-authorises the project the descriptors need and stores its token", async () => {
    const bs = fakeBaseSpace(bsSession());
    await bs.provider.reconnect({ descriptors: [bsFile("f1", "7"), bsFile("f2", "7")] });
    expect(bs.popups.map((p) => p.scope)).toEqual(["read project 7"]);
    expect(bs.session()!.projectTokens["7"]).toBe("tok:read project 7");
  });

  it("does nothing when the session still holds every project token", async () => {
    const bs = fakeBaseSpace(bsSession({ "7": "t7" }));
    await bs.provider.reconnect({ descriptors: [bsFile("f1", "7")] });
    expect(bs.popups).toEqual([]);
  });

  it("signs in to the descriptors' region and approves their projects in one popup when the tab has no session", async () => {
    const bs = fakeBaseSpace(null);
    await bs.provider.reconnect({ descriptors: [bsFile("f1", "7"), bsFile("f2", "8"), bsFile("f3", "7")] });
    const scope = "browse global,read project 7,read project 8";
    expect(bs.popups).toEqual([{ scope, webBase: "https://basespace.illumina.com", apiBase: US_API }]);
    expect(bs.session()).toMatchObject({ browseToken: `tok:${scope}`, projectTokens: { "7": `tok:${scope}`, "8": `tok:${scope}` } });
    // Nothing left to approve: the next click opens no popup.
    await bs.provider.reconnect({ descriptors: [bsFile("f1", "7"), bsFile("f2", "8")] });
    expect(bs.popups).toHaveLength(1);
  });

  it("approves every project still missing a token in one popup", async () => {
    const bs = fakeBaseSpace(bsSession({ "7": "t7" }));
    await bs.provider.reconnect({ descriptors: [bsFile("f1", "7"), bsFile("f2", "8"), bsFile("f3", "9")] });
    expect(bs.popups.map((p) => p.scope)).toEqual(["read project 8,read project 9"]);
    expect(bs.session()!.projectTokens).toEqual({ "7": "t7", "8": "tok:read project 8,read project 9", "9": "tok:read project 8,read project 9" });
  });

  it("splits 30 projects into consents of at most 25 scopes: each click approves the next batch", async () => {
    const ids = Array.from({ length: 30 }, (_, i) => String(100 + i));
    const descriptors = ids.map((id) => bsFile(`f${id}`, id));
    const bs = fakeBaseSpace(null);
    // Not signed in: browse global + 24 projects, then a clear "click again" error.
    await expect(bs.provider.reconnect({ descriptors })).rejects.toMatchObject({
      name: "BaseSpaceMoreProjectsError",
      remaining: 6,
      message: expect.stringMatching(/approved 24 projects; 6 more need approval.*again/),
    });
    expect(bs.popups).toHaveLength(1);
    expect(bs.popups[0]!.scope.split(",")).toHaveLength(25);
    expect(bs.popups[0]!.scope.startsWith("browse global,")).toBe(true);
    expect(Object.keys(bs.session()!.projectTokens)).toHaveLength(24);

    // The next click (now signed in) asks only for the 6 left, and finishes.
    await bs.provider.reconnect({ descriptors });
    expect(bs.popups).toHaveLength(2);
    expect(bs.popups[1]!.scope.split(",")).toEqual(ids.slice(24).map((id) => `read project ${id}`));
    expect(Object.keys(bs.session()!.projectTokens).sort()).toEqual(ids);
    for (const p of bs.popups) expect(p.scope.split(",").length).toBeLessThanOrEqual(25);
  });

  it("when signed in, asks for at most 25 projects per popup", async () => {
    const ids = Array.from({ length: 30 }, (_, i) => String(200 + i));
    const bs = fakeBaseSpace(bsSession());
    await expect(bs.provider.reconnect({ descriptors: ids.map((id) => bsFile(`f${id}`, id)) })).rejects.toMatchObject({ remaining: 5 });
    expect(bs.popups[0]!.scope.split(",")).toHaveLength(25);
    await bs.provider.reconnect({ descriptors: ids.map((id) => bsFile(`f${id}`, id)) });
    expect(bs.popups[1]!.scope.split(",")).toHaveLength(5);
  });

  it("leaves the session alone when the user closes the consent popup", async () => {
    const bs = fakeBaseSpace(bsSession());
    bs.declineNext();
    await expect(bs.provider.reconnect({ descriptors: [bsFile("f1", "7")] })).rejects.toThrow(/closed/);
    expect(bs.session()!.projectTokens).toEqual({});
  });
});

const s3File = (connectionId: string, key: string): S3RemoteFastq => ({
  kind: "s3",
  name: key,
  size: 10,
  connectionId,
  endpointHost: "s3.us-west-2.amazonaws.com",
  bucket: "lab-bucket",
  key,
  region: "us-west-2",
  addressing: "virtual",
});

const profileFor = (id: string): S3ConnectionProfile => ({
  id,
  connection: { provider: "aws", bucket: "lab-bucket", region: "us-west-2" },
  addressing: "virtual",
  lastPrefix: "runs/",
  updatedAt: 1,
});

function fakeS3(connected: Set<string>, answer: (opened: { profile?: S3ConnectionProfile; notice: string }) => string | null) {
  const opened: Array<{ profile?: S3ConnectionProfile; notice: string }> = [];
  const provider = createS3Reconnect({
    session: { status: (id) => (connected.has(id) ? { state: "connected" } : { state: "disconnected" }) },
    profiles: { get: (id) => (id === "s3c_lab" ? profileFor(id) : undefined), lastUsed: () => profileFor("s3c_lab") },
    openConnectDialog: async (o) => {
      opened.push(o);
      const id = answer(o);
      if (id) connected.add(id);
      return id;
    },
  });
  return { provider, opened };
}

describe("S3 reconnect", () => {
  it("is offered on the pause banner as 'Reconnect S3'", () => {
    const { provider } = fakeS3(new Set(), () => null);
    expect(pauseBanner({ providerKind: "s3" }, () => provider)).toEqual({ title: "Reconnect S3 to continue", action: "Reconnect S3" });
  });

  it("opens the credentials dialog on the descriptors' saved connection profile", async () => {
    const s3 = fakeS3(new Set(), () => "s3c_lab");
    await s3.provider.reconnect({ descriptors: [s3File("s3c_lab", "a.fq.gz"), s3File("s3c_lab", "b.fq.gz")] });
    expect(s3.opened).toHaveLength(1);
    expect(s3.opened[0]!.profile?.id).toBe("s3c_lab");
    expect(s3.opened[0]!.notice).toMatch(/lab-bucket/);
  });

  it("skips the dialog when this tab still holds keys for that connection", async () => {
    const s3 = fakeS3(new Set(["s3c_lab"]), () => null);
    await s3.provider.reconnect({ descriptors: [s3File("s3c_lab", "a.fq.gz")] });
    expect(s3.opened).toEqual([]);
  });

  it("rejects when the dialog is dismissed", async () => {
    const s3 = fakeS3(new Set(), () => null);
    await expect(s3.provider.reconnect({ descriptors: [s3File("s3c_lab", "a.fq.gz")] })).rejects.toThrow(/cancelled/i);
  });

  it("rejects when the user connects a different bucket", async () => {
    const s3 = fakeS3(new Set(), () => "s3c_other");
    await expect(s3.provider.reconnect({ descriptors: [s3File("s3c_lab", "a.fq.gz")] })).rejects.toThrow(/lab-bucket/);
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
        descriptors: [bsFile("f1", "7")],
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

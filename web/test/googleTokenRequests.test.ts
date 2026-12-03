import { describe, expect, it } from "vitest";
import { IdentityGatewayError } from "../src/lib/google/errors";
import type { GoogleTokenResponse } from "../src/lib/google/session";
import { createTokenRequestCoordinator, type TokenAttempt } from "../src/lib/google/tokenRequests";

const token = (access_token: string): GoogleTokenResponse => ({ access_token, expires_in: 3599, scope: "drive.file" });

/** A coordinator whose issued GIS requests are recorded, so tests answer them by hand. */
function harness() {
  const coordinator = createTokenRequestCoordinator();
  const issued: { prompt: string; attempt: TokenAttempt }[] = [];
  /** `consent` and `reconnect` come from a click; `silent` is a background refresh. */
  const request = (kind: "consent" | "reconnect" | "silent") => {
    const prompt = kind === "consent" ? "consent" : "";
    const p = coordinator.request({ prompt, interactive: kind !== "silent" }, (attempt) => issued.push({ prompt, attempt }));
    return p.then(
      (t) => t.access_token,
      (e: unknown) => e
    );
  };
  return { request, issued };
}

describe("token request coordination", () => {
  it("issues one GIS request and resolves it with its own callback", async () => {
    const h = harness();
    const res = h.request("consent");
    expect(h.issued).toHaveLength(1);
    h.issued[0]!.attempt.resolve(token("t1"));
    expect(await res).toBe("t1");
  });

  it("never lets a silent request cancel an interactive one; the silent caller shares its result", async () => {
    const h = harness();
    const interactive = h.request("consent");
    const silent = h.request("silent");
    expect(h.issued.map((i) => i.prompt)).toEqual(["consent"]);
    h.issued[0]!.attempt.resolve(token("t1"));
    expect(await interactive).toBe("t1");
    expect(await silent).toBe("t1");
  });

  it("treats a reconnect click without a consent prompt as interactive", async () => {
    const h = harness();
    const reconnect = h.request("reconnect");
    const silent = h.request("silent");
    expect(h.issued).toHaveLength(1);
    h.issued[0]!.attempt.resolve(token("t1"));
    expect(await reconnect).toBe("t1");
    expect(await silent).toBe("t1");
  });

  it("fails a silent request waiting on an interactive one when the user closes the popup", async () => {
    const h = harness();
    const interactive = h.request("consent");
    const silent = h.request("silent");
    h.issued[0]!.attempt.reject(new IdentityGatewayError("popup_closed", "closed"));
    expect(await interactive).toMatchObject({ type: "popup_closed" });
    expect(await silent).toMatchObject({ type: "popup_closed" });
  });

  it("lets an interactive request supersede an unanswered silent one", async () => {
    const h = harness();
    const silent = h.request("silent");
    const interactive = h.request("consent");
    expect(h.issued.map((i) => i.prompt)).toEqual(["", "consent"]);
    expect(await silent).toMatchObject({ type: "popup_closed" });
    h.issued[1]!.attempt.resolve(token("t2"));
    expect(await interactive).toBe("t2");
  });

  it("ignores a late callback from an abandoned request", async () => {
    const h = harness();
    void h.request("silent");
    const next = h.request("silent");
    const [stale, current] = h.issued;
    stale!.attempt.reject(new IdentityGatewayError("interaction_required", "late"));
    stale!.attempt.resolve(token("stale"));
    current!.attempt.resolve(token("fresh"));
    expect(await next).toBe("fresh");
  });

  it("issues a fresh request once the previous one has settled", async () => {
    const h = harness();
    const first = h.request("consent");
    h.issued[0]!.attempt.resolve(token("t1"));
    await first;
    const second = h.request("silent");
    expect(h.issued).toHaveLength(2);
    h.issued[1]!.attempt.resolve(token("t2"));
    expect(await second).toBe("t2");
  });
});

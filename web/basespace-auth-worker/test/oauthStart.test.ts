import { describe, expect, it } from "vitest";
import worker, { type Env } from "../src/index";

const env: Env = {
  BASESPACE_CLIENT_ID: "client-id",
  BASESPACE_CLIENT_SECRET: "client-secret",
  STATE_SIGNING_SECRET: "state-secret",
  ALLOWED_ORIGINS: "https://twain.eppi.center",
};

async function start(scope: string): Promise<Response> {
  const url = new URL("https://auth.example.workers.dev/oauth/start");
  url.searchParams.set("origin", "https://twain.eppi.center");
  url.searchParams.set("nonce", "abcdefgh12345678");
  url.searchParams.set("scope", scope);
  return worker.fetch(new Request(url.toString()), env);
}

function authorizeScope(res: Response): string | null {
  const location = res.headers.get("Location");
  if (!location) return null;
  return new URL(location).searchParams.get("scope");
}

describe("/oauth/start scope allowlist", () => {
  it.each([
    ["browse global", "browse global"],
    ["read project 1", "read project 1"],
    ["read run 2", "read run 2"],
    ["READ RUN 12345", "READ RUN 12345"],
    ["read  run   7", "read run 7"],
    ["browse global, read project 1,read run 2", "browse global,read project 1,read run 2"],
  ])("redirects to BaseSpace authorize for %j", async (scope, expected) => {
    const res = await start(scope);
    expect(res.status).toBe(302);
    const location = new URL(res.headers.get("Location")!);
    expect(location.origin).toBe("https://basespace.illumina.com");
    expect(location.pathname).toBe("/oauth/authorize");
    expect(authorizeScope(res)).toBe(expected);
  });

  it.each([
    "read global",
    "write project 1",
    "create run",
    "create project",
    "read run",
    "read run abc",
    "read run 1 2",
    "read run -1",
    "read run 1;write project 1",
    "read run 1\nwrite project 1",
    "read project 1,write project 1",
    "read run 2,read global",
    ",",
  ])("rejects %j", async (scope) => {
    const res = await start(scope);
    expect(res.status).toBe(400);
    expect(res.headers.get("Location")).toBeNull();
    const body = (await res.json()) as { ok: boolean; error: string };
    expect(body.ok).toBe(false);
    expect(body.error).toMatch(/scope/i);
  });
});

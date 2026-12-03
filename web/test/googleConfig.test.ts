import { describe, expect, it } from "vitest";
import { getGoogleConfig } from "../src/lib/google/config";

const full = {
  VITE_GOOGLE_CLIENT_ID: "123-abc.apps.googleusercontent.com",
  VITE_GOOGLE_API_KEY: "AIzaKey",
  VITE_GOOGLE_PROJECT_NUMBER: "123456789",
};

describe("Google build-time config", () => {
  it("returns the client id, API key and Picker app id when all three are set", () => {
    expect(getGoogleConfig(full)).toEqual({
      clientId: "123-abc.apps.googleusercontent.com",
      apiKey: "AIzaKey",
      appId: "123456789",
    });
  });

  it("is unconfigured when any value is missing or blank", () => {
    expect(getGoogleConfig({})).toBeNull();
    expect(getGoogleConfig({ ...full, VITE_GOOGLE_API_KEY: undefined })).toBeNull();
    expect(getGoogleConfig({ ...full, VITE_GOOGLE_PROJECT_NUMBER: "  " })).toBeNull();
    expect(getGoogleConfig({ ...full, VITE_GOOGLE_CLIENT_ID: "" })).toBeNull();
  });

  it("trims surrounding whitespace", () => {
    expect(getGoogleConfig({ ...full, VITE_GOOGLE_CLIENT_ID: " id \n" })?.clientId).toBe("id");
  });
});

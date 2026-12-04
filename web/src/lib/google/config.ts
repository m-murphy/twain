/** Build-time Google config; `import.meta.env` is read lazily so this module is import-safe in Node. */

export interface GoogleConfig {
  clientId: string;
  apiKey: string;
  /** Cloud project number (Picker `appId`), required for `drive.file` grants. */
  appId: string;
}

export interface GoogleEnv {
  VITE_GOOGLE_CLIENT_ID?: string;
  VITE_GOOGLE_API_KEY?: string;
  VITE_GOOGLE_PROJECT_NUMBER?: string;
}

/** OAuth scopes twain requests. `drive.file` covers Drive and Sheets for picked or twain-created files. */
export const GOOGLE_SCOPES = ["openid", "email", "profile", "https://www.googleapis.com/auth/drive.file"] as const;

export const DRIVE_FILE_SCOPE = "https://www.googleapis.com/auth/drive.file";

function readBuildEnv(): GoogleEnv {
  return import.meta.env ?? {};
}

export function getGoogleConfig(env: GoogleEnv = readBuildEnv()): GoogleConfig | null {
  const clientId = env.VITE_GOOGLE_CLIENT_ID?.trim();
  const apiKey = env.VITE_GOOGLE_API_KEY?.trim();
  const appId = env.VITE_GOOGLE_PROJECT_NUMBER?.trim();
  if (!clientId || !apiKey || !appId) return null;
  return { clientId, apiKey, appId };
}

export function isGoogleConfigured(): boolean {
  return getGoogleConfig() !== null;
}

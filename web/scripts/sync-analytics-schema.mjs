import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const webDir = path.resolve(__dirname, "..");
const outPath = path.resolve(webDir, "usage-worker/src/allowed-facts.json");

const server = await createServer({
  root: webDir,
  server: { middlewareMode: true },
  appType: "custom",
  logLevel: "silent",
});

try {
  const mod = await server.ssrLoadModule("/src/analytics/schema.ts");
  const next = `${JSON.stringify(mod.buildAllowedFacts(), null, 2)}\n`;
  fs.writeFileSync(outPath, next, "utf8");
  console.log(`Synced ${path.relative(webDir, outPath)}`);
} finally {
  await server.close();
}

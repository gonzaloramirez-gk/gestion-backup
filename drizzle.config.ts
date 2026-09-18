import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { defineConfig } from "drizzle-kit";

// Minimal .env.local loader (no extra deps): drizzle-kit does not read
// .env.local by itself, and only env var NAMES are referenced here.
function loadLocalEnv(): void {
  const file = join(process.cwd(), ".env.local");
  if (!existsSync(file)) return;
  for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const i = trimmed.indexOf("=");
    if (i === -1) continue;
    const key = trimmed.slice(0, i).trim();
    if (process.env[key] !== undefined) continue;
    process.env[key] = trimmed
      .slice(i + 1)
      .trim()
      .replace(/^["']|["']$/g, "");
  }
}

loadLocalEnv();

const url = process.env.SUPABASE_DB_URL || process.env.DATABASE_URL;
if (!url) {
  throw new Error("Missing SUPABASE_DB_URL or DATABASE_URL (expected in .env.local).");
}

export default defineConfig({
  schema: "./lib/db/drizzle-schema.ts",
  out: "./drizzle",
  dialect: "postgresql",
  dbCredentials: { url },
});

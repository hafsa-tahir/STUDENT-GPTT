import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const read = (f: string) => fs.readFileSync(path.join(process.cwd(), f), "utf8").replace(/\r\n/g, "\n");

describe("deployment upload hygiene (.vercelignore)", () => {
  const lines = read(".vercelignore").split("\n").map(l => l.trim()).filter(l => l && !l.startsWith("#"));
  it("never uploads local secrets (the Vercel CLI only ignores .env.local by default)", () => {
    for (const required of [".env", ".env.*", "!.env.example", "*.pem", "*.key"]) expect(lines).toContain(required);
  });
  it("keeps the exclusions that avoid shipping local data and huge trees", () => {
    for (const required of ["**/node_modules", ".git", ".vercel", "android", "uploads", "dist", "scratch", "*.safetensors"]) expect(lines).toContain(required);
  });
});

describe("browser-visible configuration (anything VITE_* is shipped to every visitor)", () => {
  // Only values that are public by design may be read by client code. Privileged keys (service role, AI providers,
  // database, cron) are server-only and must never get a VITE_ prefix.
  const ALLOWED = new Set(["VITE_APP_ID", "VITE_APP_TITLE", "VITE_APP_LOGO", "VITE_OAUTH_PORTAL_URL", "VITE_SUPABASE_URL",
    "VITE_SUPABASE_ANON_KEY", "VITE_FRONTEND_FORGE_API_URL", "VITE_FRONTEND_FORGE_API_KEY", "VITE_API_BASE_URL", "VITE_ANALYTICS_ENDPOINT", "VITE_ANALYTICS_WEBSITE_ID"]);
  const walk = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap(e => {
    const p = path.join(dir, e.name);
    return e.isDirectory() ? walk(p) : /\.(tsx?|jsx?|html)$/.test(e.name) ? [p] : [];
  });
  it("client code only reads allow-listed, public VITE_ variables", () => {
    const used = new Set<string>();
    for (const file of [...walk(path.join(process.cwd(), "client", "src")), path.join(process.cwd(), "client", "index.html")]) {
      for (const m of fs.readFileSync(file, "utf8").matchAll(/VITE_[A-Z0-9_]+/g)) used.add(m[0]);
    }
    const unexpected = [...used].filter(v => !ALLOWED.has(v));
    expect(unexpected).toEqual([]);
  });
  it("no privileged-looking variable is ever given a VITE_ prefix in .env.example", () => {
    const names = [...read(".env.example").matchAll(/^#?\s*(VITE_[A-Z0-9_]+)\s*=/gm)].map(m => m[1]);
    expect(names.filter(n => /SERVICE_ROLE|SECRET|DATABASE|GROQ|GEMINI|OPENROUTER|HF_TOKEN|SERPAPI|YOUTUBE|CRON|JWT/.test(n))).toEqual([]);
  });
});

describe("secret-scanning configuration", () => {
  it(".gitleaks.toml extends the default rules and only allow-lists clearly fake test credentials", () => {
    const toml = read(".gitleaks.toml");
    expect(toml).toContain("useDefault = true");
    expect(toml).toContain("gsk_testkey_");
    expect(toml).not.toMatch(/AIza|gsk_[A-Za-z0-9]{20,}|sk-or-v1-[a-f0-9]{20,}|hf_[A-Za-z0-9]{20,}/);
  });
});


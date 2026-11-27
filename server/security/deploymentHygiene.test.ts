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

describe("secret-scanning configuration", () => {
  it(".gitleaks.toml extends the default rules and only allow-lists clearly fake test credentials", () => {
    const toml = read(".gitleaks.toml");
    expect(toml).toContain("useDefault = true");
    expect(toml).toContain("gsk_testkey_");
    expect(toml).not.toMatch(/AIza|gsk_[A-Za-z0-9]{20,}|sk-or-v1-[a-f0-9]{20,}|hf_[A-Za-z0-9]{20,}/);
  });
});

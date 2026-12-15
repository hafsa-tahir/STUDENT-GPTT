import fs from "node:fs";
import path from "node:path";
import { execSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { FRONTEND_CSP } from "./http";

const root = process.cwd();
const read = (rel: string) => fs.readFileSync(path.join(root, rel), "utf8");

function trackedFiles(): string[] {
  try {
    return execSync("git ls-files", { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
      .split(/\r?\n/)
      .filter(Boolean);
  } catch {
    return [];
  }
}

const sourceFiles = () =>
  trackedFiles().filter(f => /^(server|client\/src|shared)\/.*\.(ts|tsx)$/.test(f) && !/\.test\.tsx?$/.test(f) && fs.existsSync(path.join(root, f)));

describe("authorization wiring (static guards)", () => {
  const routers = read("server/routers.ts");

  it("only the explicitly allow-listed procedures are public", () => {
    const publicUses = [...routers.matchAll(/(\w+):\s*publicProcedure/g)].map(m => m[1]).sort();
    expect(publicUses).toEqual(["logout", "me"]);
  });

  it("every AI / upload / external-lookup mutation is behind a rate-limit policy", () => {
    const expectations: Record<string, string> = {
      "sendChatMessage(": "aiChat",
      "regenerateChatMessage(": "aiChat",
      "generateStudyNotes(": "notes",
      "generateRevisionGuide(": "revision",
      "generateQuiz(": "quiz",
      "generateFlashcards(": "flashcards",
      "synthesizeResearchBrief(": "research",
      "exportResearchBrief(": "research",
      "askDocumentGrounded(": "askDocument",
      "summarizeSourceUrl(input.url)": "urlSummary",
      "searchResearchVideos(": "externalSearch",
      "searchCommunityPerspectives(": "externalSearch",
    };
    const lines = routers.split(/\r?\n/).filter(l => l.includes("Procedure"));
    for (const [needle, policy] of Object.entries(expectations)) {
      const line = lines.find(l => l.includes(needle));
      expect(line, `procedure calling ${needle}`).toBeDefined();
      expect(line, `procedure calling ${needle} must use limitedProcedure("${policy}")`).toContain(`limitedProcedure("${policy}")`);
    }
  });

  it("external URLs accepted from users are restricted to http(s)", () => {
    expect(routers).toContain("url: httpUrl");
    expect(routers).not.toMatch(/url:\s*z\.string\(\)\.url\(\)/);
  });

  it("research summarisation uses the SSRF-safe fetcher, never a raw fetch(url)", () => {
    const research = read("server/researchService.ts");
    expect(research).toContain("safeFetch(url");
    expect(research).not.toMatch(/await fetch\(url\b/);
  });
});

describe("dangerous patterns are gone from source", () => {
  const files = sourceFiles();

  it("tracked source files were discovered", () => {
    expect(files.length).toBeGreaterThan(20);
  });

  it("TLS verification is never disabled", () => {
    for (const f of files) expect(read(f), f).not.toMatch(/rejectUnauthorized:\s*false/);
  });

  it("no public-URL generation for stored files (private bucket + signed URLs only)", () => {
    for (const f of files) expect(read(f), f).not.toMatch(/\.getPublicUrl\(/);
  });

  it("CORS never reflects arbitrary origins", () => {
    for (const f of files) {
      const text = read(f);
      expect(text, f).not.toMatch(/Access-Control-Allow-Origin["'],\s*req\.headers\.origin\s*\|\|/);
      expect(text, f).not.toMatch(/Access-Control-Allow-Origin["'],\s*["']\*["']/);
    }
  });

  it("no hardcoded personal development identity / auth bypass", () => {
    for (const f of files) {
      const text = read(f);
      expect(text, f).not.toContain("hafsatahir9898");
      expect(text, f).not.toContain("dev-local-user");
    }
  });

  it("raw HTML injection is limited to KaTeX output (MathRenderer) and developer-defined chart CSS", () => {
    const users = files.filter(f => read(f).includes("dangerouslySetInnerHTML")).sort();
    // chart.tsx builds a <style> block from developer-supplied chart configs (never user content).
    expect(users).toEqual(["client/src/components/MathRenderer.tsx", "client/src/components/ui/chart.tsx"]);
  });

  it("KaTeX is never configured with trust: true", () => {
    expect(read("client/src/components/MathRenderer.tsx")).not.toMatch(/trust:\s*true/);
  });

  it("no 50 MB global body limits and no unbounded stream buffering in the API", () => {
    const app = read("server/app.ts");
    expect(app).not.toMatch(/limit:\s*["']50mb["']/);
    expect(app).not.toMatch(/for await \(const chunk of req\)/);
  });

  it("TTS text is never sent in a URL by the client", () => {
    for (const f of files.filter(f => f.startsWith("client/"))) expect(read(f), f).not.toMatch(/\/api\/tts\?text=/);
  });

  it("Authorization-less anchors to private downloads are gone", () => {
    for (const f of files.filter(f => f.startsWith("client/"))) {
      expect(read(f), f).not.toMatch(/href=\{`\/api\/documents\/\$\{[^}]+\}\/download`\}/);
    }
  });
});

describe("rate limiting is database-backed (no in-memory counters in production)", () => {
  it("MemoryStore is only constructed by the limiter facade itself", () => {
    for (const f of sourceFiles()) {
      if (f === "server/security/rateLimit.ts" || f === "server/security/rateLimitStores.ts") continue;
      expect(read(f), f).not.toMatch(/new MemoryStore\(/);
    }
  });

  it("the facade refuses memory in production and fails closed for expensive policies", () => {
    const facade = read("server/security/rateLimit.ts");
    expect(facade).toMatch(/isProduction\(env\)\) return 'database'/);
    expect(facade).toContain("if (policy.expensive) return unavailable(policy)");
    expect(facade).not.toMatch(/process\.env\.RATE_LIMIT_FAIL_CLOSED/);
  });

  it("the cleanup cron is wired: route exists, vercel.json schedules it, migration 0006 is journaled", () => {
    expect(read("server/app.ts")).toContain('"/api/maintenance/cleanup"');
    const vercel = JSON.parse(read("vercel.json"));
    expect(vercel.crons).toEqual([{ path: "/api/maintenance/cleanup", schedule: expect.any(String) }]);
    const journal = JSON.parse(read("drizzle/meta/_journal.json"));
    expect(journal.entries.some((e: { tag: string }) => e.tag.startsWith("0006_"))).toBe(true);
    const migration = read("drizzle/0006_dazzling_tenebrous.sql");
    for (const table of ["rateLimitCounters", "rateLimitSlots", "aiProviderQuota"]) expect(migration).toContain("CREATE TABLE `" + table + "`");
  });
});

describe("deployment configuration", () => {
  it("vercel.json ships the same CSP as the server and the baseline security headers", () => {
    const vercel = JSON.parse(read("vercel.json"));
    const all = vercel.headers.find((h: any) => h.source === "/(.*)").headers as Array<{ key: string; value: string }>;
    const get = (k: string) => all.find(h => h.key === k)?.value;
    expect(get("Content-Security-Policy-Report-Only")).toBe(FRONTEND_CSP);
    expect(get("X-Content-Type-Options")).toBe("nosniff");
    expect(get("X-Frame-Options")).toBe("DENY");
    expect(get("Strict-Transport-Security")).toMatch(/max-age=\d{7,}/);
    expect(get("Referrer-Policy")).toBeTruthy();
    expect(get("Permissions-Policy")).toBeTruthy();
    const api = vercel.headers.find((h: any) => h.source === "/api/(.*)").headers as Array<{ key: string; value: string }>;
    expect(api.find(h => h.key === "Cache-Control")?.value).toBe("no-store");
  });

  it("the frontend CSP has no unsafe-eval and no wildcard script sources", () => {
    expect(FRONTEND_CSP).not.toContain("unsafe-eval");
    const scriptSrc = FRONTEND_CSP.split("; ").find(d => d.startsWith("script-src")) ?? "";
    expect(scriptSrc).not.toContain("*");
    expect(scriptSrc).not.toContain("unsafe-inline");
    expect(FRONTEND_CSP).toContain("frame-ancestors 'none'");
    expect(FRONTEND_CSP).toContain("object-src 'none'");
  });

  it("Android: no cleartext traffic, no backups, no mixed content, no debugging", () => {
    const cap = JSON.parse(read("capacitor.config.json"));
    expect(cap.server.url.startsWith("https://")).toBe(true);
    expect(cap.server.cleartext).toBe(false);
    expect(cap.android.allowMixedContent).toBe(false);
    expect(cap.android.webContentsDebuggingEnabled).toBe(false);
    const manifest = read("android/app/src/main/AndroidManifest.xml");
    expect(manifest).toContain('android:usesCleartextTraffic="false"');
    expect(manifest).toContain('android:allowBackup="false"');
    // only the launcher activity is exported
    expect([...manifest.matchAll(/android:exported="true"/g)].length).toBe(1);
  });

  it(".env files are ignored and .env.example holds placeholders only", () => {
    expect(read(".gitignore")).toMatch(/^\.env\*?$/m);
    const sensitive = /^(DATABASE_URL|JWT_SECRET|SUPABASE_SERVICE_ROLE_KEY|SUPABASE_ANON_KEY|OPENROUTER_API_KEY|GROQ_API_KEYS|GEMINI_API_KEYS|SERPAPI_KEY|YOUTUBE_DATA_API_KEY|HF_TOKEN|UPSTASH_REDIS_REST_TOKEN|UPSTASH_REDIS_REST_URL|VITE_FRONTEND_FORGE_API_KEY)=(.*)$/;
    for (const line of read(".env.example").split(/\r?\n/)) {
      const m = sensitive.exec(line);
      if (m) expect(m[2].trim(), line.split("=")[0]).toBe("");
    }
    expect(trackedFiles().filter(f => /(^|\/)\.env($|\.(?!example))/.test(f))).toEqual([]);
  });

  it("CI never hands the service-role key to the build step", () => {
    const workflows = trackedFiles().filter(f => f.startsWith(".github/workflows/"));
    expect(workflows.length).toBeGreaterThan(0);
    for (const w of workflows) expect(read(w), w).not.toMatch(/SUPABASE_SERVICE_ROLE_KEY/);
    expect(workflows.some(w => /deploy/i.test(w))).toBe(false); // no second deploy pipeline next to Vercel
  });

  it("no privileged key is referenced by client code", () => {
    for (const f of trackedFiles().filter(f => f.startsWith("client/src/") && /\.(ts|tsx)$/.test(f))) {
      expect(read(f), f).not.toMatch(/SERVICE_ROLE|service_role/);
    }
  });
});

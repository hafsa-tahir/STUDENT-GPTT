import fs from "node:fs";
import path from "node:path";
import { execSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import katex from "katex";
import { safeExternalUrl } from "../../client/src/lib/safeUrl";

const root = process.cwd();

const SECRET_PATTERNS: Array<[string, RegExp]> = [
  ["Google API key", /AIza[0-9A-Za-z_-]{30,}/],
  ["Groq key", /\bgsk_[0-9A-Za-z]{30,}/],
  ["OpenRouter key", /sk-or-v1-[0-9a-f]{30,}/],
  ["OpenAI-style key", /\bsk-[A-Za-z0-9]{32,}/],
  ["Hugging Face token", /\bhf_[0-9A-Za-z]{30,}/],
  ["Database URL with password", /\b(?:mysql|postgres(?:ql)?|mongodb(?:\+srv)?):\/\/[^\s:@/'"`]+:[^\s@/'"`$<{]+@(?!host\b|localhost\b|127\.0\.0\.1\b|example\.)/],
  ["Non-anon JWT is checked separately below", /(?!)/],
  ["Private key block", /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/],
  ["AWS access key", /\bAKIA[0-9A-Z]{16}\b/],
];

function trackedTextFiles(): string[] {
  let files: string[] = [];
  try {
    files = execSync("git ls-files", { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).split(/\r?\n/).filter(Boolean);
  } catch {
    return [];
  }
  return files.filter(f => {
    if (/(^|\/)(pnpm-lock\.yaml|package-lock\.json|yarn\.lock)$/.test(f)) return false;
    if (/\.(png|jpe?g|gif|webp|ico|svg|woff2?|ttf|otf|pdf|zip|jar|keystore|safetensors|lock)$/i.test(f)) return false;
    if (/\.test\.tsx?$/.test(f)) return false; // fixtures contain deliberate fake keys
    try {
      return fs.statSync(path.join(root, f)).size < 5 * 1024 * 1024;
    } catch {
      return false;
    }
  });
}

describe("no plaintext credentials in tracked files", () => {
  const files = trackedTextFiles();

  it("scans a meaningful number of files", () => {
    expect(files.length).toBeGreaterThan(50);
  });

  it("finds no key-shaped or credential-bearing strings", () => {
    const findings: string[] = [];
    for (const f of files) {
      let text: string;
      try {
        text = fs.readFileSync(path.join(root, f), "utf8");
      } catch {
        continue;
      }
      for (const [name, pattern] of SECRET_PATTERNS) {
        if (pattern.test(text)) findings.push(`${f}: ${name}`); // value intentionally not printed
      }
      for (const match of text.matchAll(/eyJ[0-9A-Za-z_-]{20,}\.(eyJ[0-9A-Za-z_-]{20,})\.[0-9A-Za-z_-]{20,}/g)) {
        try {
          const claims = JSON.parse(Buffer.from(match[1], "base64url").toString("utf8"));
          if (claims.role !== "anon") findings.push(`${f}: JWT with role "${claims.role}"`);
        } catch { /* not a JWT */ }
      }
    }
    expect(findings, "findings: " + JSON.stringify(findings)).toEqual([]);
  });
});

describe("built frontend bundles contain no privileged secrets", () => {
  const assets = path.join(root, "dist", "public", "assets");
  const exists = fs.existsSync(assets);

  it.skipIf(!exists)("dist/public/assets has no server-only secret markers", () => {
    const bad: string[] = [];
    for (const file of fs.readdirSync(assets).filter(f => f.endsWith(".js") || f.endsWith(".map"))) {
      const text = fs.readFileSync(path.join(assets, file), "utf8");
      for (const [name, pattern] of SECRET_PATTERNS) if (pattern.test(text)) bad.push(`${file}: ${name}`);
      if (/SUPABASE_SERVICE_ROLE_KEY|service_role/.test(text)) bad.push(`${file}: service-role reference`);
      for (const match of text.matchAll(/eyJ[0-9A-Za-z_-]{20,}\.(eyJ[0-9A-Za-z_-]{20,})\.[0-9A-Za-z_-]{20,}/g)) {
        const claims = JSON.parse(Buffer.from(match[1], "base64url").toString("utf8"));
        // The Supabase anon key is public by design (protected by RLS); any other JWT role is a leak.
        if (claims.role !== "anon") bad.push(`${file}: embedded JWT with role "${claims.role}"`);
      }
    }
    expect(bad).toEqual([]);
  });
});

describe("client-side rendering safety", () => {
  it("KaTeX (trust off) does not turn \\href javascript: payloads into live links", () => {
    for (const payload of [
      "\\href{javascript:alert(1)}{click}",
      "\\url{javascript:alert(1)}",
      "\\includegraphics{http://169.254.169.254/x}",
      "\\htmlClass{x}{y}",
      "\\htmlId{x}{y}",
      "\\htmlStyle{color:red}{y}",
      "\\htmlData{a=b}{y}",
    ]) {
      const html = katex.renderToString(payload, { throwOnError: false, displayMode: false });
      expect(html, payload).not.toMatch(/href\s*=\s*["']?\s*javascript:/i);
      expect(html, payload).not.toMatch(/<a\b/i);
      expect(html, payload).not.toMatch(/<img\b/i);
      expect(html, payload).not.toMatch(/\son\w+\s*=/i);
    }
  });

  it("KaTeX escapes raw HTML placed inside math", () => {
    const html = katex.renderToString("\\text{<img src=x onerror=alert(1)>}", { throwOnError: false });
    expect(html).not.toMatch(/<img\b/i);
    // escaped text such as "&lt;img src=x onerror=..." is harmless; what matters is that no real tag/attribute exists
    expect(html).not.toMatch(/<[^>]*\sonerror\s*=/i);
  });

  it("safeExternalUrl allows only http(s)", () => {
    expect(safeExternalUrl("https://example.com/a?b=1")).toBe("https://example.com/a?b=1");
    expect(safeExternalUrl("http://example.com")).toBe("http://example.com/");
    for (const bad of ["javascript:alert(1)", "JaVaScRiPt:alert(1)", "data:text/html,<script>1</script>", "vbscript:x", "file:///etc/passwd", "//evil.example", "", "not a url", null, undefined, 5]) {
      expect(safeExternalUrl(bad as unknown)).toBe("#");
    }
  });
});

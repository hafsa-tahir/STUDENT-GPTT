export type DiagramSpec = {
  title?: string;
  mermaid: string;
};

const MAX_MERMAID_CHARS = 2500;

const ALLOWED_HEADER_RE =
  /^(?:flowchart\s+(?:TD|TB|LR|RL|BT)|graph\s+(?:TD|TB|LR|RL|BT)|sequenceDiagram|stateDiagram(?:-v2)?|mindmap|timeline|classDiagram|erDiagram)\b/;

const FORBIDDEN_MERMAID_RE =
  /<\s*script|javascript\s*:|vbscript\s*:|data\s*:|on[a-z]+\s*=|^\s*click\b|^\s*%%\{.*init/im;

/**
 * Validates and cleans an AI-generated Mermaid diagram definition.
 * Rejects raw HTML, click/link directives, init overrides, unsupported types, or trivial 1-node stubs.
 */
export function sanitizeMermaidDiagram(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  let code = raw.trim();
  if (!code) return null;

  // Strip optional markdown code fences if the model wrapped it
  if (code.startsWith("```")) {
    code = code.replace(/^```(?:mermaid)?\s*/i, "").replace(/\s*```$/, "").trim();
  }
  if (!code || code.length > MAX_MERMAID_CHARS) return null;
  if (!ALLOWED_HEADER_RE.test(code)) return null;
  if (FORBIDDEN_MERMAID_RE.test(code)) return null;
  // Disallow raw HTML tags inside Mermaid labels (keep labels pure text)
  if (/<\/?[a-z][^>]*>/i.test(code)) return null;

  const lines = code.split(/\r?\n/).map(l => l.trim()).filter(l => l && !l.startsWith("%%"));
  // Must have at least 3 meaningful lines (header + >= 2 nodes/edges) so we never render a useless 1-box stub
  if (lines.length < 3) return null;

  // Auto-quote Mermaid node labels like A[Define V(z)=kQ/r] -> A["Define V(z)=kQ/r"] so parentheses/brackets never break parsing
  const fixedLines = code.split(/\r?\n/).map((line, idx) => {
    if (idx === 0 || /^\s*%%/.test(line)) return line;
    return line.replace(/\b([A-Za-z][A-Za-z0-9_]*)\[([^\]"\n]+)\]/g, (_m, id: string, label: string) => {
      const safe = label.replace(/"/g, "'").replace(/[\[\]]/g, " ").replace(/\s+/g, " ").trim();
      return `${id}["${safe}"]`;
    });
  });

  return fixedLines.join("\n");
}

export function normalizeDiagram(raw: unknown): DiagramSpec | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const obj = raw as { title?: unknown; caption?: unknown; mermaid?: unknown };
  const mermaid = sanitizeMermaidDiagram(obj.mermaid);
  if (!mermaid) return undefined;
  const rawTitle =
    typeof obj.title === "string" ? obj.title : typeof obj.caption === "string" ? obj.caption : "";
  const title = rawTitle.replace(/<[^>]+>/g, "").trim().slice(0, 140);
  return title ? { title, mermaid } : { mermaid };
}

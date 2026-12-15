export type DiagramSpec = {
  title?: string;
  svg: string;
};

const MAX_SVG_CHARS = 14_000;

const FORBIDDEN_SVG_RE =
  /<\s*(?:script|foreignobject|iframe|object|embed|image|use|style|link|meta|animate|set|handler|audio|video)\b|on[a-z]+\s*=|javascript\s*:|vbscript\s*:|data\s*:|xlink:href|expression\s*\(|@import/i;

const HAS_SHAPE_RE = /<\s*(?:line|rect|circle|ellipse|polygon|polyline|path)\b/i;

/**
 * Server & client guard for AI-generated inline SVG diagrams.
 * Allows only compact, static geometric SVG markup (no scripts, handlers, styles, external refs, or foreignObject).
 */
export function sanitizeDiagramSvg(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_SVG_CHARS) return null;

  const start = trimmed.search(/<svg\b/i);
  const end = trimmed.toLowerCase().lastIndexOf("</svg>");
  if (start === -1 || end === -1 || end <= start) return null;

  const svg = trimmed.slice(start, end + 6).trim();
  if (svg.length > MAX_SVG_CHARS) return null;
  if (FORBIDDEN_SVG_RE.test(svg)) return null;
  if (!HAS_SHAPE_RE.test(svg)) return null;

  return svg;
}

export function normalizeDiagram(raw: unknown): DiagramSpec | undefined {
  if (!raw) return undefined;
  if (typeof raw === "string") {
    const svg = sanitizeDiagramSvg(raw);
    return svg ? { svg } : undefined;
  }
  if (typeof raw === "object") {
    const obj = raw as { title?: unknown; caption?: unknown; svg?: unknown };
    const svg = sanitizeDiagramSvg(obj.svg);
    if (!svg) return undefined;
    const rawTitle = typeof obj.title === "string" ? obj.title : typeof obj.caption === "string" ? obj.caption : "";
    const title = rawTitle.replace(/<[^>]+>/g, "").trim().slice(0, 140);
    return title ? { title, svg } : { svg };
  }
  return undefined;
}


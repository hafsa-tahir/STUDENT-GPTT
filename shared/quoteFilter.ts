export type ResearchQuote = {
  text: string;
  author: string;
  context?: string;
};

const PLACEHOLDER_QUOTE_RE =
  /\b(no\s+(?:established|verified|known|documented|authentic|famous|recognized|relevant|real|direct|specific|suitable|attributed|academic|authoritative|formal)\s+quote|no\s+quote\s+(?:found|available|exists|known)|quote\s+(?:not\s+found|unavailable|none|n\/a)|cannot\s+(?:provide|find|verify)\s+(?:a\s+)?quote|not\s+applicable|n\/a|none\s+available)\b/i;

const INVALID_AUTHOR_RE =
  /^(?:unknown|none|n\/a|na|null|anonymous|authority|scholarly authority|unavailable|not applicable|no author|various|unspecified|-|—)$/i;

/**
 * Returns a cleaned quote only when it looks like a real, attributed quote.
 * Placeholder text ("No established quote found...", author "Unknown", etc.) returns null
 * so the UI and exports omit the quote section completely.
 */
export function filterGenuineQuote(raw: unknown): ResearchQuote | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as { text?: unknown; author?: unknown; context?: unknown };
  const text = typeof obj.text === "string" ? obj.text.replace(/^["“”'‘’]+|["“”'‘’]+$/g, "").trim() : "";
  if (text.length < 12 || text.includes("<") || PLACEHOLDER_QUOTE_RE.test(text)) {
    return null;
  }

  const author =
    typeof obj.author === "string"
      ? obj.author.replace(/<[^>]+>/g, "").replace(/^[-—\s]+/, "").trim()
      : "";
  if (!author || author.length < 2 || INVALID_AUTHOR_RE.test(author)) {
    return null;
  }

  const context =
    typeof obj.context === "string"
      ? obj.context.replace(/<[^>]+>/g, "").trim()
      : "";

  return { text, author, context };
}


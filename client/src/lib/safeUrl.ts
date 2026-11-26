/** Only http(s) links are ever rendered as clickable hrefs (blocks javascript:, data:, vbscript: and malformed URLs). */
export function safeExternalUrl(raw: unknown): string {
  if (typeof raw !== "string") return "#";
  try {
    const url = new URL(raw.trim());
    return url.protocol === "https:" || url.protocol === "http:" ? url.toString() : "#";
  } catch {
    return "#";
  }
}


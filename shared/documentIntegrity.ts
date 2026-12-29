// Reject extraction failures before they become study sources, including previously stored placeholder text.
export const UNREADABLE_DOCUMENT_MESSAGE =
  "No readable academic text could be extracted. Re-upload a readable PDF or enable vision OCR for scanned pages.";

export function hasReadableDocumentText(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const text = value.trim();
  if (text.length < 10 || (text.match(/[\p{L}\p{N}]/gu) ?? []).length < 10) return false;
  if (/^Study Document:.*Uploaded visual\/scanned lecture material/i.test(text)) return false;
  if (/(?:^|\s)%PDF-\d\.\d/i.test(text)) return false;
  const markers = [
    /\b\d+\s+\d+\s+obj\b/i,
    /\bendobj\b/i,
    /\/Type\s*\/(?:Catalog|Pages|XObject|Metadata)\b/i,
    /\/Filter\s*\/(?:FlateDecode|DCTDecode)\b/i,
    /\bendstream\b/i,
    /\bstartxref\b|%%EOF/i,
    /<\?xpacket|<x:xmpmeta|jumbf|c2pa\.manifest/i,
  ];
  if (markers.filter(pattern => pattern.test(text)).length >= 2) return false;
  if (text.length < 800 && /(?:unable|cannot|could not|no readable)\s+(?:to\s+)?(?:extract|read|transcribe|academic text)/i.test(text)) return false;
  const suspicious = text.match(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffd]/g)?.length ?? 0;
  return suspicious / text.length < 0.02;
}

export function requireReadableDocumentText(value: unknown): asserts value is string {
  if (!hasReadableDocumentText(value)) throw new Error(UNREADABLE_DOCUMENT_MESSAGE);
}

export const MAX_SERVERLESS_UPLOAD_BYTES = Math.floor(2.4 * 1024 * 1024);
export const MAX_SERVERLESS_JSON_BYTES = 4 * 1024 * 1024;

export type IndexedPage = { page: number; text: string };

/** Support both server PDF.js markers and legacy pdf-parse page-ending markers.
 * Visual summaries without page provenance are not part of a precise page scope. */
export function indexedPages(raw: string): IndexedPage[] {
  const text = raw.split("\n\n[Visual Diagrams, Figures & Slide Analysis]")[0];
  const starts = [...text.matchAll(/^\[Page\s+(\d+)\][ \t]*(?:\r?\n|$)/gim)];
  if (starts.length) return starts.map((m, i) => ({
    page: Number(m[1]), text: text.slice(m.index! + m[0].length, starts[i + 1]?.index ?? text.length).trim()
  }));
  const ends = [...text.matchAll(/^[ \t]*--[ \t]*(\d+)[ \t]+of[ \t]+(\d+)[ \t]*--[ \t]*$/gim)];
  if (ends.length && !text.slice(ends.at(-1)!.index! + ends.at(-1)![0].length).trim()) {
    let offset = 0;
    return ends.map(m => {
      const page = { page: Number(m[1]), text: text.slice(offset, m.index).trim() };
      offset = m.index! + m[0].length;
      return page;
    });
  }
  return [];
}

export function selectPageRange(text: string, label: string): string {
  const match = /^(?:pages?\s*)?(\d+)\s*(?:[-–]\s*(\d+))?$/i.exec(label.trim());
  if (!match) throw new Error("Use a page number or range, for example 2-5.");
  const first = Number(match[1]), last = Number(match[2] ?? match[1]);
  if (first < 1 || last < first || last > 500) throw new Error("Invalid page range.");
  const pages = indexedPages(text);
  if (!pages.length) throw new Error("Page locations are unavailable. Re-upload the PDF or choose a chapter or topic.");
  const selected = pages.filter(p => p.page >= first && p.page <= last);
  if (selected.length !== last - first + 1 || selected.some((p, i) => p.page !== first + i || !hasReadableDocumentText(p.text))) {
    throw new Error("Some requested pages have no indexed text. Re-upload or select a readable range.");
  }
  return selected.map(p => `[Page ${p.page}]\n${p.text}`).join("\n\n");
}

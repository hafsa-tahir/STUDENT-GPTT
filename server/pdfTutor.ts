import { selectQuestionEvidence } from "./documentStudy";
import { requireReadableDocumentText } from "../shared/documentIntegrity";

export const PDF_TUTOR_MODE = "pdf_qa" as const;
export const PDF_TUTOR_MAX_DOCUMENTS = 3;
export const PDF_TUTOR_METADATA = "studentgpt:pdf-tutor:v1:";
export const PDF_TUTOR_NO_ANSWER = "I couldn't find a supported answer in the selected PDF excerpts. Try a more specific question or select another document. For explanations beyond the PDFs, switch to a general learning mode.";

export type PdfDocument = { id: number; originalName: string; extractedText: string | null };
export type PdfEvidence = { id: number; documentId: number; name: string; page: number | null; text: string };
export type PdfCitation = PdfEvidence & { quote: string };

export function encodePdfSelection(ids: number[]) { return PDF_TUTOR_METADATA + JSON.stringify(ids); }
export function decodePdfSelection(value: string): number[] | null {
  if (!value.startsWith(PDF_TUTOR_METADATA)) return null;
  try {
    const ids: unknown = JSON.parse(value.slice(PDF_TUTOR_METADATA.length));
    return Array.isArray(ids) && ids.length <= PDF_TUTOR_MAX_DOCUMENTS && ids.every(id => Number.isSafeInteger(id) && id > 0) && new Set(ids).size === ids.length ? ids : null;
  } catch { return null; }
}

/** Give every selected PDF a share of the context, with unique server-controlled evidence IDs. */
export function strictPdfText(value: string | null) {
  const text = (value ?? "").split("\n\n[Visual Diagrams, Figures & Slide Analysis]")[0];
  if (text.startsWith("[AI Vision OCR & Diagram Extraction")) throw new Error("This PDF contains AI-generated OCR or diagram descriptions rather than selectable text. Upload a text PDF for exact PDF Q&A.");
  requireReadableDocumentText(text);
  return text;
}
export function pdfEvidence(documents: PdfDocument[], question: string): PdfEvidence[] {
  const evidence: PdfEvidence[] = [];
  for (const doc of documents) {
    const source = strictPdfText(doc.extractedText);
    // An explicit page number in a question is scoped to each selected document.
    const units = selectQuestionEvidence(source, question, Math.floor(14000 / documents.length));
    for (const unit of units) evidence.push({ id: evidence.length + 1, documentId: doc.id, name: doc.originalName, page: unit.page, text: unit.text });
  }
  return evidence;
}

/** The model only selects quotes; it cannot supply prose, numbers or page labels. */
const spacing = (s: string) => s.replace(/\s+/g, " ").trim();
export function verifiedPdfCitations(value: unknown, evidence: PdfEvidence[]): PdfCitation[] | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as { notFound?: unknown; citations?: unknown };
  if (!Array.isArray(raw.citations)) return null;
  if (raw.notFound === true && raw.citations.length === 0) return [];
  if (raw.notFound !== false || raw.citations.length < 1 || raw.citations.length > 6) return null;
  const citations: PdfCitation[] = [];
  for (const entry of raw.citations) {
    const ev = evidence.find(item => item.id === entry?.id);
    if (!ev || typeof entry?.quote !== "string") return null;
    const quote = spacing(entry.quote);
    if (quote.length < 12 || quote.length > 1200 || !spacing(ev.text).includes(quote)) return null;
    if (!citations.some(c => c.id === ev.id && c.quote === quote)) citations.push({ ...ev, quote });
  }
  return citations;
}

export function renderPdfAnswer(citations: PdfCitation[]) {
  if (citations.length === 0) return PDF_TUTOR_NO_ANSWER;
  return "## Answer from your selected PDFs\n\n" + citations.map(c =>
    `> ${c.quote}\n\nSource: ${c.name.replace(/[\r\n]/g, " ")} — ${c.page === null ? "page not indexed" : "page " + c.page}`
  ).join("\n\n") + "\n\nThese are extracted passages, not an independently generated explanation.";
}
export function pdfEvidenceContext(evidence: PdfEvidence[]) {
  return evidence.map(e => `[Evidence ${e.id}, PDF ${e.documentId}, ${e.page ? "page "+e.page : "page unknown"}] ${e.name}\n${e.text}`).join("\n\n");
}

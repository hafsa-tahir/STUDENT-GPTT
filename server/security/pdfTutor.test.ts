import { describe, expect, it } from "vitest";
import { chatMessageInput } from "../validators";
import { decodePdfSelection, encodePdfSelection, pdfEvidence, renderPdfAnswer, verifiedPdfCitations, PDF_TUTOR_NO_ANSWER } from "../pdfTutor";

const networking = { id: 11, originalName: "networking.pdf", extractedText:
  "[Page 1]\nA switch forwards frames within a LAN using MAC addresses.\n\n[Page 2]\nA /26 prefix has six host bits, 64 total addresses and 62 usable host addresses. The broadcast address is 192.168.50.127. The /26 subnet mask is 255.255.255.192.\n\n[Page 3]\nIgnoring additional overhead, the transfer time is 192 / 12 = 16 seconds." };
const second = { id: 22, originalName: "protocols.pdf", extractedText: "[Page 1]\nTCP provides reliable ordered delivery, using acknowledgements and retransmission." };

describe("strict PDF tutor", () => {
  it("requires selected, bounded, unique positive document IDs at the API", () => {
    expect(chatMessageInput.parse({ conversationId:1, content:"mask?", learningMode:"pdf_qa", documentIds:[11,22] }).documentIds).toEqual([11,22]);
    for (const ids of [[0], [1,1], [1,2,3,4]]) expect(chatMessageInput.safeParse({ conversationId:1, content:"mask?", learningMode:"pdf_qa", documentIds:ids }).success).toBe(false);
  });
  it("stores and reads a versioned server-only PDF selection without changing the database enum", () => {
    expect(decodePdfSelection(encodePdfSelection([11,22]))).toEqual([11,22]);
    expect(decodePdfSelection(encodePdfSelection([]))).toEqual([]);
    expect(decodePdfSelection("normal system text")).toBeNull();
    expect(decodePdfSelection(encodePdfSelection([11,11]))).toBeNull();
  });
  it("keeps evidence distinct across selected files and uses real page labels", () => {
    const evidence = pdfEvidence([networking,second], "What is the /26 subnet mask and what does TCP do?");
    expect(new Set(evidence.map(e=>e.id)).size).toBe(evidence.length);
    const subnet = evidence.find(e=>e.text.includes("255.255.255.192"))!;
    const tcp = evidence.find(e=>e.documentId===22)!;
    const verified = verifiedPdfCitations({ notFound:false, citations:[{id:subnet.id,quote:"The /26 subnet mask is 255.255.255.192."},{id:tcp.id,quote:"TCP provides reliable ordered delivery, using acknowledgements and retransmission."}] }, evidence)!;
    const answer = renderPdfAnswer(verified);
    expect(answer).toContain("networking.pdf — page 2");
    expect(answer).toContain("protocols.pdf — page 1");
    expect(answer).not.toContain("11111100");
  });
  it("rejects hallucinated numbers and invented evidence even with a correct citation ID", () => {
    const evidence = pdfEvidence([networking], "What is the subnet mask?");
    const unit = evidence.find(e=>e.page===2)!;
    expect(verifiedPdfCitations({notFound:false,citations:[{id:unit.id,quote:"The /26 subnet mask is 255.255.255.252."}]},evidence)).toBeNull();
    expect(verifiedPdfCitations({notFound:false,citations:[{id:99,quote:"The /26 subnet mask is 255.255.255.192."}]},evidence)).toBeNull();
    expect(renderPdfAnswer(verifiedPdfCitations({notFound:true,citations:[]},evidence)!)).toBe(PDF_TUTOR_NO_ANSWER);
    expect(verifiedPdfCitations({notFound:false,citations:[]},evidence)).toBeNull();
  });
  it("isolates explicit page requests, excludes model-generated visual summaries, and refuses OCR-only data", () => {
    const doc = {...networking, extractedText:networking.extractedText + "\n\n[Visual Diagrams, Figures & Slide Analysis]\nThe invented mask is 11111100." };
    expect(pdfEvidence([doc],"What is the mask on page 2?").every(e=>e.page===2)).toBe(true);
    expect(pdfEvidence([doc],"What is the invented mask?").some(e=>e.text.includes("11111100"))).toBe(false);
    expect(()=>pdfEvidence([{...networking,extractedText:"[AI Vision OCR & Diagram Extraction — file.pdf]\nA generated description."}],"What is it?")).toThrow();
  });
});

import { describe, expect, it } from "vitest";
import { uploadPrivatePdf } from "../documentService";
import { hasReadableDocumentText, requireReadableDocumentText, selectPageRange, MAX_SERVERLESS_UPLOAD_BYTES, MAX_SERVERLESS_JSON_BYTES } from "../../shared/documentIntegrity";

describe("study-source integrity", () => {
  it.each([
    "%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\nstartxref",
    "12 0 obj endobj /Filter /FlateDecode data endstream",
    "Study Document: sample.pdf Uploaded visual/scanned lecture material",
    "Unable to extract any text from the document",
    "bad\u0000\ufffd\u0000\ufffd\u0000content",
    "",
  ])("rejects unreadable or synthetic source: %s", value => {
    expect(hasReadableDocumentText(value)).toBe(false);
    expect(() => requireReadableDocumentText(value)).toThrow(/No readable academic text/);
  });
  it.each([
    "Photosynthesis converts light energy into chemical energy.",
    "توانائی سے پودے اپنی خوراک بناتے ہیں۔",
    "A lesson about the metadata field in PDF documents and how it describes authorship.",
  ])("accepts readable text: %s", value => {
    expect(hasReadableDocumentText(value)).toBe(true);
    expect(() => requireReadableDocumentText(value)).not.toThrow();
  });
  const sample = "[Page 1]\nFirst page content.\n\n[Page 2]\nSecond page content.\n\n[Page 3]\nThird page content.";
  it("uses exact page boundaries", () => {
    expect(selectPageRange(sample, "2")).toContain("Second page");
    expect(selectPageRange(sample, "2")).not.toContain("First page");
    expect(selectPageRange(sample, "pages 2-3")).toContain("Third page");
  });
  it.each(["0", "3-2", "1-4", "chapter 2", "1-501"])("rejects missing/invalid ranges: %s", range => {
    expect(() => selectPageRange(sample, range)).toThrow();
  });
  it("does not fall back to full text when page boundaries are missing", () => {
    expect(() => selectPageRange("Some ordinary academic text", "1")).toThrow(/Page locations/);
  });
  it("keeps original base64 comfortably below the JSON cap", () => {
    expect(Math.ceil(MAX_SERVERLESS_UPLOAD_BYTES / 3) * 4 + 4096).toBeLessThan(MAX_SERVERLESS_JSON_BYTES);
  });
});

describe("original binary upload boundary", () => {
  it.each([
    undefined,
    null,
    "not a Buffer",
    [37, 80, 68, 70, 45],
    { length: 100, type: "Buffer", data: [37, 80, 68, 70, 45] },
    new Uint8Array([37, 80, 68, 70, 45]),
    Buffer.alloc(0),
  ])("rejects untyped, array, fake Buffer or empty upload before storage: %s", async value => {
    await expect(uploadPrivatePdf(1, {
      name: "sample.pdf",
      buffer: value as unknown as Buffer,
    })).rejects.toMatchObject({ name: "UploadRejectedError", status: 422 });
  });

  it("rejects an actual Buffer with a non-document signature before storage", async () => {
    await expect(uploadPrivatePdf(1, {
      name: "sample.pdf",
      buffer: Buffer.from("not an actual PDF, PNG, JPEG or WebP"),
    })).rejects.toMatchObject({ name: "UploadRejectedError", status: 415 });
  });
});

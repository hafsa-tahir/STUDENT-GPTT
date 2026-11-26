import { describe, expect, it } from "vitest";
import {
  UPLOAD_LIMITS,
  UploadRejectedError,
  base64DecodedSize,
  detectFileType,
  parseImageDataUrl,
  sanitizeFileName,
  withProcessingBudget,
} from "./uploadValidation";

const pdf = Buffer.concat([Buffer.from("%PDF-1.7\n"), Buffer.alloc(32, 1)]);
const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 2)]);
const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64, 3)]);
const webp = Buffer.concat([Buffer.from("RIFF"), Buffer.from([1, 2, 3, 4]), Buffer.from("WEBP"), Buffer.alloc(32, 4)]);

describe("file signature detection (never trusts extension or MIME)", () => {
  it("recognises real PDFs and images", () => {
    expect(detectFileType(pdf)).toBe("pdf");
    expect(detectFileType(png)).toBe("png");
    expect(detectFileType(jpeg)).toBe("jpeg");
    expect(detectFileType(webp)).toBe("webp");
  });

  it.each([
    ["Windows executable named .pdf", Buffer.concat([Buffer.from("MZ"), Buffer.alloc(64)])],
    ["ZIP / Office / APK", Buffer.concat([Buffer.from("PK\u0003\u0004"), Buffer.alloc(64)])],
    ["HTML with script", Buffer.from("<html><script>alert(1)</script></html>")],
    ["SVG (script-capable image)", Buffer.from('<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg"></svg>')],
    ["ELF binary", Buffer.concat([Buffer.from([0x7f, 0x45, 0x4c, 0x46]), Buffer.alloc(64)])],
    ["PDF header not at byte 0 (polyglot)", Buffer.concat([Buffer.from("GIF89a....."), Buffer.from("%PDF-1.4")])],
    ["empty", Buffer.alloc(0)],
    ["too short", Buffer.from("%PDF")],
  ])("rejects %s", (_name, buffer) => {
    expect(detectFileType(buffer)).toBeNull();
  });
});

describe("filename sanitising / path traversal", () => {
  it.each([
    ["../../etc/passwd", "passwd"],
    ["..\\..\\windows\\win.ini", "win.ini"],
    ["/absolute/path/report.pdf", "report.pdf"],
    ["C:\\Users\\me\\notes.pdf", "notes.pdf"],
  ])("strips directory components: %s", (input, expected) => {
    expect(sanitizeFileName(input)).toBe(expected);
  });

  it("removes control characters, null bytes, dot runs and unsafe symbols", () => {
    const out = sanitizeFileName("my\u0000 file\r\n<script>.pdf");
    expect(out).not.toMatch(/[\u0000-\u001f<>/\\]/);
    expect(sanitizeFileName("....hidden")).not.toMatch(/^\./);
    expect(sanitizeFileName("a..b..pdf")).not.toContain("..");
  });

  it("always yields a safe non-empty, bounded name", () => {
    expect(sanitizeFileName("")).toBe("study-document.pdf");
    expect(sanitizeFileName(undefined)).toBe("study-document.pdf");
    expect(sanitizeFileName("///")).toBe("study-document.pdf");
    expect(sanitizeFileName("a".repeat(500) + ".pdf").length).toBeLessThanOrEqual(120);
  });
});

describe("page image data URLs", () => {
  const jpegUrl = `data:image/jpeg;base64,${jpeg.toString("base64")}`;
  const pngUrl = `data:image/png;base64,${png.toString("base64")}`;

  it("accepts bounded jpeg/png/webp whose bytes match the declared type", () => {
    expect(parseImageDataUrl(jpegUrl)?.mime).toBe("image/jpeg");
    expect(parseImageDataUrl(pngUrl)?.mime).toBe("image/png");
    expect(parseImageDataUrl(`data:image/webp;base64,${webp.toString("base64")}`)?.mime).toBe("image/webp");
  });

  it.each([
    ["svg", `data:image/svg+xml;base64,${Buffer.from("<svg onload=alert(1)>").toString("base64")}`],
    ["html", `data:text/html;base64,${Buffer.from("<script>1</script>").toString("base64")}`],
    ["javascript url", "javascript:alert(1)"],
    ["http url", "http://169.254.169.254/latest/meta-data"],
    ["mismatched magic (png bytes labelled jpeg)", `data:image/jpeg;base64,${png.toString("base64")}`],
    ["not base64", "data:image/png;base64,@@@@"],
    ["non string", 42 as unknown as string],
  ])("rejects %s", (_name, value) => {
    expect(parseImageDataUrl(value)).toBeNull();
  });

  it("rejects images over the byte cap", () => {
    const big = Buffer.concat([jpeg, Buffer.alloc(UPLOAD_LIMITS.maxPageImageBytes + 10, 7)]);
    expect(parseImageDataUrl(`data:image/jpeg;base64,${big.toString("base64")}`)).toBeNull();
  });
});

describe("base64 size estimation (guards memory before decoding)", () => {
  it("matches the real decoded size", () => {
    for (const len of [1, 2, 3, 10, 1000, 4097]) {
      const buf = Buffer.alloc(len, 5);
      expect(base64DecodedSize(buf.toString("base64"))).toBe(len);
    }
  });
});

describe("processing budget", () => {
  it("rejects work that exceeds the budget with a controlled error", async () => {
    const slow = new Promise(resolve => setTimeout(() => resolve("late"), 200));
    await expect(withProcessingBudget(slow, 20, "PDF parsing")).rejects.toBeInstanceOf(UploadRejectedError);
  });

  it("returns fast results untouched", async () => {
    await expect(withProcessingBudget(Promise.resolve(7), 50)).resolves.toBe(7);
  });
});

describe("limits are bounded and configurable", () => {
  it("defaults are sane and env-driven", () => {
    expect(UPLOAD_LIMITS.maxPdfBytes).toBeLessThanOrEqual(25 * 1024 * 1024);
    expect(UPLOAD_LIMITS.maxJsonBytes).toBeLessThan(UPLOAD_LIMITS.maxPdfBytes);
    expect(UPLOAD_LIMITS.maxPageImages).toBeLessThanOrEqual(4);
    process.env.UPLOAD_MAX_PAGES = "42";
    expect(UPLOAD_LIMITS.maxPages).toBe(42);
    delete process.env.UPLOAD_MAX_PAGES;
    expect(UPLOAD_LIMITS.maxPages).toBe(500);
  });
});


import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  upload: vi.fn(async () => ({ data: { path: "ok" }, error: null as null | { message: string } })),
  createSignedUrl: vi.fn(async () => ({ data: { signedUrl: "https://signed.example/object?token=short" } as { signedUrl: string } | null, error: null as null | { message: string } })),
  getPublicUrl: vi.fn(() => ({ data: { publicUrl: "https://public.example/object" } })),
  remove: vi.fn(async () => ({ data: [], error: null })),
}));

vi.mock("@supabase/supabase-js", () => ({
  createClient: () => ({
    storage: {
      from: () => ({
        upload: mocks.upload,
        createSignedUrl: mocks.createSignedUrl,
        getPublicUrl: mocks.getPublicUrl,
        remove: mocks.remove,
      }),
    },
  }),
}));

type StorageModule = typeof import("../storage");
const savedEnv = { ...process.env };

async function loadStorage(env: Record<string, string | undefined>): Promise<StorageModule> {
  vi.resetModules();
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  return import("../storage");
}

beforeEach(() => {
  mocks.upload.mockClear();
  mocks.createSignedUrl.mockClear();
  mocks.getPublicUrl.mockClear();
  mocks.remove.mockClear();
});

afterEach(() => {
  process.env = { ...savedEnv };
});

const configured = { SUPABASE_URL: "https://x.supabase.co", SUPABASE_SERVICE_ROLE_KEY: "service-role-test-value", VERCEL: "1", BUILT_IN_FORGE_API_URL: "", BUILT_IN_FORGE_API_KEY: "" };
const unconfigured = { SUPABASE_URL: "", SUPABASE_SERVICE_ROLE_KEY: "", VERCEL: "1", BUILT_IN_FORGE_API_URL: "", BUILT_IN_FORGE_API_KEY: "" };

describe("storage key validation", () => {
  it.each([
    "../secret.pdf",
    "private/student-documents/1/../2/x.pdf",
    "private/student-documents/1/%2e%2e/x.pdf",
    "private\\student-documents\\1\\x.pdf",
    "private/student-documents//1/x.pdf",
    "private/student-documents/1/.hidden",
    "users/1/./x",
    "other-prefix/1/x.pdf",
    "etc/passwd",
    "",
    "private/student-documents/1/x\u0000.pdf",
    "private/student-documents/1/" + "a".repeat(400),
    "private/student-documents/1/file name with spaces.pdf",
  ])("rejects unsafe key %j", async key => {
    const { assertSafeStorageKey, StorageAccessError } = await loadStorage(configured);
    expect(() => assertSafeStorageKey(key)).toThrow(StorageAccessError);
  });

  it("accepts user-scoped keys and normalises a leading slash", async () => {
    const { assertSafeStorageKey } = await loadStorage(configured);
    expect(assertSafeStorageKey("private/student-documents/12/uuid-notes.pdf")).toBe("private/student-documents/12/uuid-notes.pdf");
    expect(assertSafeStorageKey("users/12/research-exports/3/1700-a.md")).toBe("users/12/research-exports/3/1700-a.md");
    expect(assertSafeStorageKey("/users/12/x.md")).toBe("users/12/x.md");
  });

  it("only the owner may use a key", async () => {
    const { assertKeyOwnedByUser, storageKeyOwnerId, StorageAccessError } = await loadStorage(configured);
    expect(storageKeyOwnerId("private/student-documents/12/x.pdf")).toBe(12);
    expect(assertKeyOwnedByUser("private/student-documents/12/x.pdf", 12)).toBe("private/student-documents/12/x.pdf");
    expect(() => assertKeyOwnedByUser("private/student-documents/12/x.pdf", 13)).toThrow(StorageAccessError);
    expect(() => assertKeyOwnedByUser("users/120/x.md", 12)).toThrow(StorageAccessError);
  });
});

describe("private uploads", () => {
  it("never overwrites objects and never returns a public URL", async () => {
    const { storagePut } = await loadStorage(configured);
    const result = await storagePut("private/student-documents/5/doc.pdf", Buffer.from("%PDF-1.4 x"), "application/pdf");
    const [, , options] = mocks.upload.mock.calls[0] as unknown as [string, Buffer, { upsert: boolean }];
    expect(options.upsert).toBe(false);
    expect(result.key).toMatch(/^private\/student-documents\/5\/doc_[0-9a-f]{8}\.pdf$/);
    expect(result.url.startsWith("/manus-storage/")).toBe(true);
    expect(mocks.getPublicUrl).not.toHaveBeenCalled();
  });

  it("production without persistent storage fails closed (no ephemeral local-disk fallback)", async () => {
    const { storagePut, StorageUnavailableError } = await loadStorage(unconfigured);
    const key = "private/student-documents/9/should-not-exist.pdf";
    await expect(storagePut(key, Buffer.from("%PDF-1.4 x"), "application/pdf")).rejects.toBeInstanceOf(StorageUnavailableError);
    const uploads = path.resolve(process.cwd(), "uploads", "private", "student-documents", "9");
    expect(fs.existsSync(uploads)).toBe(false);
  });

  it("rejects unsafe keys before any I/O", async () => {
    const { storagePut } = await loadStorage(configured);
    await expect(storagePut("../../x.pdf", Buffer.from("x"))).rejects.toThrow();
    expect(mocks.upload).not.toHaveBeenCalled();
  });
});

describe("signed URLs", () => {
  it("are genuine, short-lived Supabase signed URLs (never getPublicUrl)", async () => {
    const { storageGetSignedUrl } = await loadStorage(configured);
    const url = await storageGetSignedUrl("private/student-documents/5/doc.pdf");
    expect(url).toContain("token=");
    expect(mocks.getPublicUrl).not.toHaveBeenCalled();
    expect(mocks.createSignedUrl).toHaveBeenCalledWith("private/student-documents/5/doc.pdf", 60);
  });

  it("clamps requested lifetimes (max 10 minutes)", async () => {
    const { storageGetSignedUrl } = await loadStorage(configured);
    await storageGetSignedUrl("users/5/x.md", 999_999);
    expect(mocks.createSignedUrl.mock.calls[0][1]).toBe(600);
    await storageGetSignedUrl("users/5/x.md", 1);
    expect(mocks.createSignedUrl.mock.calls[1][1]).toBe(10);
  });

  it("do not fall back to a public URL when signing fails; production throws instead", async () => {
    const { storageGetSignedUrl, StorageUnavailableError } = await loadStorage(configured);
    mocks.createSignedUrl.mockResolvedValueOnce({ data: null, error: { message: "boom" } });
    await expect(storageGetSignedUrl("users/5/x.md")).rejects.toBeInstanceOf(StorageUnavailableError);
    expect(mocks.getPublicUrl).not.toHaveBeenCalled();
  });

  it("refuse path traversal keys", async () => {
    const { storageGetSignedUrl } = await loadStorage(configured);
    await expect(storageGetSignedUrl("users/5/../6/x.md")).rejects.toThrow();
    expect(mocks.createSignedUrl).not.toHaveBeenCalled();
  });
});

describe("deleting objects", () => {
  it("removes the stored object when a document is deleted", async () => {
    const { storageRemove } = await loadStorage(configured);
    await storageRemove("private/student-documents/5/doc.pdf");
    expect(mocks.remove).toHaveBeenCalledWith(["private/student-documents/5/doc.pdf"]);
  });

  it("silently ignores invalid keys (never touches arbitrary objects)", async () => {
    const { storageRemove } = await loadStorage(configured);
    await storageRemove("../../other-bucket/obj");
    expect(mocks.remove).not.toHaveBeenCalled();
  });
});


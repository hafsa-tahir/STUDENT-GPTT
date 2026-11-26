import fs from "node:fs";
import path from "node:path";
import type { Express } from "express";
import { authenticateSupabaseRequest } from "./context";
import { logSecurityEvent } from "../security/errors";
import {
  assertKeyOwnedByUser,
  getLocalUploadsDir,
  storageGetSignedUrl,
  StorageAccessError,
  StorageUnavailableError,
} from "../storage";

/**
 * Authenticated storage proxy. Requires a valid session, validates that the key is user-scoped and owned by
 * the caller, rejects path traversal, and only ever redirects to a SHORT-LIVED signed URL (never public/cached).
 */
export function registerStorageProxy(app: Express) {
  app.get("/manus-storage/*", async (req, res) => {
    try {
      const user = await authenticateSupabaseRequest(req);
      if (!user) return res.status(401).json({ error: "Authentication is required." });

      const rawKey = (req.params as Record<string, string>)[0] ?? "";
      let key: string;
      try {
        key = assertKeyOwnedByUser(decodeURIComponent(rawKey), user.id);
      } catch {
        logSecurityEvent("storage_denied", { userId: user.id, path: req.path.slice(0, 120) });
        return res.status(404).json({ error: "File not found." });
      }

      res.set("Cache-Control", "private, no-store");
      const signed = await storageGetSignedUrl(key);
      if (signed.startsWith("/manus-storage/")) {
        // Development-only local file (never reachable in production). Enforce containment.
        const base = getLocalUploadsDir();
        const filePath = path.resolve(base, key);
        if (!filePath.startsWith(base + path.sep) || !fs.existsSync(filePath)) {
          return res.status(404).json({ error: "File not found." });
        }
        return res.sendFile(filePath, { dotfiles: "deny" });
      }
      return res.redirect(302, signed);
    } catch (error) {
      if (error instanceof StorageUnavailableError) return res.status(503).json({ error: error.message });
      if (error instanceof StorageAccessError) return res.status(404).json({ error: "File not found." });
      return res.status(404).json({ error: "File not found." });
    }
  });
}

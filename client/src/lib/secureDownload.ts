import { getSupabaseAccessToken } from "@/lib/supabase";

/**
 * Opens a private document through a short-lived signed URL.
 * A plain <a href="/api/..."> cannot send the Authorization header, so the session token is attached here.
 */
export async function openPrivateDocument(documentId: number): Promise<void> {
  const token = getSupabaseAccessToken();
  if (!token) throw new Error("Your session is no longer active. Please sign in again.");
  const response = await fetch(`/api/documents/${documentId}/download?format=json`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!response.ok) throw new Error("This document could not be opened.");
  const { url } = (await response.json()) as { url?: string };
  if (!url || !/^https?:\/\//i.test(url)) throw new Error("This document could not be opened.");
  window.open(url, "_blank", "noopener,noreferrer");
}


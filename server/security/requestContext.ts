import { AsyncLocalStorage } from "node:async_hooks";

/** Carries the authenticated user through an AI request so token usage can be charged without changing every call site. */
const storage = new AsyncLocalStorage<{ userId: number }>();

export function runWithUser<T>(userId: number, fn: () => T): T {
  return storage.run({ userId }, fn);
}

export function currentUserId(): number | null {
  return storage.getStore()?.userId ?? null;
}


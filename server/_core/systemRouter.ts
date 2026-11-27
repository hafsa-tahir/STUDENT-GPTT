import { z } from "zod";
import { notifyOwner } from "./notification";
import { getProviderQuotaSummary } from "../security/providerQuota";
import { adminProcedure, publicProcedure, router } from "./trpc";

export const systemRouter = router({
  health: publicProcedure
    .input(
      z.object({
        timestamp: z.number().min(0, "timestamp cannot be negative"),
      })
    )
    .query(() => ({
      ok: true,
    })),

  /** Admin only: today's (or the last N days') AI usage and cooldowns per provider/model. */
  providerQuota: adminProcedure
    .input(z.object({ days: z.number().int().min(1).max(31).default(1) }).optional())
    .query(async ({ input }) => getProviderQuotaSummary(input?.days ?? 1)),

  notifyOwner: adminProcedure
    .input(
      z.object({
        title: z.string().min(1, "title is required"),
        content: z.string().min(1, "content is required"),
      })
    )
    .mutation(async ({ input }) => {
      const delivered = await notifyOwner(input);
      return {
        success: delivered,
      } as const;
    }),
});

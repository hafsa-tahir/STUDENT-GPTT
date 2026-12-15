import { NOT_ADMIN_ERR_MSG, UNAUTHED_ERR_MSG } from '../../shared/const';
import { initTRPC, TRPCError } from "@trpc/server";
import superjson from "superjson";
import type { TrpcContext } from "./context";
import { GENERIC_ERROR_MESSAGE, isSafeUserMessage } from "../security/errors";
import { rateLimitGate, BUSY_MESSAGE, RATE_LIMIT_MESSAGE, TOKEN_BUDGET_MESSAGE } from "../security/enforce";
import { runWithUser } from "../security/requestContext";
import { checkRateLimit, getClientIp, rateLimitHeaders, type PolicyName } from "../security/rateLimit";
import { floodGuard, floodLimitPerUser } from "../security/floodGuard";

const isProd = process.env.NODE_ENV === "production" || Boolean(process.env.VERCEL);

const t = initTRPC.context<TrpcContext>().create({
  transformer: superjson,
  isDev: !isProd,
  errorFormatter({ shape, error, ctx }) {
    const requestId = ctx?.requestId;
    // Internal failures: only vetted, user-facing messages pass through; everything else is generic (no SQL/paths/stack).
    if (error.code === "INTERNAL_SERVER_ERROR") {
      const rawMessage = error.message;
      const message = !isProd || isSafeUserMessage(rawMessage) ? rawMessage : GENERIC_ERROR_MESSAGE;
      return { ...shape, message, data: { ...shape.data, stack: undefined, requestId } };
    }
    return { ...shape, data: { ...shape.data, stack: isProd ? undefined : shape.data.stack, requestId } };
  },
});

export const router = t.router;

function applyRateLimitHeaders(ctx: TrpcContext, result: Parameters<typeof rateLimitHeaders>[0]) {
  try {
    for (const [key, value] of Object.entries(rateLimitHeaders(result))) ctx.res.setHeader(key, value);
  } catch {
    // headers may already be sent in streaming scenarios
  }
}

/** General API limiter: per authenticated user, per IP for anonymous callers. */
const generalLimit = t.middleware(async ({ ctx, next }) => {
  const identity = ctx.user ? `u:${ctx.user.id}` : `ip:${getClientIp(ctx.req as any)}`;
  const policy: PolicyName = ctx.user ? "api" : "ipUnauthenticated";
  // Per-account flood check before touching the database (an account flooding from many IPs is still capped).
  if (ctx.user && !floodGuard.hit(identity, floodLimitPerUser())) {
    applyRateLimitHeaders(ctx, { allowed: false, retryAfterSec: 1, limit: floodLimitPerUser(), remaining: 0, windowName: "second" });
    throw new TRPCError({ code: "TOO_MANY_REQUESTS", message: RATE_LIMIT_MESSAGE });
  }
  const result = await checkRateLimit({ policy, identity });
  if (!result.allowed) {
    applyRateLimitHeaders(ctx, result);
    throw new TRPCError({
      code: result.reason === "backend_unavailable" ? "SERVICE_UNAVAILABLE" : "TOO_MANY_REQUESTS",
      message: RATE_LIMIT_MESSAGE,
    });
  }
  return next();
});

export const publicProcedure = t.procedure.use(generalLimit);

const requireUser = t.middleware(async opts => {
  const { ctx, next } = opts;

  if (!ctx.user) {
    // Never echo internal authentication details (token validity, provider errors) to the client.
    throw new TRPCError({ code: "UNAUTHORIZED", message: UNAUTHED_ERR_MSG });
  }

  return next({
    ctx: {
      ...ctx,
      user: ctx.user,
    },
  });
});

export const protectedProcedure = t.procedure.use(requireUser).use(generalLimit);

/** Protected procedure for expensive operations (AI generation, uploads, external lookups). */
export function limitedProcedure(policy: PolicyName) {
  return protectedProcedure.use(
    t.middleware(async ({ ctx, next }) => {
      const gate = await rateLimitGate(policy, `u:${ctx.user!.id}`, { concurrency: true });
      if (!gate.allowed) {
        applyRateLimitHeaders(ctx, gate.result);
        throw new TRPCError({
          code: gate.reason === "backend_unavailable" ? "SERVICE_UNAVAILABLE" : "TOO_MANY_REQUESTS",
          message: gate.reason === "concurrency" ? BUSY_MESSAGE : gate.reason === "token_budget" ? TOKEN_BUDGET_MESSAGE : RATE_LIMIT_MESSAGE,
        });
      }
      try {
        return await runWithUser(ctx.user!.id, () => next());
      } finally {
        await gate.release();
      }
    })
  );
}

export const adminProcedure = t.procedure.use(
  t.middleware(async opts => {
    const { ctx, next } = opts;

    if (!ctx.user || ctx.user.role !== 'admin') {
      throw new TRPCError({ code: "FORBIDDEN", message: NOT_ADMIN_ERR_MSG });
    }

    return next({
      ctx: {
        ...ctx,
        user: ctx.user,
      },
    });
  }),
).use(generalLimit);

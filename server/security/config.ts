/** Runtime configuration validation (names only; secret values are never logged). */
export function validateRuntimeEnvironment(env: NodeJS.ProcessEnv = process.env): { errors: string[]; warnings: string[] } {
  const production = env.NODE_ENV === "production" || Boolean(env.VERCEL);
  const errors: string[] = [];
  const warnings: string[] = [];
  if (!production) return { errors, warnings };

  for (const name of ["DATABASE_URL", "SUPABASE_URL", "SUPABASE_ANON_KEY", "SUPABASE_SERVICE_ROLE_KEY"]) {
    if (!env[name]) errors.push(`Required environment variable ${name} is not set (related features will fail closed).`);
  }
  if ((env.RATE_LIMIT_BACKEND ?? "").toLowerCase() === "redis" && (!env.UPSTASH_REDIS_REST_URL || !env.UPSTASH_REDIS_REST_TOKEN)) {
    warnings.push("RATE_LIMIT_BACKEND=redis but the Upstash credentials are missing: the database backend is used instead.");
  }
  if ((env.RATE_LIMIT_BACKEND ?? "").toLowerCase() === "memory") {
    warnings.push("RATE_LIMIT_BACKEND=memory is ignored in production: rate limits use the database (apply drizzle migration 0006 first; expensive endpoints answer 503 until the tables exist).");
  }
  if (!env.CRON_SECRET || env.CRON_SECRET.length < 16) {
    warnings.push("CRON_SECRET is not set (or shorter than 16 characters): the daily cleanup route is disabled and expired rate-limit rows are only removed opportunistically.");
  }
  if (!env.ALLOWED_ORIGINS) {
    warnings.push("ALLOWED_ORIGINS is not set: only the default production origin is allowed by CORS.");
  }
  if (env.DB_SSL_INSECURE_DEV === "true") {
    warnings.push("DB_SSL_INSECURE_DEV is ignored in production; TLS verification stays enabled.");
  }
  return { errors, warnings };
}


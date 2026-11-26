/** Runtime configuration validation (names only; secret values are never logged). */
export function validateRuntimeEnvironment(env: NodeJS.ProcessEnv = process.env): { errors: string[]; warnings: string[] } {
  const production = env.NODE_ENV === "production" || Boolean(env.VERCEL);
  const errors: string[] = [];
  const warnings: string[] = [];
  if (!production) return { errors, warnings };

  for (const name of ["DATABASE_URL", "SUPABASE_URL", "SUPABASE_ANON_KEY", "SUPABASE_SERVICE_ROLE_KEY"]) {
    if (!env[name]) errors.push(`Required environment variable ${name} is not set (related features will fail closed).`);
  }
  if (!env.UPSTASH_REDIS_REST_URL || !env.UPSTASH_REDIS_REST_TOKEN) {
    warnings.push("UPSTASH_REDIS_REST_URL/TOKEN are not set: rate limits fall back to per-instance memory and are NOT consistent across serverless instances.");
  }
  if (!env.ALLOWED_ORIGINS) {
    warnings.push("ALLOWED_ORIGINS is not set: only the default production origin is allowed by CORS.");
  }
  if (env.DB_SSL_INSECURE_DEV === "true") {
    warnings.push("DB_SSL_INSECURE_DEV is ignored in production; TLS verification stays enabled.");
  }
  return { errors, warnings };
}


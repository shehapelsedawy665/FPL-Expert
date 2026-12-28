/**
 * Internal API guard (Phase 1.2).
 *
 * The write endpoints on the plan are for the internal sender, not for a
 * browser. They are protected by one shared secret read from the environment
 * (`INTERNAL_API_SECRET`), sent in the `x-internal-key` header.
 *
 * Rules this module keeps:
 *   - the secret is never hardcoded and never logged;
 *   - a missing or too-short secret fails closed (503), it never means "open";
 *   - comparison is constant time;
 *   - every protected route has its own in-memory rate limiter, so a stranger
 *     cannot use the route as a brute-force oracle or a write amplifier.
 */

import * as crypto from "crypto";

export const INTERNAL_KEY_HEADER = "x-internal-key";
export const MIN_SECRET_LENGTH = 16;

/** The configured secret, or null when it is missing or too short to be safe. */
export function internalSecret(env: NodeJS.ProcessEnv = process.env): string | null {
  const value = (env.INTERNAL_API_SECRET || "").trim();
  if (value.length < MIN_SECRET_LENGTH) return null;
  return value;
}

/** Constant-time comparison; a missing header is never equal to a real secret. */
export function verifyInternalKey(headerValue: string | undefined | null, secret: string | null): boolean {
  if (!secret) return false;
  if (typeof headerValue !== "string" || headerValue.length === 0) return false;
  const a = Buffer.from(headerValue);
  const b = Buffer.from(secret);
  if (a.length !== b.length) {
    // Still compare something of the secret's length so the timing does not
    // simply report "wrong length".
    crypto.timingSafeEqual(b, b);
    return false;
  }
  return crypto.timingSafeEqual(a, b);
}

export interface RateLimitDecision {
  allowed: boolean;
  remaining: number;
  retryAfterSeconds: number;
}

export interface RateLimiter {
  (key: string): RateLimitDecision;
  reset(): void;
}

/**
 * A small fixed-window limiter. Enough for one internal sender plus a few
 * retries; it exists to stop an outside visitor hammering a protected route,
 * not to shape normal traffic.
 */
export function createRateLimiter(options: { limit: number; windowMs: number }): RateLimiter {
  const limit = Math.max(1, options.limit);
  const windowMs = Math.max(1000, options.windowMs);
  const hits = new Map<string, { count: number; resetAt: number }>();

  const limiter = ((key: string): RateLimitDecision => {
    const now = Date.now();
    const entry = hits.get(key);
    if (!entry || entry.resetAt <= now) {
      hits.set(key, { count: 1, resetAt: now + windowMs });
      return { allowed: true, remaining: limit - 1, retryAfterSeconds: 0 };
    }
    entry.count += 1;
    if (entry.count > limit) {
      return {
        allowed: false,
        remaining: 0,
        retryAfterSeconds: Math.max(1, Math.ceil((entry.resetAt - now) / 1000)),
      };
    }
    return { allowed: true, remaining: limit - entry.count, retryAfterSeconds: 0 };
  }) as RateLimiter;

  limiter.reset = () => hits.clear();
  return limiter;
}

/** One limiter per protected route, created on first use. */
const limiters = new Map<string, RateLimiter>();

export function limiterFor(route: string, limit = 30, windowMs = 60_000): RateLimiter {
  const existing = limiters.get(route);
  if (existing) return existing;
  const created = createRateLimiter({ limit, windowMs });
  limiters.set(route, created);
  return created;
}

/** Test hook: forget every limiter's state. */
export function resetRateLimiters(): void {
  for (const limiter of limiters.values()) limiter.reset();
  limiters.clear();
}

/**
 * Redact anything that looks like a connection string, a password or a host
 * before an error is logged or returned.
 */
export function redactErrorDetail(detail: string): string {
  return String(detail)
    .replace(/postgres(ql)?:\/\/[^\s"']+/gi, "[redacted-connection-string]")
    .replace(/(password|pwd|secret|token)=[^\s&"']+/gi, "$1=[redacted]")
    .replace(/\b[a-z0-9-]+(\.[a-z0-9-]+)*\.(neon\.tech|aws\.neon\.tech)\b/gi, "[redacted-host]");
}

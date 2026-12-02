import { createHash } from "node:crypto";
import { lt, sql } from "drizzle-orm";
import { config } from "../config";
import { db } from "../db/client";
import { rateLimits } from "../db/schema";

export type RateLimitResult = {
  allowed: boolean;
  limit: number;
  remaining: number;
  /** Seconds until the current window resets. */
  retryAfter: number;
};

/** Client IP as set by the platform. On Vercel x-forwarded-for is overwritten by the edge, not client-controlled. */
export function clientIp(headers: Headers): string {
  return (
    headers.get("x-real-ip")?.trim() ||
    headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
    "unknown"
  );
}

/**
 * Fixed-window counter (default one minute) in Postgres, shared by every serverless
 * instance (an in-memory Map would give each instance its own budget).
 * One atomic upsert: concurrent requests can't both see the same count.
 * Fails open: if the counter itself is unavailable we let the request
 * through rather than turning a DB blip into an API outage.
 */
export async function hitRateLimit(
  ip: string,
  scope = "ingest",
  limit = config.api.rateLimitPerMinute,
  windowSecs = 60,
): Promise<RateLimitResult> {
  const key = createHash("sha256").update(`${scope}:${ip}`).digest("hex");
  try {
    const [row] = await db
      .insert(rateLimits)
      .values({ key, windowStart: sql`to_timestamp(floor(extract(epoch from now()) / ${windowSecs}) * ${windowSecs})`, count: 1 })
      .onConflictDoUpdate({
        target: [rateLimits.key, rateLimits.windowStart],
        set: { count: sql`${rateLimits.count} + 1` },
      })
      .returning({
        count: rateLimits.count,
        resetIn: sql<number>`ceil(${windowSecs} - mod(extract(epoch from now())::numeric, ${windowSecs}))::int`,
      });

    // Opportunistic cleanup of old windows; not awaited on the hot path.
    if (Math.random() < 0.02) {
      db.delete(rateLimits)
        .where(lt(rateLimits.windowStart, sql`now() - interval '1 hour'`))
        .catch((err) => console.error("[rate-limit] cleanup failed", err));
    }

    return {
      allowed: row.count <= limit,
      limit,
      remaining: Math.max(0, limit - row.count),
      retryAfter: Math.max(1, Number(row.resetIn)),
    };
  } catch (err) {
    console.error("[rate-limit] counter unavailable, failing open", err);
    return { allowed: true, limit, remaining: limit, retryAfter: 0 };
  }
}

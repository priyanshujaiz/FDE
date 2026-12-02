// Run with: npm run test:db
import { afterAll, describe, expect, it } from "vitest";

const RUN = !!process.env.DATABASE_URL;

describe.skipIf(!RUN)("hitRateLimit (shared Postgres counter)", async () => {
  const { hitRateLimit } = await import("../../lib/api/rate-limit");
  const { db } = await import("../../lib/db/client");
  const { rateLimits } = await import("../../lib/db/schema");
  const { inArray } = await import("drizzle-orm");
  const { createHash } = await import("node:crypto");
  const scope = `itest-${crypto.randomUUID()}`;
  // Recompute exactly the keys this test creates; never touch real counters.
  const used: [string, string][] = [
    [scope, "9.9.9.9"], [`${scope}-c`, "8.8.4.4"], [`${scope}-ip`, "1.1.1.1"], [`${scope}-ip`, "1.0.0.1"],
  ];
  const keys = used.map(([s, ip]) => createHash("sha256").update(`${s}:${ip}`).digest("hex"));

  afterAll(async () => {
    await db.delete(rateLimits).where(inArray(rateLimits.key, keys));
  });

  it("allows `limit` requests per window, then blocks with a Retry-After", async () => {
    const results = [];
    for (let i = 0; i < 4; i++) results.push(await hitRateLimit("9.9.9.9", scope, 3));
    expect(results.map((r) => r.allowed)).toEqual([true, true, true, false]);
    expect(results.map((r) => r.remaining)).toEqual([2, 1, 0, 0]);
    expect(results[3].retryAfter).toBeGreaterThanOrEqual(1);
    expect(results[3].retryAfter).toBeLessThanOrEqual(60);
  });

  it("is atomic under concurrency: 20 parallel hits, exactly `limit` allowed", async () => {
    const results = await Promise.all(Array.from({ length: 20 }, () => hitRateLimit("8.8.4.4", `${scope}-c`, 5)));
    expect(results.filter((r) => r.allowed)).toHaveLength(5);
  });

  it("different IPs have separate budgets", async () => {
    await hitRateLimit("1.1.1.1", `${scope}-ip`, 1);
    expect((await hitRateLimit("1.1.1.1", `${scope}-ip`, 1)).allowed).toBe(false);
    expect((await hitRateLimit("1.0.0.1", `${scope}-ip`, 1)).allowed).toBe(true);
  });
});

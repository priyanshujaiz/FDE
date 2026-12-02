// Run with: npm run test:db
import { afterAll, describe, expect, it } from "vitest";

const RUN = !!process.env.DATABASE_URL;

describe.skipIf(!RUN)("shared LLM pace limiter", { timeout: 60_000 }, async () => {
  const { config } = await import("../../lib/config");
  const { dbPace, budgetState } = await import("../../lib/llm/pace");
  const { db } = await import("../../lib/db/client");
  const { sql } = await import("drizzle-orm");
  // A throwaway provider name so real Groq/Gemini budgets are never touched.
  const P = `itest-${crypto.randomUUID().slice(0, 8)}` as "groq";
  (config.llm.limits as Record<string, { rpm: number; tpm: number; rpd: number }>)[P] = { rpm: 3, tpm: 10_000, rpd: 1_000 };

  afterAll(async () => {
    await db.execute(sql`delete from llm_usage where provider = ${P}`);
    await db.execute(sql`delete from settings where key like ${`llm_cooldown:${P}%`}`);
  });

  it("20 concurrent reservations against RPM 3: exactly 3 succeed, the rest are rate_limited with a wait hint", async () => {
    const r = await Promise.allSettled(Array.from({ length: 20 }, () => dbPace(P, 100, 0)));
    expect(r.filter((x) => x.status === "fulfilled")).toHaveLength(3);
    const rejected = r.filter((x) => x.status === "rejected") as PromiseRejectedResult[];
    expect(rejected[0].reason).toMatchObject({ kind: "rate_limited" });
    expect(rejected[0].reason.retryAfterMs).toBeGreaterThan(0);
    expect((await budgetState(P)).available).toBe(false);
  });

  it("TPM is enforced and settle() corrects the estimate with real usage", async () => {
    const Q = `${P}-t` as "groq";
    (config.llm.limits as Record<string, { rpm: number; tpm: number; rpd: number }>)[Q] = { rpm: 100, tpm: 1_000, rpd: 1_000 };
    const t = await dbPace(Q, 900, 0);
    await expect(dbPace(Q, 200, 0)).rejects.toMatchObject({ kind: "rate_limited" }); // 900 + 200 > 1000
    await t.settle(300); // the call really used 300 tokens
    await expect(dbPace(Q, 200, 0)).resolves.toBeDefined(); // 300 + 200 <= 1000
    await db.execute(sql`delete from llm_usage where provider = ${Q}`);
  });

  it("a provider 429 with a long retry hint puts it on cooldown: no calls until it expires", async () => {
    const C = `${P}-c` as "groq";
    (config.llm.limits as Record<string, { rpm: number; tpm: number; rpd: number }>)[C] = { rpm: 100, tpm: 100_000, rpd: 1_000 };
    const t = await dbPace(C, 100, 0);
    await t.providerRejected?.(60_000); // short hint (< 2 min): just a normal rate limit
    await expect(dbPace(C, 100, 0)).resolves.toBeDefined();
    const t2 = await dbPace(C, 100, 0);
    await t2.providerRejected?.(20 * 60 * 60_000); // "retry in 20h" = daily quota gone
    await expect(dbPace(C, 100, 0)).rejects.toMatchObject({ kind: "rate_limited", message: expect.stringMatching(/cooldown/) });
    const state = await budgetState(C);
    expect(state).toMatchObject({ available: false, dailyExhausted: true, reason: "provider reported its quota exhausted" });
    expect(state.resetInMs).toBeGreaterThan(19 * 60 * 60_000);
    await db.execute(sql`delete from llm_usage where provider = ${C}`);
    await db.execute(sql`delete from settings where key = ${`llm_cooldown:${C}`}`);
  });
});

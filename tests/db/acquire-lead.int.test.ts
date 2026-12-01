// Integration test against the real Neon DB. Run with: npm run test:db
// Skipped in plain `npm test` (no DATABASE_URL loaded there).
import { afterAll, describe, expect, it } from "vitest";

const RUN = !!process.env.DATABASE_URL;

describe.skipIf(!RUN)("acquireLead (dedup + concurrency guard)", async () => {
  // Dynamic imports: the DB client throws at import time without DATABASE_URL.
  const { acquireLead } = await import("../../lib/db/leads");
  const { db } = await import("../../lib/db/client");
  const { leads } = await import("../../lib/db/schema");
  const { eq, inArray, sql } = await import("drizzle-orm");

  const tag = `itest-${crypto.randomUUID()}`;
  const created: string[] = [];
  const input = (text: string) => ({
    source: "email" as const,
    channel: "api" as const,
    rawText: `${text} [${tag}]`,
  });
  const set = (id: string, v: Partial<typeof leads.$inferInsert>) =>
    db.update(leads).set(v).where(eq(leads.id, id));

  afterAll(async () => {
    if (created.length) await db.delete(leads).where(inArray(leads.id, created));
  });

  it("new text -> process; resubmit while lease is live -> in_progress", async () => {
    const a = await acquireLead(input("hello one"));
    expect(a.action).toBe("process");
    created.push(a.lead.id);

    const b = await acquireLead(input("  HELLO   one ")); // normalizes to same hash
    expect(b.action).toBe("in_progress");
    expect(b.lead.id).toBe(a.lead.id);
  });

  it("completed lead -> duplicate, no reprocessing", async () => {
    const a = await acquireLead(input("hello two"));
    created.push(a.lead.id);
    await set(a.lead.id, { status: "AUTO_QUALIFIED", extractionOk: true, stage: "completed", processingStartedAt: null });

    const b = await acquireLead(input("hello two"));
    expect(b.action).toBe("duplicate");
    expect(b.lead.status).toBe("AUTO_QUALIFIED");
  });

  it("failed stage: 5 concurrent resubmits -> exactly one retry", async () => {
    const a = await acquireLead(input("hello three"));
    created.push(a.lead.id);
    await set(a.lead.id, { status: "NEEDS_REVIEW", extractionOk: false, stage: "failed", failedStage: "extraction", processingStartedAt: null });

    const results = await Promise.all(
      Array.from({ length: 5 }, () => acquireLead(input("hello three"))),
    );
    const actions = results.map((r) => r.action).sort();
    expect(actions.filter((x) => x === "process")).toHaveLength(1);
    expect(actions.filter((x) => x === "in_progress")).toHaveLength(4);
    const winner = results.find((r) => r.action === "process");
    expect(winner && winner.action === "process" && winner.isRetry).toBe(true);
  });

  it("stale lease (crashed worker) can be re-claimed", async () => {
    const a = await acquireLead(input("hello four"));
    created.push(a.lead.id);
    await db
      .update(leads)
      .set({ processingStartedAt: sql`now() - interval '10 minutes'` })
      .where(eq(leads.id, a.lead.id));

    const b = await acquireLead(input("hello four"));
    expect(b.action).toBe("process");
  });

  it("enrichment failure after a successful extraction is retryable (extraction_ok = true)", async () => {
    const a = await acquireLead(input("hello six"));
    created.push(a.lead.id);
    await set(a.lead.id, { status: "FAILED", extractionOk: true, stage: "failed", failedStage: "enrichment", processingStartedAt: null });

    const b = await acquireLead(input("hello six"));
    expect(b).toMatchObject({ action: "process", isRetry: true });
    expect(b.lead.leaseToken).not.toBe(a.lead.leaseToken);
  });

  it("completed NEEDS_REVIEW lead is a duplicate, not a retry", async () => {
    const a = await acquireLead(input("hello seven"));
    created.push(a.lead.id);
    await set(a.lead.id, { status: "NEEDS_REVIEW", extractionOk: true, stage: "completed", processingStartedAt: null });
    expect((await acquireLead(input("hello seven"))).action).toBe("duplicate");
  });

  it("failed lead already decided by a human is not reprocessed", async () => {
    const a = await acquireLead(input("hello five"));
    created.push(a.lead.id);
    await set(a.lead.id, { status: "APPROVED", extractionOk: false, stage: "failed", failedStage: "extraction" });

    const b = await acquireLead(input("hello five"));
    expect(b.action).toBe("duplicate");
  });
});

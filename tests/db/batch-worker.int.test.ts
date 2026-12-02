// Integration tests for the CSV worker against the real DB, with a fake
// processLead (no LLM quota). Run with: npm run test:db
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { WorkerDeps } from "../../lib/batches/worker";
import type { ProcessResult } from "../../lib/pipeline/process";

const RUN = !!process.env.DATABASE_URL;

describe.skipIf(!RUN)("batch worker", { timeout: 60_000 }, async () => {
  const { config } = await import("../../lib/config");
  const { db } = await import("../../lib/db/client");
  const { batches, batchRows, leads } = await import("../../lib/db/schema");
  const { parseCsv } = await import("../../lib/batches/parse");
  const W = await import("../../lib/batches/worker");
  const { eq, inArray, sql } = await import("drizzle-orm");

  const created: string[] = [];
  let leadId = "";
  const saved = { backoff: [...config.batch.backoffMs] };

  beforeAll(async () => {
    config.batch.backoffMs = [30, 30, 30]; // fast retries for tests
    leadId = crypto.randomUUID();
    await db.insert(leads).values({
      id: leadId, source: "email", channel: "csv", rawText: `worker test ${leadId}`, contentHash: `h-${leadId}`,
      status: "AUTO_QUALIFIED", stage: "completed",
    });
  });
  afterAll(async () => {
    config.batch.backoffMs = saved.backoff;
    if (created.length) await db.delete(batches).where(inArray(batches.id, created));
    await db.delete(leads).where(eq(leads.id, leadId));
  });

  const lead = () => ({ id: leadId, status: "AUTO_QUALIFIED" }) as ProcessResult["lead"];
  const okResult = (): ProcessResult => ({ action: "processed", lead: lead() });
  const csv = (n: number, tag = crypto.randomUUID()) =>
    "source,raw_text,external_id\n" + Array.from({ length: n }, (_, i) => `email,lead ${i} ${tag},x${i}`).join("\n");

  async function newBatch(text: string) {
    const p = parseCsv(text);
    if (!p.ok) throw new Error(p.error);
    const b = await W.createBatch("test.csv", p.rows);
    created.push(b.id);
    return b;
  }
  const deps = (process: WorkerDeps["process"], extra: Partial<WorkerDeps> = {}): WorkerDeps => ({
    process,
    paceGate: async () => ({ available: true, resetInMs: 0 }),
    sleep: (ms: number) => new Promise<void>((r) => setTimeout(r, Math.min(ms, 50))),
    ...extra,
  });
  const rowsOf = (id: string) => db.select().from(batchRows).where(eq(batchRows.batchId, id)).orderBy(batchRows.rowNumber);
  const batchOf = async (id: string) => (await db.select().from(batches).where(eq(batches.id, id)))[0];

  it("processes every row with at most 3 in flight; finishes completed; invalid/dup rows untouched", async () => {
    const tag = crypto.randomUUID();
    const b = await newBatch(csv(12, tag) + `\nsms,bad source,bad\nemail,lead 0 ${tag},dup`);
    let inFlight = 0;
    let peak = 0;
    let peakDb = 0; // rows the DATABASE says are processing (catches over-claiming)
    const r = await W.drainBatch(b.id, 30_000, deps(async () => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      const [{ n }] = await db
        .select({ n: sql<number>`count(*)::int` })
        .from(batchRows)
        .where(sql`${batchRows.batchId} = ${b.id} and ${batchRows.state} = 'processing'`);
      peakDb = Math.max(peakDb, n);
      await new Promise((res) => setTimeout(res, 40));
      inFlight--;
      return okResult();
    }));
    expect(r).toMatchObject({ drove: true, processed: 12 });
    expect(peak).toBeLessThanOrEqual(3);
    expect(peakDb).toBeLessThanOrEqual(3);
    const rows = await rowsOf(b.id);
    expect(rows.filter((x) => x.state === "done")).toHaveLength(12);
    expect(rows.find((x) => x.externalId === "bad")?.state).toBe("invalid");
    expect(rows.find((x) => x.externalId === "dup")).toMatchObject({ state: "duplicate_in_file", duplicateOfRow: 1 });
    expect((await batchOf(b.id)).status).toBe("completed_with_errors"); // because of the invalid row
  });

  it("only one driver at a time: a concurrent drain just reports", async () => {
    const b = await newBatch(csv(4));
    const slow = deps(async () => (await new Promise((r) => setTimeout(r, 150)), okResult()));
    const [a, c] = await Promise.all([W.drainBatch(b.id, 20_000, slow), W.drainBatch(b.id, 20_000, slow)]);
    expect([a.drove, c.drove].sort()).toEqual([false, true]);
    expect((await batchOf(b.id)).status).toBe("completed");
  });

  it("transient failure backs off and succeeds on the next attempt, keeping history", async () => {
    const b = await newBatch(csv(1));
    let calls = 0;
    await W.drainBatch(b.id, 20_000, deps(async () => {
      calls++;
      return calls === 1
        ? { ...okResult(), failure: { step: "extraction", transient: true, message: "LLM unavailable (groq rate_limited)" } }
        : okResult();
    }));
    const [row] = await rowsOf(b.id);
    expect(row).toMatchObject({ state: "done", attempts: 2, leadId });
    expect((row.history as { outcome: string }[]).map((h) => h.outcome)).toEqual(["retry_scheduled", "done"]);
  });

  it("gives up after 3 attempts (row failed, lead kept), then Retry failed rows re-queues only those", async () => {
    const b = await newBatch(csv(2));
    const failFirst = async (i: { rawText: string }) =>
      i.rawText.startsWith("lead 0")
        ? { ...okResult(), lead: { ...lead(), status: "NEEDS_REVIEW" }, failure: { step: "extraction" as const, transient: true, message: "LLM unavailable (gemini server_error (503))" } }
        : okResult();
    await W.drainBatch(b.id, 20_000, deps(failFirst as WorkerDeps["process"]));
    let rows = await rowsOf(b.id);
    expect(rows[0]).toMatchObject({ state: "failed", attempts: 3, leadId });
    expect(rows[0].error).toMatch(/after 3 attempts/);
    expect(rows[1].state).toBe("done");
    expect((await batchOf(b.id)).status).toBe("completed_with_errors");

    expect(await W.retryFailedRows(b.id)).toBe(1);
    expect((await batchOf(b.id)).status).toBe("processing");
    await W.drainBatch(b.id, 20_000, deps(async () => okResult()));
    rows = await rowsOf(b.id);
    expect(rows[0].state).toBe("done");
    expect((rows[0].history as { outcome: string }[]).map((h) => h.outcome)).toEqual([
      "retry_scheduled", "retry_scheduled", "failed", "manual_retry", "done",
    ]);
    expect((await batchOf(b.id)).status).toBe("completed");
  });

  it("a lead being processed elsewhere waits without burning an attempt", async () => {
    const b = await newBatch(csv(1));
    let calls = 0;
    await W.drainBatch(b.id, 20_000, deps(async () => (++calls === 1 ? { action: "in_progress", lead: lead() } : okResult()), {
      sleep: (ms: number) => new Promise<void>((r) => setTimeout(r, Math.min(ms, 6_000))),
    }));
    const [row] = await rowsOf(b.id);
    expect(row).toMatchObject({ state: "done", attempts: 1 });
  });

  it("recovers a row whose worker died (stale lease)", async () => {
    const b = await newBatch(csv(1));
    await db.update(batchRows).set({ state: "processing", attempts: 1, leaseToken: "dead-worker", lockedAt: sql`now() - interval '10 minutes'` }).where(eq(batchRows.batchId, b.id));
    await W.drainBatch(b.id, 20_000, deps(async () => okResult()));
    const [row] = await rowsOf(b.id);
    expect(row).toMatchObject({ state: "done", attempts: 2 });
  });

  it("pauses (records paused_until) when no provider has budget", async () => {
    const b = await newBatch(csv(1));
    let sleeps = 0;
    await W.drainBatch(b.id, 300, deps(async () => okResult(), {
      paceGate: async () => ({ available: false, resetInMs: 30_000 }),
      sleep: async () => void sleeps++,
    }));
    const batch = await batchOf(b.id);
    expect(batch.status).toBe("processing");
    expect(batch.pausedUntil).not.toBeNull();
    expect((await rowsOf(b.id))[0].state).toBe("pending"); // no attempt burned
    expect(sleeps).toBeGreaterThan(0);
  });

  it("active-batch limit holds under concurrent uploads (SERIALIZABLE)", async () => {
    // Close every other test batch so only this test's batches count.
    await db.update(batches).set({ status: "completed" }).where(inArray(batches.id, created));
    const results = await Promise.allSettled(Array.from({ length: 5 }, () => newBatch(csv(1))));
    const ok = results.filter((r) => r.status === "fulfilled");
    const busy = results.filter((r) => r.status === "rejected") as PromiseRejectedResult[];
    expect(ok.length).toBeLessThanOrEqual(config.batch.maxActiveBatches);
    expect(ok.length).toBeGreaterThanOrEqual(1);
    for (const r of busy) expect(r.reason).toBeInstanceOf(W.BatchBusyError);
    for (const r of ok) created.push((r as PromiseFulfilledResult<{ id: string }>).value.id);
  });

  it("a file with no valid rows is complete immediately and needs no slot", async () => {
    const b = await newBatch("source,raw_text\nsms,nope\n,missing source");
    expect(b.status).toBe("completed_with_errors");
  });
});

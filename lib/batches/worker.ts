import { and, asc, eq, sql } from "drizzle-orm";
import { config } from "../config";
import { db, sqlClient } from "../db/client";
import { batches, batchRows, leads, type Batch, type BatchRow, type Lead } from "../db/schema";
import { budgetState } from "../llm/pace";
import { processLead, type ProcessResult } from "../pipeline/process";
import type { ParsedRow } from "./parse";

/**
 * CSV batch worker (P1-P3). PostgreSQL is the source of truth; nothing here
 * relies on memory surviving between invocations.
 *
 *  - A batch is driven by ONE driver at a time (driver lease on the batch row).
 *    Drivers are next/server `after()` right after upload and the browser's
 *    tick endpoint; both call drainBatch(), whichever holds the lease works,
 *    the other just reports status. A dead driver's lease expires (60s).
 *  - Rows are claimed atomically (UPDATE ... FOR UPDATE SKIP LOCKED) with a
 *    120s row lease; every result write is conditional on that lease token,
 *    so a worker killed mid-row can't clobber a later attempt, and its row is
 *    re-claimed once the lease is stale.
 *  - Up to 3 rows run concurrently per batch; every LLM call inside goes
 *    through the shared pace limiter.
 *  - Transient failures back off (~10s/30s/90s + jitter, honouring
 *    Retry-After) for at most 3 attempts; then the row is `failed` and its
 *    lead stays NEEDS_REVIEW with the reason.
 */

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const C = config.batch;

export class BatchBusyError extends Error {}

export type WorkerDeps = {
  process: (input: Parameters<typeof processLead>[0]) => Promise<ProcessResult>;
  /** Can any provider take a call right now? Otherwise, when does budget free up? */
  paceGate: () => Promise<{ available: boolean; resetInMs: number }>;
  sleep: (ms: number) => Promise<void>;
};

async function livePaceGate() {
  const [g, m] = await Promise.all([budgetState("groq"), budgetState("gemini")]);
  return { available: g.available || m.available, resetInMs: Math.min(g.resetInMs || Infinity, m.resetInMs || Infinity) };
}

export const defaultWorkerDeps: WorkerDeps = { process: (i) => processLead(i), paceGate: livePaceGate, sleep };

// ---- Creating batches (P4 active limit) -------------------------------------

/**
 * Insert batch + rows in one SERIALIZABLE transaction. The active-batch limit
 * is "count processing batches, insert if < 2": under SERIALIZABLE two
 * concurrent uploads can't both see a free slot; the loser gets a
 * serialization failure (40001), reported as busy. A processing batch with no
 * activity for 10 minutes doesn't hold a slot.
 */
export async function createBatch(filename: string, rows: ParsedRow[]): Promise<Batch> {
  const id = crypto.randomUUID();
  const hasWork = rows.some((r) => r.state === "pending");
  const status = hasWork ? "processing" : rows.some((r) => r.state === "invalid") ? "completed_with_errors" : "completed";
  const payload = rows.map((r) => ({
    id: crypto.randomUUID(),
    row_number: r.rowNumber,
    external_id: r.externalId,
    source: r.source,
    raw_text: r.rawText,
    content_hash: r.contentHash,
    state: r.state,
    error: r.error,
    duplicate_of_row: r.duplicateOfRow,
  }));
  const staleSecs = Math.round(C.staleAfterMs / 1000);

  try {
    const [inserted] = await sqlClient.transaction(
      (tx) => [
        tx`insert into batches (id, filename, total_rows, status, finished_at)
           select ${id}, ${filename}, ${rows.length}, ${status}, ${hasWork ? null : new Date().toISOString()}
           where ${!hasWork} or (
             select count(*) from batches
             where status = 'processing' and last_activity_at > now() - make_interval(secs => ${staleSecs})
           ) < ${C.maxActiveBatches}
           returning id`,
        tx`insert into batch_rows (id, batch_id, row_number, external_id, source, raw_text, content_hash, state, error, duplicate_of_row)
           select x.id, ${id}, x.row_number, x.external_id, x.source, x.raw_text, x.content_hash, x.state, x.error, x.duplicate_of_row
           from jsonb_to_recordset(${JSON.stringify(payload)}::jsonb) as x(
             id text, row_number int, external_id text, source text, raw_text text,
             content_hash text, state text, error text, duplicate_of_row int)
           where exists (select 1 from batches where id = ${id})`,
      ],
      { isolationLevel: "Serializable" },
    );
    if ((inserted as unknown[]).length === 0) throw new BatchBusyError("busy");
  } catch (err) {
    if (err instanceof BatchBusyError || (err as { code?: string }).code === "40001") {
      throw new BatchBusyError(`Too many batches are processing right now (max ${C.maxActiveBatches}). Try again in a minute.`);
    }
    throw err;
  }
  const [batch] = await db.select().from(batches).where(eq(batches.id, id));
  return batch;
}

// ---- Driving a batch ---------------------------------------------------------

async function acquireDriver(batchId: string, token: string): Promise<boolean> {
  const leaseSecs = Math.round(C.driverLeaseMs / 1000);
  const { rows } = await db.execute(sql`
    update batches set driver_token = ${token}, driver_until = now() + make_interval(secs => ${leaseSecs}), last_activity_at = now()
    where id = ${batchId} and status = 'processing'
      and (driver_until is null or driver_until < now() or driver_token = ${token})
    returning id`);
  return rows.length > 0;
}

async function releaseDriver(batchId: string, token: string) {
  await db.execute(sql`update batches set driver_token = null, driver_until = null where id = ${batchId} and driver_token = ${token}`);
}

/** Claim up to `n` runnable rows. Stale `processing` rows (dead worker) are re-claimable. */
async function claimRows(batchId: string, n: number): Promise<BatchRow[]> {
  const leaseSecs = Math.round(C.rowLeaseMs / 1000);
  // A row whose worker died on its final attempt is not run a 4th time.
  await db.execute(sql`
    update batch_rows set state = 'failed', lease_token = null,
      error = coalesce(error, 'worker stopped during processing') || ' (no attempts left)',
      history = history || jsonb_build_array(jsonb_build_object('attempt', attempts, 'at', now(), 'outcome', 'lease_expired'))
    where batch_id = ${batchId} and state = 'processing' and attempts >= ${C.maxAttempts}
      and locked_at < now() - make_interval(secs => ${leaseSecs})`);

  // MATERIALIZED CTE, not `WHERE id IN (SELECT ... LIMIT n FOR UPDATE SKIP LOCKED)`:
  // Postgres may re-evaluate an IN-subquery, and with SKIP LOCKED each evaluation
  // can return different rows, claiming more than n. Seen live: 5 "processing"
  // rows with concurrency 3. The CTE picks the rows exactly once.
  const { rows } = await db.execute<Record<string, unknown>>(sql`
    with picked as materialized (
      select id from batch_rows
      where batch_id = ${batchId} and (
        state = 'pending'
        or (state = 'retry_wait' and next_attempt_at <= now())
        or (state = 'processing' and locked_at < now() - make_interval(secs => ${leaseSecs}))
      )
      order by row_number
      limit ${n}
      for update skip locked
    )
    update batch_rows r set state = 'processing', lease_token = gen_random_uuid()::text, locked_at = now(), attempts = r.attempts + 1
    from picked where r.id = picked.id
    returning r.id`);
  if (rows.length === 0) return [];
  return db
    .select()
    .from(batchRows)
    .where(sql`${batchRows.id} in (${sql.join(rows.map((r) => sql`${r.id as string}`), sql`, `)})`)
    .orderBy(asc(batchRows.rowNumber));
}

function backoffMs(attempt: number, retryAfterMs?: number): number {
  const base = C.backoffMs[Math.min(attempt - 1, C.backoffMs.length - 1)];
  const jitter = 0.8 + Math.random() * 0.4;
  return Math.round(Math.max(base, retryAfterMs ?? 0) * jitter);
}

/** Write a row result only if we still hold its lease. */
async function settleRow(row: BatchRow, set: Record<string, unknown>, historyEntry: Record<string, unknown>) {
  const entry = JSON.stringify({ attempt: row.attempts, at: new Date().toISOString(), ...historyEntry });
  const assignments = Object.entries(set).map(([k, v]) =>
    k === "next_attempt_at" && typeof v === "number"
      ? sql`${sql.identifier(k)} = now() + make_interval(secs => ${v / 1000})`
      : sql`${sql.identifier(k)} = ${v}`,
  );
  await db.execute(sql`
    update batch_rows set ${sql.join(assignments, sql`, `)},
      lease_token = null, locked_at = null, updated_at = now(),
      history = history || jsonb_build_array(${entry}::jsonb)
    where id = ${row.id} and lease_token = ${row.leaseToken}`);
  await db.execute(sql`update batches set last_activity_at = now() where id = ${row.batchId}`);
}

export async function processRow(row: BatchRow, deps: WorkerDeps = defaultWorkerDeps): Promise<void> {
  let result: ProcessResult | null = null;
  let thrown: string | null = null;
  try {
    result = await deps.process({
      source: row.source as Lead["source"],
      channel: "csv",
      externalId: row.externalId,
      rawText: row.rawText!,
    });
  } catch (err) {
    thrown = err instanceof Error ? err.message : String(err);
  }

  const transient = (message: string, retryAfterMs?: number, leadId?: string) => {
    if (row.attempts >= C.maxAttempts) {
      return settleRow(
        row,
        { state: "failed", error: `${message} (after ${row.attempts} attempts)`, lead_id: leadId ?? row.leadId, result_status: null },
        { outcome: "failed", error: message },
      );
    }
    const wait = backoffMs(row.attempts, retryAfterMs);
    return settleRow(
      row,
      { state: "retry_wait", error: message, next_attempt_at: wait, lead_id: leadId ?? row.leadId },
      { outcome: "retry_scheduled", error: message, retry_in_ms: wait },
    );
  };

  if (thrown !== null) return transient(`Pipeline error: ${thrown.slice(0, 200)}`);
  const r = result!;

  if (r.action === "in_progress" || r.action === "lease_lost") {
    // Someone else (API/UI/another row) is processing the same lead: wait briefly,
    // and don't burn an attempt on it.
    return settleRow(
      row,
      { state: "retry_wait", next_attempt_at: 5_000, attempts: Math.max(0, row.attempts - 1), lead_id: r.lead.id },
      { outcome: "lead_busy" },
    );
  }
  if (r.failure?.transient) return transient(r.failure.message, r.failure.retryAfterMs, r.lead.id);

  const state = r.action === "duplicate" ? "duplicate" : "done";
  return settleRow(
    row,
    { state, error: null, lead_id: r.lead.id, result_status: r.lead.status },
    { outcome: state, action: r.action, lead_status: r.lead.status },
  );
}

/** Mark the batch finished once no row can make progress any more. */
async function finalize(batchId: string): Promise<boolean> {
  const { rows } = await db.execute(sql`
    update batches set
      status = case when exists (select 1 from batch_rows where batch_id = ${batchId} and state in ('invalid', 'failed'))
                    then 'completed_with_errors' else 'completed' end,
      finished_at = now(), driver_token = null, driver_until = null, paused_until = null
    where id = ${batchId} and status = 'processing'
      and not exists (select 1 from batch_rows where batch_id = ${batchId} and state in ('pending', 'processing', 'retry_wait'))
    returning id`);
  return rows.length > 0;
}

/**
 * Work on a batch for up to `budgetMs`. Safe to call from any number of
 * places at once: only the driver-lease holder does work.
 */
export async function drainBatch(batchId: string, budgetMs: number, deps: WorkerDeps = defaultWorkerDeps) {
  const token = crypto.randomUUID();
  if (!(await acquireDriver(batchId, token))) return { drove: false, processed: 0 };
  const deadline = Date.now() + budgetMs;
  let processed = 0;
  try {
    while (Date.now() < deadline) {
      if (!(await acquireDriver(batchId, token))) break; // renew; stop if taken over

      const gate = await deps.paceGate();
      if (!gate.available) {
        const wait = Math.min(gate.resetInMs + 250, deadline - Date.now());
        await db.update(batches).set({ pausedUntil: new Date(Date.now() + gate.resetInMs) }).where(eq(batches.id, batchId));
        if (wait <= 0) break;
        await deps.sleep(wait);
        continue;
      }
      await db.update(batches).set({ pausedUntil: null }).where(and(eq(batches.id, batchId), sql`${batches.pausedUntil} is not null`));

      const claimed = await claimRows(batchId, C.concurrency);
      if (claimed.length === 0) {
        if (await finalize(batchId)) break;
        // Only rows waiting for their backoff (or held by another lease) remain.
        const [next] = await db
          .select({ at: sql<string | null>`min(${batchRows.nextAttemptAt})` })
          .from(batchRows)
          .where(and(eq(batchRows.batchId, batchId), eq(batchRows.state, "retry_wait")));
        const waitMs = next?.at ? new Date(next.at).getTime() - Date.now() : 2_000;
        const wait = Math.min(Math.max(waitMs, 250), deadline - Date.now());
        if (wait <= 0) break;
        await deps.sleep(wait);
        continue;
      }
      await Promise.all(claimed.map((row) => processRow(row, deps)));
      processed += claimed.length;
    }
    await finalize(batchId);
  } finally {
    await releaseDriver(batchId, token);
  }
  return { drove: true, processed };
}

/** Re-queue only the final `failed` rows of a batch (P7); history is kept. */
export async function retryFailedRows(batchId: string): Promise<number> {
  const staleSecs = Math.round(C.staleAfterMs / 1000);
  try {
    const [, requeued] = await sqlClient.transaction(
      (tx) => [
        tx`update batches set status = 'processing', finished_at = null, last_activity_at = now()
           where id = ${batchId}
             and exists (select 1 from batch_rows where batch_id = ${batchId} and state = 'failed')
             and (status = 'processing' or (
               select count(*) from batches
               where status = 'processing' and last_activity_at > now() - make_interval(secs => ${staleSecs})
             ) < ${C.maxActiveBatches})
           returning id`,
        tx`update batch_rows set state = 'pending', attempts = 0, next_attempt_at = null,
             history = history || jsonb_build_array(jsonb_build_object('at', now(), 'outcome', 'manual_retry'))
           where batch_id = ${batchId} and state = 'failed'
             and exists (select 1 from batches where id = ${batchId} and status = 'processing')
           returning id`,
      ],
      { isolationLevel: "Serializable" },
    );
    return (requeued as unknown[]).length;
  } catch (err) {
    if ((err as { code?: string }).code === "40001") {
      throw new BatchBusyError(`Too many batches are processing right now (max ${C.maxActiveBatches}). Try again in a minute.`);
    }
    throw err;
  }
}

// ---- Reads (progress derived from persisted row states) ----------------------

export async function getBatch(batchId: string) {
  const [batch] = await db.select().from(batches).where(eq(batches.id, batchId));
  if (!batch) return null;
  const rows = await db
    .select({
      row_number: batchRows.rowNumber,
      external_id: batchRows.externalId,
      source: batchRows.source,
      raw_text: sql<string | null>`left(${batchRows.rawText}, 200)`,
      state: batchRows.state,
      error: batchRows.error,
      attempts: batchRows.attempts,
      history: batchRows.history,
      next_attempt_at: batchRows.nextAttemptAt,
      duplicate_of_row: batchRows.duplicateOfRow,
      lead_id: batchRows.leadId,
      result_status: batchRows.resultStatus,
    })
    .from(batchRows)
    .where(eq(batchRows.batchId, batchId))
    .orderBy(asc(batchRows.rowNumber));

  const states: Record<string, number> = {};
  const results: Record<string, number> = {};
  for (const r of rows) {
    states[r.state] = (states[r.state] ?? 0) + 1;
    if (r.result_status && (r.state === "done" || r.state === "duplicate")) results[r.result_status] = (results[r.result_status] ?? 0) + 1;
  }
  return {
    batch_id: batch.id,
    filename: batch.filename,
    status: batch.status,
    total_rows: batch.totalRows,
    created_at: batch.createdAt,
    finished_at: batch.finishedAt,
    paused_until: batch.pausedUntil,
    driver_active: !!batch.driverUntil && batch.driverUntil.getTime() > Date.now(),
    counts: { states, results },
    rows,
  };
}

export async function listBatches(limit = 10) {
  const { rows } = await db.execute<{
    batch_id: string; filename: string; status: string; total_rows: number; created_at: string; finished_at: string | null; settled: number; failed: number; invalid: number;
  }>(sql`
    select b.id as batch_id, b.filename, b.status, b.total_rows, b.created_at, b.finished_at,
      count(r.id) filter (where r.state not in ('pending', 'processing', 'retry_wait'))::int as settled,
      count(r.id) filter (where r.state = 'failed')::int as failed,
      count(r.id) filter (where r.state = 'invalid')::int as invalid
    from ${batches} b left join ${batchRows} r on r.batch_id = b.id
    group by b.id
    order by b.created_at desc
    limit ${limit}`);
  return rows;
}



export const BATCH_EXPORT_COLUMNS = [
  "row_number", "external_id", "source", "state", "error", "attempts", "duplicate_of_row",
  "lead_id", "result_status", "contact_name", "email", "company_name", "intent", "confidence_score", "routing_reason", "raw_text",
] as const;

/** X3: one CSV line per batch row, joined to its lead (reviewer edits win). */
export async function exportBatchRows(batchId: string) {
  const { rows } = await db.execute<Record<(typeof BATCH_EXPORT_COLUMNS)[number], unknown>>(sql`
    select r.row_number, r.external_id, r.source, r.state, r.error, r.attempts, r.duplicate_of_row,
      r.lead_id, coalesce(l.status, r.result_status) as result_status,
      coalesce(l.extracted_edited, l.extracted)->>'contact_name' as contact_name,
      coalesce(l.extracted_edited, l.extracted)->>'email' as email,
      coalesce(l.extracted_edited, l.extracted)->>'company_name' as company_name,
      coalesce(l.extracted_edited, l.extracted)->>'intent' as intent,
      (coalesce(l.extracted_edited, l.extracted)->>'confidence_score')::float as confidence_score,
      l.routing_reason, r.raw_text
    from ${batchRows} r left join ${leads} l on l.id = r.lead_id
    where r.batch_id = ${batchId}
    order by r.row_number`);
  return rows.map((r) => BATCH_EXPORT_COLUMNS.map((c) => r[c]));
}

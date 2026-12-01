import { and, eq, inArray, isNull, lt, ne, or, sql } from "drizzle-orm";
import { config } from "../config";
import { contentHash } from "../pipeline/normalize";
import { db } from "./client";
import { logEvent } from "./events";
import { leads, type Lead } from "./schema";

export type LeadInput = {
  source: Lead["source"];
  channel: Lead["channel"];
  externalId?: string | null;
  rawText: string;
};

export type AcquireResult =
  /** Caller holds the processing lease and must run the pipeline. */
  | { action: "process"; lead: Lead; isRetry: boolean }
  /** Same lead already processed successfully: return it, no LLM call. */
  | { action: "duplicate"; lead: Lead }
  /** Another request is processing this lead right now. */
  | { action: "in_progress"; lead: Lead };

// Statuses a failed extraction may be retried from. APPROVED/REJECTED are
// final (a human or the router decided), so they are never re-processed.
const RETRYABLE = ["PROCESSING", "NEEDS_REVIEW", "FAILED"] as const;

/**
 * Dedup + concurrency guard (D2). Every step is a single SQL statement, so
 * correctness comes from Postgres row locking, not from application checks:
 *
 * 1. INSERT ... ON CONFLICT (content_hash) DO NOTHING
 *    -> new lead: the caller owns it.
 * 2. Otherwise try to claim the existing row with one conditional UPDATE:
 *    extraction not succeeded, status retryable, and no live lease.
 *    Concurrent claimers serialize on the row lock; after the first commits,
 *    the rest re-check the WHERE clause, see a fresh lease, and match nothing.
 * 3. Otherwise read it: PROCESSING -> in_progress, anything else -> duplicate.
 *
 * Timestamps use the DB clock (now()) so app/DB clock skew can't break leases.
 */
export async function acquireLead(input: LeadInput): Promise<AcquireResult> {
  const hash = contentHash(input.rawText);

  const [created] = await db
    .insert(leads)
    .values({
      id: crypto.randomUUID(),
      source: input.source,
      channel: input.channel,
      externalId: input.externalId ?? null,
      rawText: input.rawText,
      contentHash: hash,
      status: "PROCESSING",
      processingStartedAt: sql`now()`,
    })
    .onConflictDoNothing({ target: leads.contentHash })
    .returning();
  if (created) {
    await logEvent(created.id, "received", "ok", { channel: input.channel, source: input.source });
    return { action: "process", lead: created, isRetry: false };
  }

  const leaseSecs = Math.round(config.pipeline.leaseMs / 1000);
  const [claimed] = await db
    .update(leads)
    .set({ status: "PROCESSING", processingStartedAt: sql`now()` })
    .where(
      and(
        eq(leads.contentHash, hash),
        sql`${leads.extractionOk} is not true`,
        inArray(leads.status, [...RETRYABLE]),
        or(
          ne(leads.status, "PROCESSING"),
          isNull(leads.processingStartedAt),
          lt(leads.processingStartedAt, sql`now() - make_interval(secs => ${leaseSecs})`),
        ),
      ),
    )
    .returning();
  if (claimed) {
    await logEvent(claimed.id, "dedup_hit", "ok", {
      action: "retry",
      reason: "previous extraction did not succeed",
      channel: input.channel,
    });
    return { action: "process", lead: claimed, isRetry: true };
  }

  const [existing] = await db.select().from(leads).where(eq(leads.contentHash, hash));
  if (!existing) throw new Error("dedup: lead vanished between insert and select");

  const action = existing.status === "PROCESSING" ? "in_progress" : "duplicate";
  await logEvent(existing.id, "dedup_hit", "ok", { action, channel: input.channel });
  return { action, lead: existing };
}

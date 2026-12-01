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

// Never re-process a lead a human (or the router) already decided.
const RETRYABLE_STATUSES = ["PROCESSING", "NEEDS_REVIEW", "FAILED"] as const;

/**
 * Dedup + concurrency guard (D2, R5). Every step is a single SQL statement, so
 * correctness comes from Postgres row locking, not from application checks:
 *
 * 1. INSERT ... ON CONFLICT (content_hash) DO NOTHING
 *    -> new lead: the caller owns it.
 * 2. Otherwise try to claim the existing row with ONE conditional UPDATE. It
 *    matches only if the lead is retryable:
 *      - stage = 'failed' (extraction, enrichment or routing failed), or
 *      - status = PROCESSING with no/stale lease (the worker died mid-run),
 *    and its status isn't a final human/router decision. Concurrent claimers
 *    serialize on the row lock; after the first commits, the rest re-check
 *    the WHERE clause against the new lease and match nothing.
 * 3. Otherwise read it: PROCESSING -> in_progress, anything else -> duplicate.
 *
 * Claiming issues a fresh lease_token; all later pipeline writes are
 * conditional on it (see saveLeased). Timestamps use the DB clock.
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
      stage: "received",
      processingStartedAt: sql`now()`,
      leaseToken: crypto.randomUUID(),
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
    .set({ status: "PROCESSING", processingStartedAt: sql`now()`, leaseToken: crypto.randomUUID() })
    .where(
      and(
        eq(leads.contentHash, hash),
        inArray(leads.status, [...RETRYABLE_STATUSES]),
        or(
          and(ne(leads.status, "PROCESSING"), eq(leads.stage, "failed")),
          and(
            eq(leads.status, "PROCESSING"),
            or(
              isNull(leads.processingStartedAt),
              lt(leads.processingStartedAt, sql`now() - make_interval(secs => ${leaseSecs})`),
            ),
          ),
        ),
      ),
    )
    .returning();
  if (claimed) {
    await logEvent(claimed.id, "dedup_hit", "ok", {
      action: "retry",
      reason: claimed.failedStage ? `previous run failed at ${claimed.failedStage}` : "stale processing lease",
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

export class LeaseLostError extends Error {
  constructor(leadId: string) {
    super(`lease lost for lead ${leadId}: another worker re-claimed it`);
  }
}

/**
 * Pipeline write guarded by the lease token. If another worker re-claimed the
 * lead (our lease went stale), nothing is written and LeaseLostError is thrown,
 * so a slow worker can never overwrite a newer run.
 */
export async function saveLeased(
  leadId: string,
  token: string,
  values: Partial<typeof leads.$inferInsert>,
): Promise<Lead> {
  const [row] = await db
    .update(leads)
    .set(values)
    .where(and(eq(leads.id, leadId), eq(leads.leaseToken, token)))
    .returning();
  if (!row) throw new LeaseLostError(leadId);
  return row;
}

import { and, desc, eq, sql } from "drizzle-orm";
import { after } from "next/server";
import { toLeadPayload } from "../api/serialize";
import { db } from "../db/client";
import { logEvent } from "../db/events";
import { leads, webhookDeliveries, type WebhookDelivery, type WebhookEvent } from "../db/schema";
import { appUrl, buildBody, detectKind, type WebhookEnvelope } from "./format";
import { postWebhook, type SendResult } from "./send";
import { getWebhookSettings } from "./settings";

/**
 * Outbound webhook deliveries (W1-W6), outbox style:
 *  1. enqueue: insert the delivery row FIRST (unique per lead+event) so it is
 *     never lost, then
 *  2. dispatch in after(): POST, and on transient failure retry twice more
 *     (~5s, ~30s) inside the same invocation.
 * after() is NOT a durable queue: if the invocation dies, the row stays
 * `pending`; after 2 minutes it counts as stalled and can be retried by hand.
 */

const AUTO_DELAYS_MS = [5_000, 30_000];
const LEASE_SECS = 90; // > worst case of one dispatch (3 x 5s timeout + 35s backoff)
export const STALLED_AFTER_SECS = 120;

export type DispatchDeps = {
  send: (url: string, body: unknown, headers: Record<string, string>) => Promise<SendResult>;
  sleep: (ms: number) => Promise<void>;
};
const defaultDeps: DispatchDeps = { send: (u, b, h) => postWebhook(u, b, h), sleep: (ms) => new Promise<void>((r) => setTimeout(r, ms)) };

/** after() when inside a request (nesting is allowed); a plain background promise otherwise. */
export function schedule(task: () => Promise<unknown>) {
  const run = () => task().catch((e) => console.error("[webhook] background task failed", e));
  try {
    after(run);
  } catch {
    void run();
  }
}

/** Insert the delivery (or a `skipped` one when not configured). Idempotent per lead+event. */
export async function enqueueDelivery(leadId: string, event: WebhookEvent): Promise<WebhookDelivery | null> {
  const s = await getWebhookSettings();
  const reason = !s.url ? "no webhook configured" : !s.events.includes(event) ? `event ${event} is disabled in settings` : null;
  const [row] = await db
    .insert(webhookDeliveries)
    .values({ id: crypto.randomUUID(), leadId, event, status: reason ? "skipped" : "pending", lastError: reason })
    .onConflictDoNothing({ target: [webhookDeliveries.leadId, webhookDeliveries.event] })
    .returning();
  if (row && reason) await logEvent(leadId, "webhook", "skipped", { event, delivery_id: row.id, reason });
  return row ?? null;
}

/** Called by the pipeline (AUTO_QUALIFIED) and by approve (APPROVED). Never throws. */
export async function triggerWebhook(leadId: string, event: WebhookEvent): Promise<void> {
  try {
    const d = await enqueueDelivery(leadId, event);
    if (d?.status === "pending") schedule(() => dispatch(d.id));
  } catch (e) {
    console.error("[webhook] enqueue failed", { leadId, event, e });
  }
}

async function buildEnvelope(d: WebhookDelivery): Promise<WebhookEnvelope | null> {
  const [lead] = await db.select().from(leads).where(eq(leads.id, d.leadId));
  if (!lead) return null;
  return {
    event: d.event,
    delivery_id: d.id,
    occurred_at: d.createdAt.toISOString(),
    dashboard_url: appUrl(),
    lead: toLeadPayload(lead),
    ...(d.event === "lead.approved"
      ? { review: { reviewer: "anonymous", note: lead.reviewNote, reviewed_at: lead.reviewedAt?.toISOString() ?? null } }
      : {}),
  };
}

/**
 * Send one delivery under a lease (so after() and a manual retry never POST at
 * the same time). Each attempt uses the CURRENT settings URL (W4) and is
 * recorded on the delivery and in the lead's audit trail.
 */
export async function dispatch(deliveryId: string, opts: { autoRetry?: boolean } = {}, deps: DispatchDeps = defaultDeps): Promise<WebhookDelivery | null> {
  const autoRetry = opts.autoRetry ?? true;
  const token = crypto.randomUUID();
  const [d] = await db
    .update(webhookDeliveries)
    .set({ leaseToken: token, lockedAt: sql`now()`, status: "pending" })
    .where(
      sql`${webhookDeliveries.id} = ${deliveryId} and ${webhookDeliveries.status} <> 'succeeded'
          and (${webhookDeliveries.lockedAt} is null or ${webhookDeliveries.lockedAt} < now() - make_interval(secs => ${LEASE_SECS}))`,
    )
    .returning();
  if (!d) return (await db.select().from(webhookDeliveries).where(eq(webhookDeliveries.id, deliveryId)))[0] ?? null;

  const finish = async (set: Partial<typeof webhookDeliveries.$inferInsert>) => {
    const [row] = await db
      .update(webhookDeliveries)
      .set({ ...set, leaseToken: null, lockedAt: null })
      .where(and(eq(webhookDeliveries.id, d.id), eq(webhookDeliveries.leaseToken, token)))
      .returning();
    return row ?? null;
  };

  const maxAttempts = autoRetry ? 1 + AUTO_DELAYS_MS.length : 1;
  for (let i = 0; i < maxAttempts; i++) {
    const s = await getWebhookSettings();
    if (!s.url) {
      await logEvent(d.leadId, "webhook", "skipped", { event: d.event, delivery_id: d.id, reason: "no webhook configured" });
      return finish({ status: "skipped", lastError: "no webhook configured" });
    }
    const envelope = await buildEnvelope(d);
    if (!envelope) return finish({ status: "failed", lastError: "lead no longer exists" });

    const kind = detectKind(s.url);
    const res = await deps.send(s.url, buildBody(kind, envelope), { "idempotency-key": d.id, "x-lead-event": d.event });
    const n = d.attempts + i + 1;
    const entry = {
      n,
      at: new Date().toISOString(),
      url: s.url,
      kind,
      ok: res.ok,
      status_code: res.status_code,
      duration_ms: res.duration_ms,
      error: res.error,
      response_snippet: res.response_snippet,
    };
    await db
      .update(webhookDeliveries)
      .set({
        attempts: n,
        attemptLog: sql`${webhookDeliveries.attemptLog} || ${JSON.stringify([entry])}::jsonb`,
        lastStatusCode: res.status_code,
        lastError: res.ok ? null : (res.error ?? null),
        lockedAt: sql`now()`, // keep the lease fresh across backoff sleeps
      })
      .where(and(eq(webhookDeliveries.id, d.id), eq(webhookDeliveries.leaseToken, token)));
    await logEvent(
      d.leadId,
      "webhook",
      res.ok ? "ok" : "error",
      { event: d.event, delivery_id: d.id, attempt: n, url: s.url, kind, status_code: res.status_code, error: res.error, response_snippet: res.response_snippet, retryable: res.retryable },
      res.duration_ms,
    );

    if (res.ok) return finish({ status: "succeeded", deliveredAt: new Date() });
    if (!res.retryable || i === maxAttempts - 1) return finish({ status: "failed" });
    await deps.sleep(Math.min(Math.max(AUTO_DELAYS_MS[i], res.retry_after_ms ?? 0), 30_000));
  }
  return finish({ status: "failed" });
}

export class DeliveryError extends Error {
  constructor(public status: 404 | 409, message: string) {
    super(message);
  }
}

/** W6: manual retry only for failed / skipped / stalled deliveries; one immediate attempt. */
export async function retryWebhook(leadId: string, deps: DispatchDeps = defaultDeps) {
  const rows = await db
    .select({
      d: webhookDeliveries,
      stalled: sql<boolean>`${webhookDeliveries.status} = 'pending' and coalesce(${webhookDeliveries.lockedAt}, ${webhookDeliveries.createdAt}) < now() - make_interval(secs => ${STALLED_AFTER_SECS})`,
    })
    .from(webhookDeliveries)
    .where(eq(webhookDeliveries.leadId, leadId))
    .orderBy(desc(webhookDeliveries.createdAt));
  if (rows.length === 0) throw new DeliveryError(404, "This lead has no webhook delivery (only auto-qualified or approved leads are sent)");
  const retryable = rows.filter((r) => r.d.status === "failed" || r.d.status === "skipped" || r.stalled);
  if (retryable.length === 0) {
    const s = rows[0].d.status;
    throw new DeliveryError(409, s === "succeeded" ? "Already delivered successfully; it will not be sent again" : "Delivery is in progress; try again shortly");
  }
  const results = [];
  for (const r of retryable) results.push(await dispatch(r.d.id, { autoRetry: false }, deps));
  return results;
}

/** Deliveries for the drawer, with a derived `stalled` flag. */
export async function deliveriesForLead(leadId: string) {
  const rows = await db
    .select({
      d: webhookDeliveries,
      stalled: sql<boolean>`${webhookDeliveries.status} = 'pending' and coalesce(${webhookDeliveries.lockedAt}, ${webhookDeliveries.createdAt}) < now() - make_interval(secs => ${STALLED_AFTER_SECS})`,
    })
    .from(webhookDeliveries)
    .where(eq(webhookDeliveries.leadId, leadId))
    .orderBy(webhookDeliveries.createdAt);
  return rows.map(({ d, stalled }) => ({
    delivery_id: d.id,
    event: d.event,
    status: stalled ? ("stalled" as const) : d.status,
    attempts: d.attempts,
    attempt_log: d.attemptLog,
    last_status_code: d.lastStatusCode,
    last_error: d.lastError,
    created_at: d.createdAt,
    delivered_at: d.deliveredAt,
    retryable: d.status === "failed" || d.status === "skipped" || stalled,
  }));
}

/** W8: a sample payload to any valid URL; creates no lead or delivery. */
export async function sendTestEvent(url: string, deps: Pick<DispatchDeps, "send"> = defaultDeps) {
  const kind = detectKind(url);
  const envelope: WebhookEnvelope = {
    event: "lead.test",
    test: true,
    delivery_id: `test-${crypto.randomUUID()}`,
    occurred_at: new Date().toISOString(),
    dashboard_url: appUrl(),
    lead: {
      lead_id: "00000000-0000-0000-0000-000000000000",
      status: "AUTO_QUALIFIED",
      extracted: {
        contact_name: "Test Contact",
        email: "test@example.com",
        company_name: "Example Co",
        company_domain: "example.com",
        intent: "SALES",
        urgency: "MEDIUM",
        budget: "$10k",
        summary: "This is a test event from Lead Triage. No real lead was created.",
        confidence_score: 0.9,
        missing_fields: [],
      },
      enrichment: { domain_valid: true, is_free_email: false, website_live: true, website_status_code: 200, website_title: "Example Domain", enrichment_errors: [] },
      routing_reason: "Test event",
    },
  };
  const res = await deps.send(url, buildBody(kind, envelope), { "idempotency-key": envelope.delivery_id, "x-lead-event": "lead.test" });
  return { kind, ...res };
}

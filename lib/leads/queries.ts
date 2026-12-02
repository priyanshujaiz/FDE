import { and, asc, count, desc, eq, ilike, or, sql, type SQL } from "drizzle-orm";
import { db } from "../db/client";
import { leadEvents, leads, LEAD_STATUSES, type Lead } from "../db/schema";
import { SAFE_FALLBACK, NULLABLE_FIELDS, type ExtractedLead } from "../pipeline/schema";
import { deliveriesForLead } from "../webhooks/deliveries";
import { allowedActions } from "./review";

export const PAGE_SIZE = 25;
// Dashboard tabs (PS 2.4) plus FAILED for the failure chip.
export const LIST_FILTERS = ["all", "AUTO_QUALIFIED", "NEEDS_REVIEW", "APPROVED", "REJECTED", "FAILED"] as const;
export type ListFilter = (typeof LIST_FILTERS)[number];
export type ListParams = { filter: ListFilter; q: string; page: number; webhook?: "failed" };

/** Parse untrusted query params; anything invalid falls back to a safe default. */
export function parseListParams(sp: URLSearchParams): ListParams {
  const f = sp.get("status") ?? "all";
  const filter = (LIST_FILTERS as readonly string[]).includes(f) ? (f as ListFilter) : "all";
  const q = (sp.get("q") ?? "").trim().slice(0, 200);
  const page = Math.max(1, Math.min(10_000, Number.parseInt(sp.get("page") ?? "1", 10) || 1));
  const webhook = sp.get("webhook") === "failed" ? ("failed" as const) : undefined;
  return { filter, q, page, webhook };
}

// Reviewer edits win over the LLM extraction everywhere a lead is displayed.
const effective = sql`coalesce(${leads.extractedEdited}, ${leads.extracted})`;
const field = (name: string) => sql<string | null>`${effective}->>${name}`;

/** Case-insensitive search; LIKE wildcards in user input are escaped. */
function searchCondition(q: string): SQL | undefined {
  if (!q) return undefined;
  const pattern = `%${q.replace(/[\\%_]/g, (m) => `\\${m}`)}%`;
  return or(
    ilike(leads.rawText, pattern),
    ...["contact_name", "email", "company_name", "company_domain"].map(
      (f) => sql`${field(f)} ilike ${pattern}`,
    ),
  );
}

// Latest webhook delivery per lead; a pending one idle for 2+ minutes is "stalled".
const STALLED = sql`(d.status = 'pending' and coalesce(d.locked_at, d.created_at) < now() - interval '120 seconds')`;
export const webhookStatus = sql<string | null>`(
  select case when ${STALLED} then 'stalled' else d.status end
  from webhook_deliveries d where d.lead_id = ${leads.id} order by d.created_at desc limit 1)`;
const webhookFailed = sql`exists (select 1 from webhook_deliveries d where d.lead_id = ${leads.id} and (d.status = 'failed' or ${STALLED}))`;

/** The WHERE clause for a filtered view. The CSV export reuses it, so it exports exactly the view. */
export function viewCondition(p: Pick<ListParams, "filter" | "q" | "webhook">): SQL | undefined {
  return and(
    p.filter === "all" ? undefined : eq(leads.status, p.filter),
    searchCondition(p.q),
    p.webhook === "failed" ? webhookFailed : undefined,
  );
}

export async function listLeads(p: ListParams) {
  const where = viewCondition(p);
  const [rows, [{ total }], statusCounts, [{ n: webhookFailedCount }]] = await Promise.all([
    db
      .select({
        id: leads.id,
        status: leads.status,
        stage: leads.stage,
        source: leads.source,
        channel: leads.channel,
        created_at: leads.createdAt,
        reviewed_at: leads.reviewedAt,
        routing_reason: leads.routingReason,
        contact_name: field("contact_name"),
        email: field("email"),
        company_name: field("company_name"),
        company_domain: field("company_domain"),
        intent: field("intent"),
        confidence: sql<number | null>`(${effective}->>'confidence_score')::float`,
        edited: sql<boolean>`${leads.extractedEdited} is not null`,
        webhook_status: webhookStatus,
      })
      .from(leads)
      .where(where)
      .orderBy(desc(leads.createdAt), desc(leads.id))
      .limit(PAGE_SIZE)
      .offset((p.page - 1) * PAGE_SIZE),
    db.select({ total: count() }).from(leads).where(where),
    // Tab counts respect the search box, not the active tab.
    db.select({ status: leads.status, n: count() }).from(leads).where(searchCondition(p.q)).groupBy(leads.status),
    db.select({ n: count() }).from(leads).where(and(searchCondition(p.q), webhookFailed)),
  ]);

  const counts = Object.fromEntries(LEAD_STATUSES.map((s) => [s, 0])) as Record<Lead["status"], number>;
  for (const c of statusCounts) counts[c.status] = c.n;
  const all = Object.values(counts).reduce((a, b) => a + b, 0);

  return {
    rows,
    page: p.page,
    page_size: PAGE_SIZE,
    total,
    pages: Math.max(1, Math.ceil(total / PAGE_SIZE)),
    counts: { all, ...counts, webhook_failed: webhookFailedCount },
  };
}

/** Everything the drawer shows. Original extraction, edits, evidence and history stay separate. */
export async function getLeadDetail(id: string) {
  const [lead] = await db.select().from(leads).where(eq(leads.id, id));
  if (!lead) return null;
  const [events, deliveries] = await Promise.all([
    db.select().from(leadEvents).where(eq(leadEvents.leadId, id)).orderBy(asc(leadEvents.id)),
    deliveriesForLead(id),
  ]);

  const original = (lead.extracted as ExtractedLead | null) ?? null;
  const edited = (lead.extractedEdited as ExtractedLead | null) ?? null;
  const base = original ?? SAFE_FALLBACK;
  const editedFields = edited
    ? (["contact_name", "email", "company_name", "company_domain", "intent", "urgency", "budget", "summary"] as const).filter(
        (k) => edited[k] !== base[k],
      )
    : [];

  return {
    lead_id: lead.id,
    status: lead.status,
    stage: lead.stage,
    failed_stage: lead.failedStage,
    source: lead.source,
    channel: lead.channel,
    external_id: lead.externalId,
    raw_text: lead.rawText,
    created_at: lead.createdAt,
    updated_at: lead.updatedAt,
    reviewed_at: lead.reviewedAt,
    review_note: lead.reviewNote,
    extraction_ok: lead.extractionOk,
    extracted: edited ?? original,
    extracted_original: original,
    extracted_edited: edited,
    edited_fields: editedFields,
    enrichment: lead.enrichment,
    enrichment_detail: lead.enrichmentDetail,
    routing_reason: lead.routingReason,
    routing_checks: lead.routingChecks,
    recommendation: lead.recommendation,
    actions: { ...allowedActions(lead), retry_webhook: deliveries.some((d) => d.retryable) },
    webhook_deliveries: deliveries,
    events: events.map((e) => ({
      id: e.id,
      stage: e.stage,
      status: e.status,
      detail: e.detail,
      duration_ms: e.durationMs,
      created_at: e.createdAt,
    })),
  };
}

export type LeadDetail = NonNullable<Awaited<ReturnType<typeof getLeadDetail>>>;
export type LeadList = Awaited<ReturnType<typeof listLeads>>;
export { NULLABLE_FIELDS };

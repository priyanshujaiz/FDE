import { desc, sql } from "drizzle-orm";
import { db } from "../db/client";
import { leads } from "../db/schema";
import { viewCondition, webhookStatus, type ListParams } from "./queries";

export const EXPORT_LIMIT = 5_000;

export const LEAD_EXPORT_COLUMNS = [
  "lead_id", "status", "source", "channel", "external_id", "created_at",
  "contact_name", "email", "company_name", "company_domain",
  "intent", "urgency", "budget", "confidence_score", "summary", "missing_fields", "edited",
  "domain_valid", "is_free_email", "website_live", "website_status_code", "website_title",
  "routing_reason", "reviewed_at", "review_note", "webhook_status",
  "raw_text",
] as const;

const eff = sql`coalesce(${leads.extractedEdited}, ${leads.extracted})`;
const ex = (k: string) => sql<string | null>`${eff}->>${k}`;
const en = (k: string) => sql<string | null>`${leads.enrichment}->>${k}`;

/** X1: the exact dashboard view (same viewCondition), all pages, newest first, capped. */
export async function exportLeads(p: Pick<ListParams, "filter" | "q" | "webhook">) {
  const rows = await db
    .select({
      lead_id: leads.id,
      status: leads.status,
      source: leads.source,
      channel: leads.channel,
      external_id: leads.externalId,
      created_at: leads.createdAt,
      contact_name: ex("contact_name"),
      email: ex("email"),
      company_name: ex("company_name"),
      company_domain: ex("company_domain"),
      intent: ex("intent"),
      urgency: ex("urgency"),
      budget: ex("budget"),
      confidence_score: sql<number | null>`(${eff}->>'confidence_score')::float`,
      summary: ex("summary"),
      missing_fields: sql<string | null>`(select string_agg(v, '; ') from jsonb_array_elements_text(${eff}->'missing_fields') v)`,
      edited: sql<boolean>`${leads.extractedEdited} is not null`,
      domain_valid: sql<boolean | null>`(${leads.enrichment}->>'domain_valid')::boolean`,
      is_free_email: sql<boolean | null>`(${leads.enrichment}->>'is_free_email')::boolean`,
      website_live: sql<boolean | null>`(${leads.enrichment}->>'website_live')::boolean`,
      website_status_code: sql<number | null>`(${leads.enrichment}->>'website_status_code')::int`,
      website_title: en("website_title"),
      routing_reason: leads.routingReason,
      reviewed_at: leads.reviewedAt,
      review_note: leads.reviewNote,
      webhook_status: webhookStatus,
      raw_text: leads.rawText,
    })
    .from(leads)
    .where(viewCondition(p))
    .orderBy(desc(leads.createdAt), desc(leads.id))
    .limit(EXPORT_LIMIT);
  return rows.map((r) => LEAD_EXPORT_COLUMNS.map((c) => r[c]));
}

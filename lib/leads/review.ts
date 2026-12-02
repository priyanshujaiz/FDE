import { eq, sql } from "drizzle-orm";
import { z } from "zod";
import { enrich as liveEnrich, type Enrichment, type EnrichmentDetail, type EnrichmentResult } from "../enrich";
import { db } from "../db/client";
import { logEvents } from "../db/events";
import { leads, type Lead } from "../db/schema";
import { sanitizeText } from "../api/validate";
import { normalizeDomain } from "../pipeline/postprocess";
import { enrichmentEvents, processLead, type ProcessResult } from "../pipeline/process";
import { route } from "../pipeline/route";
import { triggerWebhook } from "../webhooks/deliveries";
import { INTENTS, NULLABLE_FIELDS, SAFE_FALLBACK, URGENCIES, type ExtractedLead } from "../pipeline/schema";

import { ReviewError } from "./errors";

const REVIEWER = "anonymous"; // no auth: identity cannot be verified (U5)

export { ReviewError };

export type AllowedActions = { edit: boolean; approve: boolean; reject: boolean; retry: boolean };

/**
 * U4 action matrix. The single source of truth: the API returns it with each
 * lead (the UI only renders what it gets) and every endpoint re-checks it.
 */
export function allowedActions(lead: Pick<Lead, "status" | "stage" | "extractionOk">): AllowedActions {
  if (lead.status === "NEEDS_REVIEW") {
    return {
      edit: true,
      approve: true,
      reject: true,
      retry: lead.extractionOk === false && lead.stage === "failed",
    };
  }
  if (lead.status === "FAILED") return { edit: false, approve: false, reject: true, retry: true };
  return { edit: false, approve: false, reject: false, retry: false };
}

async function loadLead(id: string): Promise<Lead> {
  const [lead] = await db.select().from(leads).where(eq(leads.id, id));
  if (!lead) throw new ReviewError(404, "not_found", "Lead not found");
  return lead;
}

const conflict = (lead: Pick<Lead, "status">, action: string) =>
  new ReviewError(409, "conflict", `Cannot ${action} a lead with status ${lead.status}`, { current_status: lead.status });

// ---- Edits (U2/U3) ---------------------------------------------------------

const EMAIL_RE = /^[a-z0-9._%+-]+@([a-z0-9-]+\.)+[a-z]{2,}$/i;
// Reviewer text is untrusted too: same NUL/surrogate cleanup as ingest, then trim + cap.
const cleanText = (max: number) => z.string().transform(sanitizeText).pipe(z.string().trim().max(max));
const optText = (max: number) =>
  cleanText(max)
    .nullable()
    .transform((v) => (v ? v : null));

export const EditSchema = z
  .object({
    contact_name: optText(200),
    email: optText(254).refine((v) => v === null || EMAIL_RE.test(v), "must be a valid email address"),
    company_name: optText(200),
    company_domain: optText(253).refine((v) => v === null || normalizeDomain(v) !== null, "must be a valid domain like acme.io"),
    intent: z.enum(INTENTS),
    urgency: z.enum(URGENCIES),
    budget: optText(100),
    summary: z.string().transform(sanitizeText).pipe(z.string().trim().min(1, "must not be empty").max(1000)),
  })
  .partial()
  .strict()
  .refine((o) => Object.keys(o).length > 0, "no fields to update");

export type EditInput = z.input<typeof EditSchema>;

export function parseEdit(body: unknown): z.output<typeof EditSchema> {
  const r = EditSchema.safeParse(body);
  if (!r.success) {
    const issue = r.error.issues[0];
    const field = issue.path.join(".") || undefined;
    throw new ReviewError(400, "invalid_edit", field ? `${field}: ${issue.message}` : issue.message, { field });
  }
  return r.data;
}

const EDITABLE = ["contact_name", "email", "company_name", "company_domain", "intent", "urgency", "budget", "summary"] as const;

export type EditDeps = { enrich: (e: Pick<ExtractedLead, "email" | "company_domain">) => Promise<EnrichmentResult> };

/**
 * Save reviewer corrections into extracted_edited (the LLM output is never
 * overwritten). If email/domain changed, enrichment re-runs live. The router
 * re-runs as a RECOMMENDATION only: status stays NEEDS_REVIEW and no webhook
 * fires until a human approves or rejects.
 */
export async function editLead(id: string, body: unknown, deps: EditDeps = { enrich: liveEnrich }) {
  const patch = parseEdit(body);
  const lead = await loadLead(id);
  if (!allowedActions(lead).edit) throw conflict(lead, "edit");

  const base: ExtractedLead = (lead.extractedEdited ?? lead.extracted ?? SAFE_FALLBACK) as ExtractedLead;
  const next: ExtractedLead = { ...base };
  if (patch.email !== undefined) next.email = patch.email?.toLowerCase() ?? null;
  if (patch.company_domain !== undefined) next.company_domain = patch.company_domain ? normalizeDomain(patch.company_domain) : null;
  for (const k of ["contact_name", "company_name", "budget", "intent", "urgency", "summary"] as const) {
    if (patch[k] !== undefined) (next as Record<string, unknown>)[k] = patch[k];
  }
  next.missing_fields = NULLABLE_FIELDS.filter((f) => next[f] == null);

  const changed = EDITABLE.filter((k) => next[k] !== base[k]);
  if (changed.length === 0) return { changed, re_enriched: false };

  let enrichment = lead.enrichment as Enrichment | null;
  let detail = lead.enrichmentDetail as EnrichmentDetail | null;
  const reEnrich = changed.includes("email") || changed.includes("company_domain");
  let er: EnrichmentResult | null = null;
  if (reEnrich) {
    er = await deps.enrich(next);
    enrichment = er.enrichment;
    detail = er.detail;
  }

  const rec = route({ rawText: lead.rawText, extractionOk: true, extracted: next, enrichment, detail });
  const recommendation = { status: rec.status, reasons: rec.reasons, checks: rec.checks, computed_at: new Date().toISOString() };

  // Conditional on status: a lead approved/rejected/retried meanwhile is not edited.
  const [saved] = await db
    .update(leads)
    .set({
      extractedEdited: next,
      ...(reEnrich ? { enrichment, enrichmentDetail: detail } : {}),
      recommendation,
    })
    .where(sql`${leads.id} = ${id} and ${leads.status} = 'NEEDS_REVIEW'`)
    .returning({ id: leads.id });
  if (!saved) throw conflict(await loadLead(id), "edit");

  const pick = (o: ExtractedLead) => Object.fromEntries(changed.map((k) => [k, o[k]]));
  await logEvents(id, [
    ...(er ? enrichmentEvents(er).map((e) => ({ ...e, detail: { ...e.detail, trigger: "review_edit" } })) : []),
    {
      stage: "review",
      status: "ok",
      detail: {
        action: "edit",
        reviewer: REVIEWER,
        changed_fields: changed,
        before: pick(base),
        after: pick(next),
        re_enriched: reEnrich,
        // The superseded evidence stays in the audit trail.
        ...(reEnrich ? { previous_enrichment: lead.enrichment } : {}),
        recommendation: rec.status,
      },
    },
  ]);
  return { changed, re_enriched: reEnrich, recommendation };
}

// ---- Approve / Reject (U4) -------------------------------------------------

type Notify = (leadId: string, event: "lead.approved") => Promise<void>;

async function decide(id: string, action: "approve" | "reject", note: string | null, notify: Notify = triggerWebhook) {
  const to = action === "approve" ? "APPROVED" : "REJECTED";
  const from = action === "approve" ? ["NEEDS_REVIEW"] : ["NEEDS_REVIEW", "FAILED"];

  // One atomic statement: the row lock means two reviewers can't both win,
  // and the CTE captures the status we moved FROM for the audit event.
  const { rows } = await db.execute<{ id: string; before: string }>(sql`
    with prev as (
      select id, status from ${leads}
      where id = ${id} and status in (${sql.join(from.map((s) => sql`${s}`), sql`, `)})
      for update
    )
    update ${leads} l
    set status = ${to}, reviewed_at = now(), review_note = ${note}, updated_at = now()
    from prev where l.id = prev.id
    returning l.id, prev.status as before`);

  if (rows.length === 0) throw conflict(await loadLead(id), action);
  await logEvents(id, [
    {
      stage: "review",
      status: "ok",
      detail: { action, reviewer: REVIEWER, before: rows[0].before, after: to, note },
    },
  ]);
  // Only an explicit human approval sends lead.approved (never an edit, U3).
  if (to === "APPROVED") await notify(id, "lead.approved");
  return { status: to, before: rows[0].before };
}

export function parseNote(body: unknown): string | null {
  if (body == null || typeof body !== "object") return null;
  const note = (body as Record<string, unknown>).note;
  if (note == null || note === "") return null;
  if (typeof note !== "string" || note.length > 500) {
    throw new ReviewError(400, "invalid_note", "note must be a string of at most 500 characters", { field: "note" });
  }
  return note.trim() || null;
}

export const approveLead = (id: string, note: string | null, notify?: Notify) => decide(id, "approve", note, notify);
export const rejectLead = (id: string, note: string | null) => decide(id, "reject", note);

// ---- Retry -----------------------------------------------------------------

/**
 * Re-runs the pipeline through processLead, i.e. through the same atomic lease
 * claim as a resubmission: same lead id, history kept, persisted stages reused.
 */
export async function retryLead(id: string): Promise<ProcessResult> {
  const lead = await loadLead(id);
  if (!allowedActions(lead).retry) throw conflict(lead, "retry");
  await logEvents(id, [{ stage: "review", status: "ok", detail: { action: "retry", reviewer: REVIEWER, before: lead.status } }]);
  return processLead({
    source: lead.source,
    channel: lead.channel,
    externalId: lead.externalId,
    rawText: lead.rawText,
  });
}

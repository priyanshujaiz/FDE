import { enrich as liveEnrich, type EnrichmentResult, type Enrichment, type EnrichmentDetail } from "../enrich";
import type { WebsiteOutcome } from "../enrich/website";
import { logEvents, type EventInput } from "../db/events";
import { acquireLead, LeaseLostError, saveLeased, type LeadInput } from "../db/leads";
import type { FailedStage, Lead } from "../db/schema";
import { dbPace } from "../llm/pace";
import { triggerWebhook } from "../webhooks/deliveries";
import { extractLead, type ExtractionResult } from "./extract";
import { defaultProviders } from "./providers";
import { hasLetters, route } from "./route";
import { SAFE_FALLBACK, type ExtractedLead } from "./schema";

export type ProcessAction =
  | "processed" // new lead, ran the pipeline
  | "retried" // existing failed / stale lead, ran the pipeline again (same id)
  | "duplicate" // already completed, returned as-is (no LLM call)
  | "in_progress" // another request holds the lease right now
  | "lease_lost"; // our lease was taken over mid-run; the newer run owns the lead

/** Why a run did not complete normally; lets the CSV worker decide to back off and retry. */
export type ProcessFailure = {
  step: FailedStage;
  /** Outage / rate limit / pipeline exception: worth retrying later. */
  transient: boolean;
  retryAfterMs?: number;
  message: string;
};

export type ProcessResult = { action: ProcessAction; lead: Lead; failure?: ProcessFailure };

export type PipelineDeps = {
  extract: (rawText: string, source: string) => Promise<ExtractionResult>;
  enrich: (e: Pick<ExtractedLead, "email" | "company_domain">) => Promise<EnrichmentResult>;
  /** Outbound webhook trigger (Phase 8). Injected so tests never POST anywhere. */
  notify: (leadId: string, event: "lead.auto_qualified") => Promise<void>;
};

// Production wiring: every LLM call goes through the shared pace limiter (P2).
const defaultDeps: PipelineDeps = {
  extract: (t, s) => extractLead(t, s, { providers: defaultProviders, now: Date.now, pace: dbPace }),
  enrich: liveEnrich,
  notify: triggerWebhook,
};

// R6: an event's status is whether the OPERATION completed ("ok"), not whether
// the answer was good. NXDOMAIN or HTTP 404 = ok; timeout / SSRF block = error.
const DNS_TECH_FAILURE = new Set(["timeout", "error"]);
const HTTP_TECH_FAILURE = new Set<WebsiteOutcome>(["timeout", "blocked", "connect_error", "tls_error", "error"]);

export function enrichmentEvents(r: EnrichmentResult): EventInput[] {
  const dns: EventInput = r.dns
    ? {
        stage: "enrichment_dns",
        status: DNS_TECH_FAILURE.has(r.dns.outcome) ? "error" : "ok",
        // A cache hit took ~0ms now; the original lookup time is kept in detail.
        durationMs: r.dns.cached ? 0 : r.dns.duration_ms,
        detail: {
          ...(r.dns.cached ? { cached: true, original_duration_ms: r.dns.duration_ms } : {}),
          domain: r.dns.domain,
          result: r.dns.outcome,
          email_dns: r.detail.email_dns,
          mx: r.dns.mx,
          has_a_record: r.dns.has_a_record,
          attempts: r.dns.attempts,
          error: r.dns.error,
        },
      }
    : { stage: "enrichment_dns", status: "skipped", detail: { reason: "no email to verify" } };

  const http: EventInput = r.website
    ? {
        stage: "enrichment_http",
        status: HTTP_TECH_FAILURE.has(r.website.outcome) ? "error" : "ok",
        durationMs: r.website.cached ? 0 : r.website.duration_ms,
        detail: {
          ...(r.website.cached ? { cached: true, original_duration_ms: r.website.duration_ms } : {}),
          domain: r.website.domain,
          result: r.website.outcome,
          live: r.website.live,
          status_code: r.website.status_code,
          title: r.website.title,
          final_url: r.website.final_url,
          hops: r.website.hops,
          error: r.website.error,
        },
      }
    : { stage: "enrichment_http", status: "skipped", detail: { reason: "no company domain to check" } };

  return [dns, http];
}

function extractionEvents(r: ExtractionResult): EventInput[] {
  const events: EventInput[] = r.attempts.map((a) => ({
    stage: "llm_attempt",
    status: a.outcome === "ok" ? "ok" : "error",
    durationMs: a.duration_ms,
    detail: {
      provider: a.provider,
      model: a.model,
      kind: a.kind,
      outcome: a.outcome,
      http_status: a.http_status,
      tokens: a.tokens,
      retry_after_ms: a.retry_after_ms,
      error: a.error,
    },
  }));
  if (r.ok) {
    events.push({ stage: "validation", status: "ok", detail: { corrections: r.corrections } });
  } else {
    events.push({
      stage: "validation",
      status: "error",
      detail: { failure_reason: r.failure_reason, fallback: "SAFE_FALLBACK" },
    });
  }
  return events;
}

/**
 * Ingest one lead end to end (R5). Never throws for pipeline problems: a
 * technical failure is persisted as status FAILED / stage failed and the
 * lease is released so a resubmission can retry it.
 *
 *   acquire (dedup + atomic lease)
 *   -> extract  -> persist (stage: extracted | failed)
 *   -> enrich   -> persist (stage: enriched)
 *   -> route    -> persist (stage: completed), release lease
 *
 * Retries keep the same lead id and audit history, and reuse results that
 * were already persisted successfully (no second LLM call for a lead whose
 * extraction worked but whose enrichment crashed).
 */
export async function processLead(input: LeadInput, deps: PipelineDeps = defaultDeps): Promise<ProcessResult> {
  const acq = await acquireLead(input);
  if (acq.action !== "process") return { action: acq.action, lead: acq.lead };
  return runPipeline(acq.lead, acq.isRetry ? "retried" : "processed", deps);
}

async function runPipeline(lead: Lead, action: ProcessAction, deps: PipelineDeps): Promise<ProcessResult> {
  const token = lead.leaseToken!;
  let current: Lead = lead;
  let step: FailedStage = "extraction";
  const save = async (values: Parameters<typeof saveLeased>[2]) => {
    current = await saveLeased(lead.id, token, values);
    return current;
  };
  const release = { processingStartedAt: null, leaseToken: null };

  try {
    // ---- 1. Extraction ---------------------------------------------------
    let extracted: ExtractedLead;
    let extractionOk: boolean;
    let extractionFailure: string | null = null;
    let extractionTransient = false;
    let extractionRetryAfterMs: number | undefined;
    let reusedExtraction = false;

    if (!hasLetters(lead.rawText)) {
      // R3: nothing to classify; don't spend LLM quota.
      extracted = { ...SAFE_FALLBACK, summary: "Not processed: input contains no alphabetic characters." };
      extractionOk = true; // not an LLM failure, so no retry should be triggered
      await logEvents(lead.id, [{ stage: "llm_attempt", status: "skipped", detail: { reason: "no alphabetic characters" } }]);
      const r = route({ rawText: lead.rawText, extractionOk, extracted, enrichment: null, detail: null });
      await logEvents(lead.id, [{ stage: "routing", status: "ok", detail: { status: r.status, rule: r.rule, reasons: r.reasons, checks: r.checks } }]);
      return {
        action,
        lead: await save({
          extracted,
          extractionOk: null,
          status: r.status,
          routingReason: r.reasons.join("; "),
          routingChecks: r.checks,
          stage: "completed",
          failedStage: null,
          ...release,
        }),
      };
    }

    if (lead.extractionOk === true && lead.extracted) {
      extracted = lead.extracted as ExtractedLead;
      extractionOk = true;
      reusedExtraction = true;
      await logEvents(lead.id, [{ stage: "llm_attempt", status: "skipped", detail: { reason: "reused extraction persisted by a previous run" } }]);
    } else {
      const r = await deps.extract(lead.rawText, lead.source);
      await logEvents(lead.id, extractionEvents(r));
      extracted = r.extracted;
      extractionOk = r.ok;
      extractionFailure = r.failure_reason ?? null;
      extractionTransient = r.transient ?? false;
      extractionRetryAfterMs = r.retry_after_ms;
      await save({
        extracted,
        extractionOk,
        // Clear anything from an earlier run: it was derived from other inputs.
        enrichment: null,
        enrichmentDetail: null,
        stage: r.ok ? "extracted" : "failed",
        failedStage: r.ok ? null : "extraction",
      });
    }

    if (!extractionOk) {
      // R5: LLM failure is a business NEEDS_REVIEW with a technical stage=failed,
      // so a resubmission retries extraction. Enrichment is skipped.
      step = "routing";
      const r = route({ rawText: lead.rawText, extractionOk, extractionFailure, extracted, enrichment: null, detail: null });
      await logEvents(lead.id, [
        { stage: "enrichment_dns", status: "skipped", detail: { reason: "extraction failed" } },
        { stage: "enrichment_http", status: "skipped", detail: { reason: "extraction failed" } },
        { stage: "routing", status: "ok", detail: { status: r.status, rule: r.rule, reasons: r.reasons, checks: r.checks } },
      ]);
      return {
        action,
        lead: await save({
          status: r.status,
          routingReason: r.reasons.join("; "),
          routingChecks: r.checks,
          stage: "failed",
          failedStage: "extraction",
          ...release,
        }),
        failure: {
          step: "extraction",
          transient: extractionTransient,
          retryAfterMs: extractionRetryAfterMs,
          message: `LLM unavailable (${extractionFailure ?? "unknown"})`,
        },
      };
    }

    // ---- 2. Enrichment ---------------------------------------------------
    step = "enrichment";
    let enrichment: Enrichment;
    let detail: EnrichmentDetail;
    if (reusedExtraction && current.enrichment && current.enrichmentDetail) {
      enrichment = current.enrichment as Enrichment;
      detail = current.enrichmentDetail as EnrichmentDetail;
      await logEvents(lead.id, [
        { stage: "enrichment_dns", status: "skipped", detail: { reason: "reused enrichment persisted by a previous run" } },
        { stage: "enrichment_http", status: "skipped", detail: { reason: "reused enrichment persisted by a previous run" } },
      ]);
    } else {
      const er = await deps.enrich(extracted);
      await logEvents(lead.id, enrichmentEvents(er));
      enrichment = er.enrichment;
      detail = er.detail;
      await save({ enrichment, enrichmentDetail: detail, stage: "enriched", failedStage: null });
    }

    // ---- 3. Routing ------------------------------------------------------
    step = "routing";
    const r = route({ rawText: lead.rawText, extractionOk, extracted, enrichment, detail });
    await logEvents(lead.id, [
      { stage: "routing", status: "ok", detail: { status: r.status, rule: r.rule, reasons: r.reasons, checks: r.checks } },
    ]);
    const finalLead = await save({
      status: r.status,
      routingReason: r.reasons.join("; "),
      routingChecks: r.checks,
      stage: "completed",
      failedStage: null,
      ...release,
    });
    // Outbound webhook (W1): the delivery row is persisted now; the POST runs
    // in the background so callers are never held up by a slow receiver.
    if (finalLead.status === "AUTO_QUALIFIED") await deps.notify(finalLead.id, "lead.auto_qualified");
    return { action, lead: finalLead };
  } catch (err) {
    if (err instanceof LeaseLostError) {
      // A newer run owns the lead now; we must not write anything to it.
      await logEvents(lead.id, [{ stage: "pipeline", status: "error", detail: { step, error: err.message, action: "abandoned run" } }]);
      console.error("[pipeline] lease lost", { leadId: lead.id, step });
      return { action: "lease_lost", lead: current };
    }
    const message = err instanceof Error ? err.message : String(err);
    console.error("[pipeline] failed", { leadId: lead.id, step, err });
    await logEvents(lead.id, [{ stage: "pipeline", status: "error", detail: { step, error: message.slice(0, 500) } }]);
    try {
      current = await save({
        status: "FAILED",
        stage: "failed",
        failedStage: step,
        routingReason: `Pipeline error during ${step}: ${message.slice(0, 300)}`,
        ...release,
      });
    } catch (saveErr) {
      // DB unreachable or lease lost: the lease simply expires and the stale-lease
      // rule lets the next submission recover the lead.
      console.error("[pipeline] could not persist failure", { leadId: lead.id, saveErr });
    }
    return { action, lead: current, failure: { step, transient: true, message: `Pipeline error during ${step}: ${message.slice(0, 200)}` } };
  }
}

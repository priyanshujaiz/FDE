import type { Enrichment } from "../enrich";
import type { Lead } from "../db/schema";
import { SAFE_FALLBACK, type ExtractedLead } from "../pipeline/schema";

/** The PS 2.1 response shape for one lead. */
export type LeadPayload = {
  lead_id: string;
  status: Lead["status"];
  extracted: ExtractedLead;
  enrichment: Enrichment;
  routing_reason: string;
};

function skippedEnrichment(lead: Lead): Enrichment {
  const why =
    lead.extractionOk === false
      ? "enrichment skipped: extraction failed"
      : lead.status === "REJECTED"
        ? "enrichment skipped: input rejected before extraction"
        : "enrichment not performed";
  return {
    domain_valid: false,
    is_free_email: false,
    website_live: false,
    website_status_code: null,
    website_title: null,
    enrichment_errors: [why],
  };
}

export function toLeadPayload(lead: Lead): LeadPayload {
  return {
    lead_id: lead.id,
    status: lead.status,
    // Reviewer edits (Phase 6) take precedence; the original stays in the trace.
    extracted: (lead.extractedEdited ?? lead.extracted ?? SAFE_FALLBACK) as ExtractedLead,
    // Always the full PS shape, even when enrichment was skipped.
    enrichment: (lead.enrichment as Enrichment | null) ?? skippedEnrichment(lead),
    routing_reason: lead.routingReason ?? "",
  };
}

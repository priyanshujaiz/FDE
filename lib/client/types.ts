// Wire types for the dashboard (JSON shapes returned by /api/leads*).

export type LeadStatus = "PROCESSING" | "AUTO_QUALIFIED" | "NEEDS_REVIEW" | "REJECTED" | "APPROVED" | "FAILED";
export type Source = "email" | "form" | "dm" | "transcript";
export type ListFilter = "all" | "AUTO_QUALIFIED" | "NEEDS_REVIEW" | "APPROVED" | "REJECTED" | "FAILED";

export type LeadRow = {
  id: string;
  status: LeadStatus;
  stage: string;
  source: Source;
  channel: "ui" | "api" | "csv";
  created_at: string;
  reviewed_at: string | null;
  routing_reason: string | null;
  contact_name: string | null;
  email: string | null;
  company_name: string | null;
  company_domain: string | null;
  intent: string | null;
  confidence: number | null;
  edited: boolean;
};

export type LeadList = {
  rows: LeadRow[];
  page: number;
  page_size: number;
  total: number;
  pages: number;
  counts: Record<"all" | LeadStatus, number>;
};

export type Extracted = {
  contact_name: string | null;
  email: string | null;
  company_name: string | null;
  company_domain: string | null;
  intent: "SALES" | "PARTNERSHIP" | "SUPPORT" | "SPAM" | "UNKNOWN";
  urgency: "HIGH" | "MEDIUM" | "LOW";
  budget: string | null;
  summary: string;
  confidence_score: number;
  missing_fields: string[];
};

export type Enrichment = {
  domain_valid: boolean;
  is_free_email: boolean;
  website_live: boolean;
  website_status_code: number | null;
  website_title: string | null;
  enrichment_errors: string[];
};

export type EnrichmentDetail = {
  email_domain: string | null;
  email_dns: "VALID" | "INVALID" | "UNKNOWN" | "NOT_CHECKED";
  dns_result: string | null;
  website_domain: string | null;
  website_outcome: string | null;
  website_final_url: string | null;
};

export type RoutingChecks = {
  has_letters: boolean;
  extraction_ok: boolean;
  intent: string;
  intent_eligible: boolean;
  confidence: number;
  confidence_ok: boolean;
  email_present: boolean;
  free_email: boolean;
  email_dns: string;
  website_live: boolean;
  website_matches_email_domain: boolean;
  identity_path: "email_mx" | "website_fallback" | null;
  identity_ok: boolean;
};

export type LeadEvent = {
  id: number;
  stage: string;
  status: "ok" | "error" | "skipped";
  detail: Record<string, unknown> | null;
  duration_ms: number | null;
  created_at: string;
};

export type Actions = { edit: boolean; approve: boolean; reject: boolean; retry: boolean };

export type LeadDetail = {
  lead_id: string;
  status: LeadStatus;
  stage: string;
  failed_stage: string | null;
  source: Source;
  channel: "ui" | "api" | "csv";
  external_id: string | null;
  raw_text: string;
  created_at: string;
  updated_at: string;
  reviewed_at: string | null;
  review_note: string | null;
  extraction_ok: boolean | null;
  extracted: Extracted | null;
  extracted_original: Extracted | null;
  extracted_edited: Extracted | null;
  edited_fields: string[];
  enrichment: Enrichment | null;
  enrichment_detail: EnrichmentDetail | null;
  routing_reason: string | null;
  routing_checks: RoutingChecks | null;
  recommendation: { status: LeadStatus; reasons: string[]; computed_at: string } | null;
  actions: Actions;
  events: LeadEvent[];
};

/** Response of POST /api/leads (the PS ingest contract + flags). */
export type IngestResponse = {
  lead_id: string;
  status: LeadStatus;
  routing_reason?: string;
  duplicate?: boolean;
  retried?: boolean;
  error?: string;
  code?: string;
  field?: string;
  retry_after?: number;
};

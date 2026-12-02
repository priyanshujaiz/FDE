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
  webhook_status: WebhookStatus | null;
};

export type WebhookStatus = "pending" | "succeeded" | "failed" | "skipped" | "stalled";

export type WebhookDeliveryView = {
  delivery_id: string;
  event: "lead.auto_qualified" | "lead.approved";
  status: WebhookStatus;
  attempts: number;
  attempt_log: { n: number; at: string; url: string; kind: string; ok: boolean; status_code: number | null; duration_ms: number; error?: string; response_snippet?: string }[];
  last_status_code: number | null;
  last_error: string | null;
  created_at: string;
  delivered_at: string | null;
  retryable: boolean;
};

export type WebhookSettingsView = {
  url: string | null;
  events: ("lead.auto_qualified" | "lead.approved")[];
  kind: "slack" | "discord" | "generic" | null;
  updated_at: string | null;
  recent_changes: { at: string; from: string | null; to: string | null; ip_hash: string | null }[];
};

export type LeadList = {
  rows: LeadRow[];
  page: number;
  page_size: number;
  total: number;
  pages: number;
  counts: Record<"all" | LeadStatus, number> & { webhook_failed: number };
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

export type Actions = { edit: boolean; approve: boolean; reject: boolean; retry: boolean; retry_webhook: boolean };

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
  webhook_deliveries: WebhookDeliveryView[];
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

// ---- CSV batches ----
export type BatchStatus = "processing" | "completed" | "completed_with_errors";
export type RowState = "pending" | "processing" | "retry_wait" | "done" | "duplicate" | "duplicate_in_file" | "invalid" | "failed";

export type BatchRowView = {
  row_number: number;
  external_id: string | null;
  source: string | null;
  raw_text: string | null;
  state: RowState;
  error: string | null;
  attempts: number;
  history: { attempt?: number; at: string; outcome: string; error?: string; retry_in_ms?: number }[];
  next_attempt_at: string | null;
  duplicate_of_row: number | null;
  lead_id: string | null;
  result_status: LeadStatus | null;
};

export type BatchView = {
  batch_id: string;
  filename: string;
  status: BatchStatus;
  total_rows: number;
  created_at: string;
  finished_at: string | null;
  paused_until: string | null;
  driver_active: boolean;
  counts: { states: Partial<Record<RowState, number>>; results: Partial<Record<LeadStatus, number>> };
  rows: BatchRowView[];
};

export type BatchSummary = {
  batch_id: string;
  filename: string;
  status: BatchStatus;
  total_rows: number;
  created_at: string;
  finished_at: string | null;
  settled: number;
  failed: number;
  invalid: number;
};

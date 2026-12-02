import {
  bigint,
  boolean,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
} from "drizzle-orm/pg-core";

// Statuses/stages are plain text columns (not Postgres enums) so adding a value
// later needs no migration. Drizzle's `enum` option types them in TypeScript only.

export const LEAD_SOURCES = ["email", "form", "dm", "transcript"] as const;
export const LEAD_CHANNELS = ["ui", "csv", "api"] as const;
export const LEAD_STATUSES = [
  "PROCESSING",
  "AUTO_QUALIFIED",
  "NEEDS_REVIEW",
  "REJECTED",
  "APPROVED",
  "FAILED",
] as const;

// Technical pipeline progress, independent of the business `status`.
// "failed" + failed_stage says where a technical failure happened.
export const PIPELINE_STAGES = ["received", "extracted", "enriched", "completed", "failed"] as const;
export const FAILED_STAGES = ["extraction", "enrichment", "routing"] as const;

export const EVENT_STAGES = [
  "received",
  "dedup_hit",
  "llm_attempt",
  "validation",
  "enrichment_dns",
  "enrichment_http",
  "routing",
  "pipeline", // technical failures / lease problems
  "review",
  "webhook",
] as const;
export const EVENT_STATUSES = ["ok", "error", "skipped"] as const;

export const leads = pgTable("leads", {
  id: text("id").primaryKey(),
  source: text("source", { enum: LEAD_SOURCES }).notNull(),
  channel: text("channel", { enum: LEAD_CHANNELS }).notNull(),
  externalId: text("external_id"),
  rawText: text("raw_text").notNull(),
  // sha256 of normalized raw_text; the unique constraint is the dedup guard (D2).
  contentHash: text("content_hash").notNull().unique(),
  status: text("status", { enum: LEAD_STATUSES }).notNull().default("PROCESSING"),
  extracted: jsonb("extracted"),
  // Reviewer edits are stored separately so the original LLM output stays auditable.
  extractedEdited: jsonb("extracted_edited"),
  // Exactly the PS `enrichment` object.
  enrichment: jsonb("enrichment"),
  // Router inputs that don't belong in the PS shape (DNS VALID/INVALID/UNKNOWN,
  // website outcome/domain). Persisted so a resumed run can re-route without re-enriching.
  enrichmentDetail: jsonb("enrichment_detail"),
  // Human-readable reasons joined; shown in UI, exports and the API response.
  routingReason: text("routing_reason"),
  // Structured pass/fail of every routing check (kept separate from the prose).
  routingChecks: jsonb("routing_checks"),
  // null = not attempted, true = LLM extraction succeeded, false = SAFE_FALLBACK.
  extractionOk: boolean("extraction_ok"),
  stage: text("stage", { enum: PIPELINE_STAGES }).notNull().default("received"),
  failedStage: text("failed_stage", { enum: FAILED_STAGES }),
  // Processing lease. Claiming sets both; every pipeline write is conditional on
  // lease_token so a worker whose lease was taken over can't overwrite the new one.
  // A PROCESSING lead with a stale lease (crashed function) may be re-claimed.
  processingStartedAt: timestamp("processing_started_at", { withTimezone: true }),
  leaseToken: text("lease_token"),
  // Human review (U4/U5). Reviewer identity is not verifiable without auth.
  reviewedAt: timestamp("reviewed_at", { withTimezone: true }),
  reviewNote: text("review_note"),
  // Router re-run on reviewer edits: ADVICE only, never changes `status` (U3).
  recommendation: jsonb("recommendation"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow().$onUpdate(() => new Date()),
}, (t) => [
  // Dashboard: newest first, optionally filtered by status.
  index("leads_created_at_idx").on(t.createdAt.desc()),
  index("leads_status_created_at_idx").on(t.status, t.createdAt.desc()),
]);

// Append-only audit trace: one row per pipeline step.
export const leadEvents = pgTable(
  "lead_events",
  {
    id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
    leadId: text("lead_id")
      .notNull()
      .references(() => leads.id, { onDelete: "cascade" }),
    stage: text("stage", { enum: EVENT_STAGES }).notNull(),
    status: text("status", { enum: EVENT_STATUSES }).notNull(),
    detail: jsonb("detail"),
    durationMs: integer("duration_ms"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("lead_events_lead_id_idx").on(t.leadId, t.id)],
);

// Fixed-window rate limit counters shared by all serverless instances (D4).
// key = sha256 of the client IP (no raw IPs stored); one row per key per window.
export const rateLimits = pgTable(
  "rate_limits",
  {
    key: text("key").notNull(),
    windowStart: timestamp("window_start", { withTimezone: true }).notNull(),
    count: integer("count").notNull().default(0),
  },
  (t) => [primaryKey({ columns: [t.key, t.windowStart] })],
);

export type Lead = typeof leads.$inferSelect;
export type NewLead = typeof leads.$inferInsert;
export type LeadEvent = typeof leadEvents.$inferSelect;
export type EventStage = (typeof EVENT_STAGES)[number];
export type EventStatus = (typeof EVENT_STATUSES)[number];
export type PipelineStage = (typeof PIPELINE_STAGES)[number];
export type FailedStage = (typeof FAILED_STAGES)[number];

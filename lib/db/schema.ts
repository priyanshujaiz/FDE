import {
  bigint,
  boolean,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  uniqueIndex,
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

// ---- Shared LLM pace limiter (P2) -------------------------------------------
// One row per provider per minute. Every LLM call (API, UI, CSV) reserves a
// request + estimated tokens here first, so all instances share one budget.
export const llmUsage = pgTable(
  "llm_usage",
  {
    provider: text("provider").notNull(),
    windowStart: timestamp("window_start", { withTimezone: true }).notNull(),
    requests: integer("requests").notNull().default(0),
    tokens: integer("tokens").notNull().default(0),
  },
  (t) => [primaryKey({ columns: [t.provider, t.windowStart] })],
);

// ---- CSV batches (Phase 7) ----------------------------------------------------
export const BATCH_STATUSES = ["processing", "completed", "completed_with_errors"] as const;
// Row states are separate from lead business statuses.
export const ROW_STATES = [
  "pending", "processing", "retry_wait", "done", "duplicate", "duplicate_in_file", "invalid", "failed",
] as const;

export const batches = pgTable(
  "batches",
  {
    id: text("id").primaryKey(),
    filename: text("filename").notNull(),
    totalRows: integer("total_rows").notNull(),
    status: text("status", { enum: BATCH_STATUSES }).notNull().default("processing"),
    // Driver lease: only one worker (after() or a browser tick) drives a batch at a
    // time, which keeps per-batch concurrency at exactly 3.
    driverToken: text("driver_token"),
    driverUntil: timestamp("driver_until", { withTimezone: true }),
    // When every provider's budget is spent, the driver records when it resumes.
    pausedUntil: timestamp("paused_until", { withTimezone: true }),
    lastActivityAt: timestamp("last_activity_at", { withTimezone: true }).notNull().defaultNow(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
  },
  (t) => [index("batches_created_at_idx").on(t.createdAt.desc()), index("batches_status_idx").on(t.status)],
);

export const batchRows = pgTable(
  "batch_rows",
  {
    id: text("id").primaryKey(),
    batchId: text("batch_id").notNull().references(() => batches.id, { onDelete: "cascade" }),
    rowNumber: integer("row_number").notNull(), // 1-based data row (header excluded)
    externalId: text("external_id"),
    source: text("source"),
    rawText: text("raw_text"),
    contentHash: text("content_hash"),
    state: text("state", { enum: ROW_STATES }).notNull(),
    error: text("error"),
    attempts: integer("attempts").notNull().default(0),
    // [{ attempt, at, outcome, error, retry_in_ms }] kept across retries.
    history: jsonb("history").notNull().default([]),
    nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }),
    leaseToken: text("lease_token"),
    lockedAt: timestamp("locked_at", { withTimezone: true }),
    duplicateOfRow: integer("duplicate_of_row"),
    leadId: text("lead_id").references(() => leads.id, { onDelete: "set null" }),
    resultStatus: text("result_status"),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow().$onUpdate(() => new Date()),
  },
  (t) => [
    uniqueIndex("batch_rows_batch_row_idx").on(t.batchId, t.rowNumber),
    index("batch_rows_claim_idx").on(t.batchId, t.state, t.nextAttemptAt),
  ],
);

export type Batch = typeof batches.$inferSelect;
export type BatchRow = typeof batchRows.$inferSelect;
export type RowState = (typeof ROW_STATES)[number];

// ---- Outbound webhook (Phase 8) ----------------------------------------------
export const settings = pgTable("settings", {
  key: text("key").primaryKey(),
  value: jsonb("value"),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

// No auth: every settings change is recorded (W7). Mitigation, not authorization.
export const settingsAudit = pgTable(
  "settings_audit",
  {
    id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
    key: text("key").notNull(),
    oldValue: jsonb("old_value"),
    newValue: jsonb("new_value"),
    ipHash: text("ip_hash"),
    at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("settings_audit_key_at_idx").on(t.key, t.at.desc())],
);

export const WEBHOOK_EVENTS = ["lead.auto_qualified", "lead.approved"] as const;
export const DELIVERY_STATUSES = ["pending", "succeeded", "failed", "skipped"] as const;

export const webhookDeliveries = pgTable(
  "webhook_deliveries",
  {
    id: text("id").primaryKey(), // also the Idempotency-Key sent to the receiver
    leadId: text("lead_id").notNull().references(() => leads.id, { onDelete: "cascade" }),
    event: text("event", { enum: WEBHOOK_EVENTS }).notNull(),
    status: text("status", { enum: DELIVERY_STATUSES }).notNull(),
    attempts: integer("attempts").notNull().default(0),
    // [{ n, at, url, status_code, duration_ms, ok, error, response_snippet }]
    attemptLog: jsonb("attempt_log").notNull().default([]),
    lastStatusCode: integer("last_status_code"),
    lastError: text("last_error"),
    // Single-sender lease so after() and a manual retry never POST concurrently.
    leaseToken: text("lease_token"),
    lockedAt: timestamp("locked_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow().$onUpdate(() => new Date()),
    deliveredAt: timestamp("delivered_at", { withTimezone: true }),
  },
  (t) => [
    // W6: at most one delivery per lead per event, enforced by the database.
    uniqueIndex("webhook_deliveries_lead_event_idx").on(t.leadId, t.event),
    index("webhook_deliveries_status_idx").on(t.status),
  ],
);

export type WebhookDelivery = typeof webhookDeliveries.$inferSelect;
export type WebhookEvent = (typeof WEBHOOK_EVENTS)[number];

// ---- Adversarial test runs (Phase 9) ------------------------------------------
// Explicit ownership of records created by scripts/adversarial.ts. Cleanup deletes
// ONLY entities registered here for a run (and re-checks each one's tag and
// creation time); it never infers ownership from text alone.
export const testRuns = pgTable(
  "test_runs",
  {
    runId: text("run_id").notNull(),
    entity: text("entity", { enum: ["lead", "batch"] }).notNull(),
    entityId: text("entity_id").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.runId, t.entity, t.entityId] })],
);

import {
  bigint,
  boolean,
  index,
  integer,
  jsonb,
  pgTable,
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

export const EVENT_STAGES = [
  "received",
  "dedup_hit",
  "llm_attempt",
  "validation",
  "enrichment_dns",
  "enrichment_http",
  "routing",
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
  enrichment: jsonb("enrichment"),
  routingReason: text("routing_reason"),
  // null = not attempted / in progress, true = LLM extraction succeeded,
  // false = fell back to SAFE_FALLBACK. Dedup re-processes leads that are not true.
  extractionOk: boolean("extraction_ok"),
  // Processing lease: set when a worker claims the lead. A PROCESSING lead with a
  // stale lease (crashed function) may be claimed again. See lib/db/leads.ts.
  processingStartedAt: timestamp("processing_started_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow().$onUpdate(() => new Date()),
});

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

export type Lead = typeof leads.$inferSelect;
export type NewLead = typeof leads.$inferInsert;
export type LeadEvent = typeof leadEvents.$inferSelect;
export type EventStage = (typeof EVENT_STAGES)[number];
export type EventStatus = (typeof EVENT_STATUSES)[number];

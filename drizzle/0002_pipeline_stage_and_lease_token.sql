ALTER TABLE "leads" ADD COLUMN "enrichment_detail" jsonb;--> statement-breakpoint
ALTER TABLE "leads" ADD COLUMN "routing_checks" jsonb;--> statement-breakpoint
ALTER TABLE "leads" ADD COLUMN "stage" text DEFAULT 'received' NOT NULL;--> statement-breakpoint
ALTER TABLE "leads" ADD COLUMN "failed_stage" text;--> statement-breakpoint
ALTER TABLE "leads" ADD COLUMN "lease_token" text;
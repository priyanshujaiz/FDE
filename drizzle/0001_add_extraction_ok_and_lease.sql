ALTER TABLE "leads" ADD COLUMN "extraction_ok" boolean;--> statement-breakpoint
ALTER TABLE "leads" ADD COLUMN "processing_started_at" timestamp with time zone;
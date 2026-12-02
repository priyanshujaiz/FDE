CREATE TABLE "test_runs" (
	"run_id" text NOT NULL,
	"entity" text NOT NULL,
	"entity_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "test_runs_run_id_entity_entity_id_pk" PRIMARY KEY("run_id","entity","entity_id")
);

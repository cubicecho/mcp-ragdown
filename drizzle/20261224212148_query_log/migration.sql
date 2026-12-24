CREATE TABLE "query_log" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"kind" text NOT NULL,
	"at" timestamp with time zone NOT NULL,
	"scope" text NOT NULL,
	"endpoint" text,
	"query" text,
	"filters" jsonb,
	"hits" jsonb,
	"ms" double precision,
	"hook" jsonb,
	"path" text,
	CONSTRAINT "ck_query_log_kind" CHECK (("kind" = 'search' and num_nulls("endpoint", "query", "hits", "ms") = 0 and "path" is null)
        or ("kind" = 'read' and "path" is not null and num_nonnulls("endpoint", "query", "filters", "hits", "ms", "hook") = 0))
);
--> statement-breakpoint
CREATE INDEX "idx_query_log_at_id" ON "query_log" ("at","id");
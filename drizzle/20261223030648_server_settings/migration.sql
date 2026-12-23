CREATE TABLE "server_settings" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"singleton" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"embedder" text,
	"watch" boolean,
	"root_mcp" boolean,
	"text_limit" bigint,
	"max_per_document" bigint,
	"follow_links" bigint,
	"query_log" boolean,
	"lan_advertise" boolean,
	"public_url" text,
	"hook_top_k" bigint,
	"hook_min_score" double precision,
	"hook_min_ratio" double precision,
	"hook_max_chars" bigint,
	CONSTRAINT "ck_server_settings_singleton" CHECK ("singleton")
);
--> statement-breakpoint
CREATE UNIQUE INDEX "uq_server_settings_singleton" ON "server_settings" ("singleton");
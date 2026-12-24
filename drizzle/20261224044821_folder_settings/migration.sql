CREATE TABLE "completed_imports" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"name" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "folder_settings" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"name" text NOT NULL,
	"title" text,
	"mcp" boolean DEFAULT false NOT NULL,
	"created_by" text,
	"hook_top_k" bigint,
	"hook_min_score" double precision,
	"hook_min_ratio" double precision,
	"hook_max_chars" bigint
);
--> statement-breakpoint
CREATE UNIQUE INDEX "uq_completed_imports_name" ON "completed_imports" ("name");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_folder_settings_name" ON "folder_settings" ("name");
import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  doublePrecision,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

/**
 * The server settings saved from the web UI, in one row. A null column is a setting nobody saved,
 * so its environment variable applies. The unique `singleton`, which can only be true, keeps a
 * second row out.
 */
export const serverSettings = pgTable(
  "server_settings",
  {
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    singleton: boolean("singleton").notNull().default(true),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    embedder: text("embedder"),
    watch: boolean("watch"),
    rootMcp: boolean("root_mcp"),
    /** Characters per hit. */
    textLimit: bigint("text_limit", { mode: "number" }),
    maxPerDocument: bigint("max_per_document", { mode: "number" }),
    followLinks: bigint("follow_links", { mode: "number" }),
    queryLog: boolean("query_log"),
    lanAdvertise: boolean("lan_advertise"),
    publicUrl: text("public_url"),
    hookTopK: bigint("hook_top_k", { mode: "number" }),
    /** Cosine similarity, on the embedder's own scale. */
    hookMinScore: doublePrecision("hook_min_score"),
    /** 0 to 1, a share of the best hit's similarity. */
    hookMinRatio: doublePrecision("hook_min_ratio"),
    hookMaxChars: bigint("hook_max_chars", { mode: "number" }),
  },
  (table) => [
    uniqueIndex("uq_server_settings_singleton").on(table.singleton),
    check("ck_server_settings_singleton", sql`${table.singleton}`),
  ],
);

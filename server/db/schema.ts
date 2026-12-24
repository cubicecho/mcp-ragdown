import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  doublePrecision,
  index,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import type { SearchRecord } from "../usage/query-log.ts";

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

/**
 * The query log: a row for each search and each read. A row's kind says which columns it has. No
 * column holds a document's text.
 */
export const queryLog = pgTable(
  "query_log",
  {
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    kind: text("kind").$type<"search" | "read">().notNull(),
    /** When it was asked, to the millisecond. */
    at: timestamp("at", { withTimezone: true }).notNull(),
    /** The endpoint's directory relative to the docs dir; `*` for the root endpoint. */
    scope: text("scope").notNull(),
    endpoint: text("endpoint").$type<SearchRecord["endpoint"]>(),
    query: text("query"),
    /** Null for a search without filters. */
    filters: jsonb("filters").$type<NonNullable<SearchRecord["filters"]>>(),
    hits: jsonb("hits").$type<SearchRecord["hits"]>(),
    /** How long the search took, in milliseconds. */
    ms: doublePrecision("ms"),
    /** What the hook's gates did; null for a search that was not a hook call. */
    hook: jsonb("hook").$type<NonNullable<SearchRecord["hook"]>>(),
    /** The document read, relative to the docs dir. */
    path: text("path"),
  },
  (table) => [
    index("idx_query_log_at_id").on(table.at, table.id),
    check(
      "ck_query_log_kind",
      sql`(${table.kind} = 'search' and num_nulls(${table.endpoint}, ${table.query}, ${table.hits}, ${table.ms}) = 0 and ${table.path} is null)
        or (${table.kind} = 'read' and ${table.path} is not null and num_nonnulls(${table.endpoint}, ${table.query}, ${table.filters}, ${table.hits}, ${table.ms}, ${table.hook}) = 0)`,
    ),
  ],
);

/** The one-time imports of files an older version kept that this database has had. */
export const dataImports = pgTable(
  "data_imports",
  {
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    name: text("name").notNull(),
    at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [uniqueIndex("uq_data_imports_name").on(table.name)],
);

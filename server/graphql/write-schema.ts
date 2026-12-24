import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { drizzle } from "drizzle-orm/pglite";
import { lexicographicSortSchema, printSchema } from "graphql";
import { relations } from "../db/relations.ts";
import { createSchema } from "./schema.ts";

/** Where the web UI's codegen reads the schema. */
const SCHEMA_FILE = join(import.meta.dirname, "../../web/src/__generated__/schema.graphql");

// Printing needs the tables, not a database.
const schema = createSchema(drizzle.mock({ relations }));
await mkdir(dirname(SCHEMA_FILE), { recursive: true });
await writeFile(SCHEMA_FILE, `${printSchema(lexicographicSortSchema(schema))}\n`);

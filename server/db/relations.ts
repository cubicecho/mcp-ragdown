import { defineRelations } from "drizzle-orm";
import * as schema from "./schema.ts";

/** The tables as Drizzle's relational queries know them, which the GraphQL schema is generated from. */
export const relations = defineRelations(schema);

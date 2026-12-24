import { defineConfig } from "drizzle-kit";

/** drizzle-kit's settings: `npm run db:generate` writes a migration, `npm run db:migrate` applies them. */
export default defineConfig({
  out: "./drizzle",
  schema: "./server/db/schema.ts",
  dialect: "postgresql",
  dbCredentials: { url: process.env.DATABASE_URL ?? "" },
});

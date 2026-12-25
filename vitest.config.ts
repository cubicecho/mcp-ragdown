import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    // graphql ships two builds, and Vitest would load both. Its types only match their own build's.
    alias: { graphql: fileURLToPath(import.meta.resolve("graphql")) },
  },
  test: {
    include: ["tests/**/*.test.ts"],
    globalSetup: ["tests/global-setup.ts"],
    // LanceDB and the hash embedder are fast, but a sync touches the disk several times.
    testTimeout: 20_000,
    // Measures the server's code (server/) only.
    coverage: {
      provider: "v8",
      include: ["server/**/*.ts"],
      // json-summary and json are what CI's PR comment reads.
      reporter: ["text-summary", "json-summary", "json"],
      reportOnFailure: true,
    },
  },
});

import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["server/**/*.test.ts"],
    // LanceDB and the hash embedder are fast, but a sync touches the disk several times.
    testTimeout: 20_000,
    // Measures the server's code (server/) only, without the tests and their helpers.
    coverage: {
      provider: "v8",
      include: ["server/**/*.ts"],
      exclude: ["server/**/*.test.ts", "server/shared/testing.ts"],
      // json-summary and json are what CI's PR comment reads.
      reporter: ["text-summary", "json-summary", "json"],
      reportOnFailure: true,
    },
  },
});

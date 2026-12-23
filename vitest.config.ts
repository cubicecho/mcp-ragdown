import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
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

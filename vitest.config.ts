import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["src/**/*.test.ts"],
    // LanceDB and the hash embedder are fast, but a sync touches the disk several times.
    testTimeout: 20_000,
    // The server only: the web UI has no tests, and counting it would drown the number.
    coverage: {
      provider: "v8",
      include: ["src/**/*.ts"],
      exclude: ["src/**/*.test.ts"],
      // json-summary and json are what CI's PR comment reads.
      reporter: ["text-summary", "json-summary", "json"],
      reportOnFailure: true,
    },
  },
});

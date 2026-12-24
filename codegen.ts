import type { CodegenConfig } from "@graphql-codegen/cli";

/** Types for the web UI's GraphQL documents, from the schema `server/graphql/write-schema.ts` prints. */
const config: CodegenConfig = {
  schema: "web/src/__generated__/schema.graphql",
  documents: ["web/src/**/*.{ts,tsx}", "!web/src/__generated__/**"],
  generates: {
    "web/src/__generated__/": {
      preset: "client",
      presetConfig: { fragmentMasking: false },
      config: {
        documentMode: "string",
        useTypeImports: true,
        scalars: { DateTime: "string", UUID: "string" },
      },
    },
  },
};

export default config;

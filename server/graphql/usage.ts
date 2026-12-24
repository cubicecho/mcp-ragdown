import { extendSchema, type GraphQLSchema, parse } from "graphql";
import { summarize } from "../usage/usage-summary.ts";
import type { Context } from "./context.ts";
import { fieldOf } from "./field-of.ts";

const USAGE_SDL = parse(`
  "A query nothing answered well: its best hit was under the minimum score, or it had none."
  type UsageGap {
    query: String!
    "What searched: ragdown_recall, ragdown_context, or /api/search for the web UI."
    endpoint: String!
    "The folder or subfolder searched. * is every folder with MCP on."
    scope: String!
    "The best hit's similarity the last time it was asked. Null when nothing came back."
    best: Float
    "How often it was asked."
    count: Int!
    "When it was last asked."
    last: DateTime!
  }

  "What the hook did with the prompts it was called for."
  type HookUsage {
    "Calls that searched."
    calls: Int!
    "Calls that added anything to the prompt."
    injected: Int!
    "Sections added per call that searched, on average."
    chunksPerCall: Float!
    "Calls that did not search: the prompt was too short, or a command."
    skipped: Int!
  }

  "The documents agents read."
  type ReadUsage {
    total: Int!
    "Reads of a document that a search had shown in the minutes before."
    afterSearch: Int!
  }

  "A document agents read."
  type DocumentUsage {
    path: String!
    reads: Int!
    "How many searches showed it."
    returned: Int!
  }

  "What the query log says about search."
  type Usage {
    "Whether searches and reads are being logged."
    enabled: Boolean!
    "When the oldest record was made. Null for an empty log."
    since: DateTime
    searches: Int!
    "The most asked first."
    gaps: [UsageGap!]!
    hook: HookUsage!
    reads: ReadUsage!
    "The most read first."
    documents: [DocumentUsage!]!
  }

  extend type Query {
    "The query log summed up. It has what was logged a moment ago, which queryLogs may not have yet."
    usage: Usage!
  }

  extend type Mutation {
    "Deletes every record of the query log, on a read-only server too. It keeps logging if it is on."
    clearQueryLog: Usage!
  }
`);

/**
 * Adds the `usage` query and the `clearQueryLog` mutation.
 *
 * @param schema - The schema so far.
 * @returns The schema with them.
 */
export function applyUsageExtension(schema: GraphQLSchema): GraphQLSchema {
  const extended = extendSchema(schema, USAGE_SDL);
  fieldOf(extended, "Query", "usage").resolve = (_parent, _args, context) =>
    readUsage(context as Context);
  fieldOf(extended, "Mutation", "clearQueryLog").resolve = async (_parent, _args, context) => {
    const { ready } = context as Context;
    await (await ready).queryLog.clear();
    return readUsage(context as Context);
  };
  return extended;
}

/**
 * Sums the query log up.
 *
 * @param context - The request's context.
 * @returns The summary, and whether the log is on.
 */
async function readUsage({ ready, config }: Context) {
  const records = await (await ready).queryLog.records();
  const { since, searches, gaps, hook, reads, documents } = summarize(
    records,
    config.hook.minScore,
  );
  return {
    enabled: config.queryLog,
    since: since === null ? null : new Date(since),
    searches,
    gaps: gaps.map((gap) => ({ ...gap, last: new Date(gap.last) })),
    hook: {
      calls: hook.calls,
      injected: hook.injected,
      chunksPerCall: hook.chunks_per_call,
      skipped: hook.skipped,
    },
    reads: { total: reads.total, afterSearch: reads.after_search },
    documents,
  };
}

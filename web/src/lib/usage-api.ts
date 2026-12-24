import { graphql } from "@/__generated__";
import type { UsageFieldsFragment } from "@/__generated__/graphql";
import { execute } from "@/lib/graphql";

graphql(`
  fragment UsageFields on Usage {
    enabled
    since
    searches
    gaps {
      query
      endpoint
      scope
      best
      count
      last
    }
    hook {
      calls
      injected
      chunksPerCall
      skipped
    }
    reads {
      total
      afterSearch
    }
    documents {
      path
      reads
      returned
    }
  }
`);

const UsageDocument = graphql(`
  query Usage {
    usage {
      ...UsageFields
    }
  }
`);

const ClearQueryLogDocument = graphql(`
  mutation ClearQueryLog {
    clearQueryLog {
      ...UsageFields
    }
  }
`);

/** What the query log says about search, and whether it is on. */
export type Usage = UsageFieldsFragment;

/** A search no hit answered well: its best similarity was under the floor, or nothing came back. */
export type UsageGap = Usage["gaps"][number];

/**
 * Sums the query log up.
 *
 * @returns The summary.
 */
export const getUsage = async (): Promise<Usage> => (await execute(UsageDocument)).usage;

/**
 * Deletes every record in the query log, which keeps logging if it is on.
 *
 * @returns The summary of the empty log.
 */
export const clearQueryLog = async (): Promise<Usage> =>
  (await execute(ClearQueryLogDocument)).clearQueryLog;

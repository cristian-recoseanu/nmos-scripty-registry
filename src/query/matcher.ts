/**
 * Combines basic-query attribute filters and an optional RQL query into one predicate.
 */
import { compileRql } from "./rql.js";
import { matchesFilters } from "./resourceQuery.js";

export type ResourceMatcher = (obj: Record<string, unknown>) => boolean;

/**
 * Builds a matcher requiring all basic filters and the RQL query (if any) to hold.
 * Returns null when there is nothing to filter on.
 * Throws RqlSyntaxError / RqlUnsupportedError for bad RQL.
 */
export function buildMatcher(
  filters: Record<string, string>,
  rql?: string,
): ResourceMatcher | null {
  const hasFilters = Object.keys(filters).length > 0;
  const rqlPred = rql !== undefined ? compileRql(rql) : null;
  if (!hasFilters && !rqlPred) return null;
  return (obj) =>
    (!hasFilters || matchesFilters(obj, filters)) && (!rqlPred || rqlPred(obj));
}

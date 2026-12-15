/**
 * Resource query utilities for the NMOS Query API.
 *
 * This module provides functions for parsing query parameters, filtering resources,
 * applying paging, and handling attribute-based queries.
 */
import { compareTai } from "../tai.js";
import logger from "../logger.js";
const RESERVED = new Set([
  "paging.since",
  "paging.until",
  "paging.limit",
  "paging.order",
  "query.rql",
  "query.downgrade",
  "query.ancestry_id",
  "query.ancestry_type",
  "query.ancestry_generations",
]);

/**
 * Checks for unsupported query parameters in the request.
 * Returns a list of unsupported parameter names (currently ancestry queries).
 */
export function assertSupportedQueryParams(
  q: Record<string, string | undefined>,
): {
  unsupported: string[];
} {
  const unsupported: string[] = [];
  if (q["query.ancestry_id"] !== undefined)
    unsupported.push("query.ancestry_*");
  if (q["query.ancestry_type"] !== undefined)
    unsupported.push("query.ancestry_*");
  if (q["query.ancestry_generations"] !== undefined)
    unsupported.push("query.ancestry_*");
  return { unsupported };
}

/**
 * Database row representation of a resource.
 * Contains the resource ID, JSON data, API version, and timestamps.
 */
export type ResourceRow = {
  id: string;
  json: string;
  api_version: string;
  created_tai: string;
  updated_tai: string;
};

/**
 * Parses a JSON string into a resource object.
 */
export function parseResourceObject(json: string): Record<string, unknown> {
  return JSON.parse(json) as Record<string, unknown>;
}

/**
 * Resolves a dotted attribute path against a resource, returning every leaf value reached.
 * Arrays are traversed transparently, so `services.type` yields the `type` of each service
 * and `tags.studio` yields the entries of the `studio` tag array.
 * Object keys may themselves contain dots (e.g. tag keys such as `urn:x-nmos:tag:grouphint/v1.0`),
 * so every way of splitting the path into keys is tried.
 */
export function resolvePath(value: unknown, path: string): unknown[] {
  const out: unknown[] = [];
  const walk = (cur: unknown, parts: string[]): void => {
    if (Array.isArray(cur)) {
      for (const el of cur) walk(el, parts);
      return;
    }
    if (parts.length === 0) {
      out.push(cur);
      return;
    }
    if (typeof cur !== "object" || cur === null) return;
    const rec = cur as Record<string, unknown>;
    for (let i = 1; i <= parts.length; i++) {
      const key = parts.slice(0, i).join(".");
      if (Object.prototype.hasOwnProperty.call(rec, key)) {
        walk(rec[key], parts.slice(i));
      }
    }
  };
  walk(value, path.split("."));
  return out;
}

function leafEquals(leaf: unknown, expected: string): boolean {
  if (leaf === undefined || leaf === null) return false;
  if (typeof leaf === "object") {
    try {
      return JSON.stringify(leaf) === expected;
    } catch {
      return false;
    }
  }
  return String(leaf) === expected;
}

/**
 * Tests if a resource object matches the provided basic-query filters (all must match).
 * Keys may be dotted paths into nested objects and arrays; a filter matches when any
 * value reached by the path equals the requested value. Unknown paths never match.
 */
export function matchesFilters(
  obj: Record<string, unknown>,
  filters: Record<string, string>,
): boolean {
  for (const [k, v] of Object.entries(filters)) {
    if (!resolvePath(obj, k).some((leaf) => leafEquals(leaf, v))) return false;
  }
  return true;
}

/**
 * Returns the names of query parameters supplied more than once.
 * The spec leaves duplicate basic-query parameters undefined; we reject them with 400
 * (RQL `or()`/`in()` expresses the intent unambiguously).
 */
export function findDuplicateParams(query: Record<string, unknown>): string[] {
  return Object.entries(query)
    .filter(([, v]) => Array.isArray(v))
    .map(([k]) => k);
}

/**
 * Extracts attribute filters from query parameters, excluding reserved parameters.
 * Reserved parameters include paging, RQL, and other special query parameters.
 */
export function extractAttributeFilters(
  query: Record<string, string | undefined>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(query)) {
    if (v === undefined || v === "") continue;
    if (RESERVED.has(k)) continue;
    out[k] = v;
  }
  return out;
}

/**
 * Paging parameters for resource queries.
 * Includes optional since/until timestamps, limit, and sort order.
 */
export type Paging = {
  since?: string;
  until?: string;
  limit?: number;
  order: "create" | "update";
};

export class PagingError extends Error {}

/** IS-04 timestamp: `<seconds>:<nanoseconds>`, both non-negative integers, nanoseconds < 1e9. */
const TAI_RE = /^\d+:\d{1,9}$/;

/**
 * Parses paging parameters from query string.
 * Defaults to update order if not specified.
 * Returns a default limit of 50 when no limit is provided to ensure pagination is always in use.
 */
export function parsePaging(q: Record<string, string | undefined>): Paging {
  // Empty values (e.g. from an unfilled HTML form field) are treated as absent.
  const get = (k: string): string | undefined =>
    q[k] === undefined || q[k] === "" ? undefined : q[k];

  const orderRaw = get("paging.order");
  if (
    orderRaw !== undefined &&
    orderRaw !== "create" &&
    orderRaw !== "update"
  ) {
    throw new PagingError("Invalid paging.order");
  }
  const order = orderRaw === "create" ? "create" : "update";

  const limitRaw = get("paging.limit");
  let limit: number;
  if (limitRaw !== undefined) {
    const parsedLimit = Number(limitRaw);
    if (
      !Number.isInteger(parsedLimit) ||
      parsedLimit < 0 ||
      !Number.isFinite(parsedLimit)
    ) {
      throw new PagingError("Invalid paging.limit");
    }
    limit = parsedLimit;
  } else {
    limit = 50;
  }

  const since = get("paging.since");
  const until = get("paging.until");
  if (since !== undefined && !TAI_RE.test(since)) {
    throw new PagingError("Invalid paging.since");
  }
  if (until !== undefined && !TAI_RE.test(until)) {
    throw new PagingError("Invalid paging.until");
  }
  if (
    since !== undefined &&
    until !== undefined &&
    compareTai(since, until) > 0
  ) {
    throw new PagingError("Invalid paging range");
  }
  return {
    since,
    until,
    limit,
    order,
  };
}

/**
 * Result of applying pagination to resource rows.
 */
export type PagingResult = {
  rows: ResourceRow[];
  actualSince?: string;
  actualUntil?: string;
  hasNext: boolean;
  hasPrev: boolean;
  prevCursor?: string;
};

function rowTai(row: ResourceRow, order: Paging["order"]): string {
  return order === "create" ? row.created_tai : row.updated_tai;
}

/**
 * Applies sorting, filtering, and limiting to resource rows based on paging parameters.
 * Returns detailed paging information for header generation.
 */
export function applyPagingAndSort(
  rows: ResourceRow[],
  paging: Paging,
  snapshotUntil?: string,
): PagingResult {
  const limit = paging.limit ?? rows.length;
  const sortedAsc = [...rows].sort((a, b) => {
    const taiCmp = compareTai(rowTai(a, paging.order), rowTai(b, paging.order));
    return taiCmp !== 0 ? taiCmp : a.id.localeCompare(b.id);
  });
  let window = sortedAsc;
  if (paging.since) {
    const s = paging.since;
    const beforeSince = window.length;
    window = window.filter(
      (row) => compareTai(rowTai(row, paging.order), s) > 0,
    );
    logger.debug("After since filter", {
      since: s,
      before: beforeSince,
      after: window.length,
      firstWindowTai: window[0] ? rowTai(window[0], paging.order) : undefined,
      lastWindowTai: window[window.length - 1]
        ? rowTai(window[window.length - 1], paging.order)
        : undefined,
    });
  }
  if (paging.until) {
    const u = paging.until;
    window = window.filter(
      (row) => compareTai(rowTai(row, paging.order), u) <= 0,
    );
  }

  if (limit === 0) {
    const cursor = paging.since ?? paging.until ?? snapshotUntil ?? "0:0";
    return {
      rows: [],
      actualSince: cursor,
      actualUntil: cursor,
      hasNext: false,
      hasPrev: paging.since !== undefined,
      prevCursor: paging.since !== undefined ? cursor : undefined,
    };
  }

  if (paging.since !== undefined) {
    const pageAsc = window.slice(0, limit);
    const rowsDesc = [...pageAsc].reverse();
    const hasNext = window.length > pageAsc.length;
    const lastPageRow = pageAsc.at(-1);
    const lastReturned = lastPageRow
      ? rowTai(lastPageRow, paging.order)
      : undefined;
    const actualUntil =
      hasNext && lastReturned !== undefined
        ? lastReturned
        : (paging.until ?? lastReturned ?? paging.since);

    return {
      rows: rowsDesc,
      actualSince: paging.since,
      actualUntil,
      hasNext,
      hasPrev: true,
      prevCursor: lastReturned,
    };
  }

  const desc = [...window].reverse();
  const pageDesc = desc.slice(0, limit);
  const hasPrev = window.length > pageDesc.length;
  // prevCursor is the boundary for the prev link (first item not on current page)
  const prevCursor =
    hasPrev && desc[limit] ? rowTai(desc[limit], paging.order) : undefined;
  // When no since param provided:
  // - If hasPrev, use prevCursor (boundary before this page)
  // - Otherwise use epoch (0:0) - at the beginning of the dataset
  const actualSince = paging.since ?? prevCursor ?? "0:0";
  const actualUntil =
    paging.until ??
    snapshotUntil ??
    (pageDesc[0] ? rowTai(pageDesc[0], paging.order) : undefined) ??
    "0:0";

  return {
    rows: pageDesc,
    actualSince,
    actualUntil,
    hasNext: false,
    hasPrev,
    prevCursor,
  };
}

/**
 * Generates Link header URLs for pagination navigation.
 */
export function generatePagingLinks(
  baseUrl: string,
  paging: Paging,
  result: PagingResult,
  currentQuery: Record<string, string | undefined> = {},
): string[] {
  const links: string[] = [];
  const params: Array<[string, string]> = [];

  for (const [key, value] of Object.entries(currentQuery)) {
    if (value === undefined || key === "paging.since" || key === "paging.until")
      continue;
    if (key === "paging.limit" || key === "paging.order") continue;
    params.push([key, value]);
  }

  if (paging.limit !== undefined) {
    params.push(["paging.limit", String(paging.limit)]);
  }
  if (currentQuery["paging.order"] !== undefined) {
    params.push(["paging.order", paging.order]);
  }

  const appendLink = (
    linkParams: Array<[string, string]>,
    rel: "next" | "prev" | "first" | "last",
  ) => {
    const queryString = linkParams
      .map(
        ([key, value]) =>
          `${encodeURIComponent(key)}=${encodeURIComponent(value)
            .replace(/%20/g, "+")
            .replace(/%3A/gi, ":")}`,
      )
      .join("&");
    const href = queryString ? `${baseUrl}?${queryString}` : baseUrl;
    links.push(`<${href}>; rel="${rel}"`);
  };

  // Next link
  if (paging.limit !== undefined) {
    const nextParams: Array<[string, string]> = [
      ...params,
      ["paging.since", result.actualUntil ?? "0:0"],
    ];
    appendLink(nextParams, "next");
  }

  // Prev link
  if (paging.limit !== undefined) {
    const prevParams: Array<[string, string]> = [
      ...params,
      ["paging.until", result.actualSince ?? "0:0"],
    ];
    appendLink(prevParams, "prev");
  }

  // First link (least recent)
  {
    const firstParams: Array<[string, string]> = [
      ...params,
      ["paging.since", "0:0"],
    ];
    appendLink(firstParams, "first");
  }

  // Last link (most recent - same as no parameters)
  {
    const lastParams = [...params];
    appendLink(lastParams, "last");
  }

  return links;
}

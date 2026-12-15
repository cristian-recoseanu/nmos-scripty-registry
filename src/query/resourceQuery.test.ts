/**
 * Tests for resource query utilities.
 *
 * Tests query parameter validation, filtering, paging, and sorting.
 */
import { describe, expect, it } from "vitest";
import {
  applyPagingAndSort,
  assertSupportedQueryParams,
  extractAttributeFilters,
  findDuplicateParams,
  matchesFilters,
  parsePaging,
  type ResourceRow,
} from "./resourceQuery.js";

describe("resourceQuery", () => {
  /**
   * Tests that unsupported query parameters (RQL, ancestry) are flagged.
   */
  it("assertSupportedQueryParams flags ancestry only", () => {
    expect(assertSupportedQueryParams({}).unsupported).toEqual([]);
    expect(
      assertSupportedQueryParams({ "query.rql": "eq(a,b)" }).unsupported,
    ).toEqual([]);
    expect(
      assertSupportedQueryParams({ "query.downgrade": "v1.2" }).unsupported,
    ).toEqual([]);
    expect(
      assertSupportedQueryParams({
        "query.ancestry_id": "550e8400-e29b-41d4-a716-446655440000",
      }).unsupported.length,
    ).toBeGreaterThan(0);
  });

  /**
   * Tests that reserved query parameters are excluded from attribute filters.
   */
  it("extractAttributeFilters skips reserved keys", () => {
    expect(
      extractAttributeFilters({
        label: "x",
        "paging.limit": "10",
        "query.rql": "y",
      }),
    ).toEqual({ label: "x" });
  });

  /**
   * Tests that resource objects are matched against filters correctly.
   */
  it("matchesFilters shallow string equality", () => {
    expect(matchesFilters({ label: "a", n: 3 }, { label: "a", n: "3" })).toBe(
      true,
    );
    expect(matchesFilters({ label: "a" }, { label: "b" })).toBe(false);
    expect(matchesFilters({ tags: { a: 1 } }, { tags: '{"a":1}' })).toBe(true);
  });

  /**
   * Tests that paging parameters are parsed with correct defaults.
   */
  it("parsePaging defaults order to update", () => {
    const p = parsePaging({});
    expect(p.order).toBe("update");
    expect(parsePaging({ "paging.order": "create" }).order).toBe("create");
  });

  /**
   * Tests that paging, sorting, and filtering are applied correctly.
   */
  it("applyPagingAndSort filters since/until and limits", () => {
    const rows: ResourceRow[] = [
      {
        id: "1",
        json: "{}",
        api_version: "v1.3",
        created_tai: "1:0",
        updated_tai: "10:0",
      },
      {
        id: "2",
        json: "{}",
        api_version: "v1.3",
        created_tai: "2:0",
        updated_tai: "20:0",
      },
      {
        id: "3",
        json: "{}",
        api_version: "v1.3",
        created_tai: "3:0",
        updated_tai: "30:0",
      },
    ];
    const out = applyPagingAndSort(rows, {
      since: "15:0",
      until: "25:0",
      limit: 1,
      order: "update",
    });
    expect(out.rows.map((r) => r.id)).toEqual(["2"]);
  });

  it("uses server-side updated_tai for update-order pagination", () => {
    const rows: ResourceRow[] = [
      {
        id: "1",
        json: '{"version":"10:0"}',
        api_version: "v1.3",
        created_tai: "1:0",
        updated_tai: "100:0",
      },
      {
        id: "2",
        json: '{"version":"20:0"}',
        api_version: "v1.3",
        created_tai: "2:0",
        updated_tai: "200:0",
      },
      {
        id: "3",
        json: '{"version":"30:0"}',
        api_version: "v1.3",
        created_tai: "3:0",
        updated_tai: "300:0",
      },
    ];

    const out = applyPagingAndSort(rows, {
      limit: 2,
      order: "update",
    });

    expect(out.rows.map((r) => r.id)).toEqual(["3", "2"]);
    expect(out.actualSince).toBe("100:0");
    expect(out.actualUntil).toBe("300:0");
  });
});

describe("basic queries: nested paths and arrays", () => {
  const node = {
    label: "n",
    services: [
      { type: "urn:a", href: "h1" },
      { type: "urn:b", href: "h2" },
    ],
    tags: { studio: ["HQ1", "HQ2"], "urn:x:tag/v1.0": ["g"] },
    subscription: { sender_id: "abc", active: true },
  };

  it("matches within objects", () => {
    expect(matchesFilters(node, { "subscription.sender_id": "abc" })).toBe(
      true,
    );
    expect(matchesFilters(node, { "subscription.active": "true" })).toBe(true);
    expect(matchesFilters(node, { "subscription.sender_id": "x" })).toBe(false);
  });

  it("matches within arrays of objects", () => {
    expect(matchesFilters(node, { "services.type": "urn:b" })).toBe(true);
    expect(matchesFilters(node, { "services.type": "urn:c" })).toBe(false);
  });

  it("matches array membership", () => {
    expect(matchesFilters(node, { "tags.studio": "HQ2" })).toBe(true);
    expect(matchesFilters(node, { "tags.studio": "HQ3" })).toBe(false);
  });

  it("supports keys containing dots", () => {
    expect(matchesFilters(node, { "tags.urn:x:tag/v1.0": "g" })).toBe(true);
  });

  it("unknown paths never match and all filters must hold", () => {
    expect(matchesFilters(node, { nope: "x" })).toBe(false);
    expect(matchesFilters(node, { "a.b.c": "x" })).toBe(false);
    expect(matchesFilters(node, { label: "n", "tags.studio": "HQ3" })).toBe(
      false,
    );
  });

  it("findDuplicateParams reports repeated parameters", () => {
    expect(findDuplicateParams({ a: "1", b: ["x", "y"] })).toEqual(["b"]);
    expect(findDuplicateParams({ a: "1" })).toEqual([]);
  });
});

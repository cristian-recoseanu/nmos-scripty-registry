/**
 * Tests for ancestry query parsing and traversal.
 */
import { describe, expect, it } from "vitest";
import { applyAncestry, parseAncestry } from "./ancestry.js";
import type { ResourceRow } from "./resourceQuery.js";

const id = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const row = (n: number, parents: number[]): ResourceRow => ({
  id: id(n),
  json: JSON.stringify({ id: id(n), parents: parents.map(id) }),
  api_version: "v1.3",
  created_tai: "0:0",
  updated_tai: "0:0",
});
// 1 <- 2 <- 3 <- 4 ; 1 <- 5 ; unrelated 9
const rows = [
  row(1, []),
  row(2, [1]),
  row(3, [2]),
  row(4, [3]),
  row(5, [1]),
  row(9, []),
];
const ids = (rs: ResourceRow[]) => rs.map((r) => r.id).sort();

describe("ancestry", () => {
  it("parseAncestry", () => {
    expect(parseAncestry({})).toEqual({ ok: true, spec: null });
    expect(parseAncestry({ "query.ancestry_id": id(1) }).ok).toBe(false);
    expect(
      parseAncestry({
        "query.ancestry_id": "nope",
        "query.ancestry_type": "children",
      }).ok,
    ).toBe(false);
    expect(
      parseAncestry({
        "query.ancestry_id": id(1),
        "query.ancestry_type": "siblings",
      }).ok,
    ).toBe(false);
    for (const g of ["0", "-1", "x", "1000"]) {
      expect(
        parseAncestry({
          "query.ancestry_id": id(1),
          "query.ancestry_type": "parents",
          "query.ancestry_generations": g,
        }).ok,
      ).toBe(false);
    }
    const ok = parseAncestry({
      "query.ancestry_id": id(1),
      "query.ancestry_type": "parents",
      "query.ancestry_generations": "2",
    });
    expect(ok).toMatchObject({
      ok: true,
      spec: { type: "parents", generations: 2 },
    });
  });

  it("children across all generations excludes the root", () => {
    const out = applyAncestry(rows, {
      id: id(1),
      type: "children",
      generations: 32,
    });
    expect(ids(out)).toEqual([id(2), id(3), id(4), id(5)].sort());
  });

  it("limits generations", () => {
    const out = applyAncestry(rows, {
      id: id(1),
      type: "children",
      generations: 1,
    });
    expect(ids(out)).toEqual([id(2), id(5)].sort());
  });

  it("parents", () => {
    const out = applyAncestry(rows, {
      id: id(4),
      type: "parents",
      generations: 2,
    });
    expect(ids(out)).toEqual([id(2), id(3)].sort());
  });

  it("unknown id yields nothing and cycles terminate", () => {
    expect(
      applyAncestry(rows, { id: id(77), type: "children", generations: 5 }),
    ).toEqual([]);
    const cyc = [row(1, [2]), row(2, [1])];
    expect(
      ids(applyAncestry(cyc, { id: id(1), type: "parents", generations: 32 })),
    ).toEqual([id(2)]);
  });
});

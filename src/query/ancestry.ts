/**
 * Ancestry queries for the NMOS Query API (Sources and Flows).
 *
 * `query.ancestry_id` + `query.ancestry_type` (`children` | `parents`) select the resources related
 * to a given Source/Flow through their `parents` arrays, optionally limited by
 * `query.ancestry_generations`. The resource named by `ancestry_id` is never part of the result.
 */
import type { ResourceRow } from "./resourceQuery.js";

/** Largest generation count the server will honour (and the default when none is requested). */
export const MAX_ANCESTRY_GENERATIONS = 32;

export type AncestrySpec = {
  id: string;
  type: "children" | "parents";
  generations: number;
};

export type AncestryParse =
  | { ok: true; spec: AncestrySpec | null }
  | { ok: false; status: 400; error: string };

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Parses and validates the ancestry query parameters.
 * Returns `spec: null` when none are present.
 */
export function parseAncestry(
  q: Record<string, string | undefined>,
): AncestryParse {
  const id = q["query.ancestry_id"];
  const type = q["query.ancestry_type"];
  const gens = q["query.ancestry_generations"];
  if (id === undefined && type === undefined && gens === undefined) {
    return { ok: true, spec: null };
  }
  if (id === undefined || type === undefined) {
    return {
      ok: false,
      status: 400,
      error:
        "query.ancestry_id and query.ancestry_type must be specified together",
    };
  }
  if (!UUID_RE.test(id)) {
    return { ok: false, status: 400, error: "Invalid query.ancestry_id" };
  }
  if (type !== "children" && type !== "parents") {
    return {
      ok: false,
      status: 400,
      error: "query.ancestry_type must be 'children' or 'parents'",
    };
  }
  let generations = MAX_ANCESTRY_GENERATIONS;
  if (gens !== undefined) {
    if (!/^\d+$/.test(gens) || Number(gens) < 1) {
      return {
        ok: false,
        status: 400,
        error: "query.ancestry_generations must be a positive integer",
      };
    }
    generations = Number(gens);
    if (generations > MAX_ANCESTRY_GENERATIONS) {
      return {
        ok: false,
        status: 400,
        error: `query.ancestry_generations must not exceed ${MAX_ANCESTRY_GENERATIONS}`,
      };
    }
  }
  return {
    ok: true,
    spec: { id: id.toLowerCase(), type, generations },
  };
}

function parentsOf(row: ResourceRow): string[] {
  try {
    const p = (JSON.parse(row.json) as { parents?: unknown }).parents;
    return Array.isArray(p)
      ? p
          .filter((x): x is string => typeof x === "string")
          .map((x) => x.toLowerCase())
      : [];
  } catch {
    return [];
  }
}

/**
 * Returns the rows that are ancestors or descendants of `spec.id` within `rows`,
 * walking at most `spec.generations` generations. Cycles are tolerated.
 */
export function applyAncestry(
  rows: ResourceRow[],
  spec: AncestrySpec,
): ResourceRow[] {
  const byId = new Map<string, ResourceRow>();
  const parents = new Map<string, string[]>();
  const children = new Map<string, string[]>();
  for (const row of rows) {
    const id = row.id.toLowerCase();
    byId.set(id, row);
    const ps = parentsOf(row);
    parents.set(id, ps);
    for (const p of ps) {
      const list = children.get(p);
      if (list) list.push(id);
      else children.set(p, [id]);
    }
  }
  const edges = spec.type === "children" ? children : parents;
  const seen = new Set<string>([spec.id]);
  const found = new Set<string>();
  let frontier = [spec.id];
  for (let g = 0; g < spec.generations && frontier.length > 0; g++) {
    const next: string[] = [];
    for (const id of frontier) {
      for (const rel of edges.get(id) ?? []) {
        if (seen.has(rel)) continue;
        seen.add(rel);
        next.push(rel);
        if (byId.has(rel)) found.add(rel);
      }
    }
    frontier = next;
  }
  return [...found].map((id) => byId.get(id)!);
}

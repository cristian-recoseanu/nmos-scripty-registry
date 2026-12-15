/**
 * Resource Query Language (RQL) support for the NMOS Query API.
 *
 * Implements the normalised (non-FIQL) RQL form described by IS-04 "APIs - Query Parameters":
 *   - Logical:    and(), or(), not()
 *   - Relational: eq(), ne(), gt(), ge(), lt(), le()
 *   - Functions:  in(), out()
 *   - Extension:  like(attribute,pattern), a case-insensitive wildcard match (see glob.ts), for
 *                 finding a string within a value: like(label,*cam*). The spec leaves the choice
 *                 of operators beyond its suggested set to the implementation.
 * A top-level comma-separated list is treated as an implicit and().
 * sort(), limit(), select() and any other operator are rejected with RqlUnsupportedError (501),
 * as paging is controlled by paging.* parameters. Malformed or over-complex queries raise
 * RqlSyntaxError (400).
 */
import { compileGlob } from "./glob.js";
import { resolvePath } from "./resourceQuery.js";

/** Malformed RQL or a query exceeding complexity limits; maps to HTTP 400. */
export class RqlSyntaxError extends Error {}
/** RQL operator not supported by this implementation; maps to HTTP 501. */
export class RqlUnsupportedError extends Error {}

const MAX_LENGTH = 4096;
const MAX_DEPTH = 16;
const MAX_NODES = 256;

type Scalar = {
  raw: string;
  typed: string | number | boolean | null;
  strict: boolean;
};
type Arg =
  | { kind: "value"; value: Scalar }
  | { kind: "array"; items: Scalar[] }
  | { kind: "call"; call: Call };
type Call = { name: string; args: Arg[] };

export type RqlPredicate = (obj: Record<string, unknown>) => boolean;

function decode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

function toScalar(text: string): Scalar {
  const m = /^(string|number|boolean|date|epoch):(.*)$/s.exec(text);
  if (m) {
    const [, type, rest] = m;
    const value = decode(rest);
    switch (type) {
      case "string":
        return { raw: value, typed: value, strict: true };
      case "number": {
        const n = Number(value);
        if (value.trim() === "" || Number.isNaN(n)) {
          throw new RqlSyntaxError(`Invalid number: ${value}`);
        }
        return { raw: value, typed: n, strict: true };
      }
      case "boolean":
        if (value !== "true" && value !== "false") {
          throw new RqlSyntaxError(`Invalid boolean: ${value}`);
        }
        return { raw: value, typed: value === "true", strict: true };
      default:
        throw new RqlUnsupportedError(`RQL type prefix not supported: ${type}`);
    }
  }
  const value = decode(text);
  if (text === "true" || text === "false") {
    return { raw: value, typed: text === "true", strict: false };
  }
  if (text === "null") return { raw: value, typed: null, strict: false };
  if (text !== "" && /^-?\d+(\.\d+)?([eE][+-]?\d+)?$/.test(text)) {
    return { raw: value, typed: Number(text), strict: false };
  }
  return { raw: value, typed: value, strict: false };
}

class Parser {
  private pos = 0;
  private nodes = 0;
  constructor(private readonly src: string) {}

  parseTop(): Call[] {
    const out: Call[] = [];
    for (;;) {
      out.push(this.parseCall(1));
      if (this.peek() === ",") {
        this.pos++;
        continue;
      }
      break;
    }
    if (this.pos < this.src.length) this.fail("Unexpected character");
    return out;
  }

  private peek(): string | undefined {
    return this.src[this.pos];
  }

  private fail(msg: string): never {
    throw new RqlSyntaxError(`${msg} at position ${this.pos}`);
  }

  private readToken(): string {
    const start = this.pos;
    while (this.pos < this.src.length && !"(),".includes(this.src[this.pos])) {
      this.pos++;
    }
    return this.src.slice(start, this.pos);
  }

  private parseCall(depth: number): Call {
    if (depth > MAX_DEPTH)
      throw new RqlSyntaxError("RQL query too deeply nested");
    if (++this.nodes > MAX_NODES)
      throw new RqlSyntaxError("RQL query too complex");
    const name = this.readToken();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name))
      this.fail("Expected operator name");
    if (this.peek() !== "(") this.fail(`Expected '(' after ${name}`);
    this.pos++;
    const args: Arg[] = [];
    if (this.peek() === ")") {
      this.pos++;
      return { name, args };
    }
    for (;;) {
      args.push(this.parseArg(depth));
      const c = this.peek();
      if (c === ",") {
        this.pos++;
        continue;
      }
      if (c === ")") {
        this.pos++;
        return { name, args };
      }
      this.fail("Expected ',' or ')'");
    }
  }

  private parseArg(depth: number): Arg {
    if (this.peek() === "(") {
      this.pos++;
      const items: Scalar[] = [];
      if (this.peek() === ")") {
        this.pos++;
        return { kind: "array", items };
      }
      for (;;) {
        if (++this.nodes > MAX_NODES)
          throw new RqlSyntaxError("RQL query too complex");
        const t = this.readToken();
        if (t === "" || this.peek() === "(") this.fail("Expected value");
        items.push(toScalar(t));
        const c = this.peek();
        if (c === ",") {
          this.pos++;
          continue;
        }
        if (c === ")") {
          this.pos++;
          return { kind: "array", items };
        }
        this.fail("Expected ',' or ')'");
      }
    }
    const save = this.pos;
    const token = this.readToken();
    if (this.peek() === "(") {
      this.pos = save;
      return { kind: "call", call: this.parseCall(depth + 1) };
    }
    if (token === "") this.fail("Expected value");
    if (++this.nodes > MAX_NODES)
      throw new RqlSyntaxError("RQL query too complex");
    return { kind: "value", value: toScalar(token) };
  }
}

function scalarEquals(leaf: unknown, s: Scalar): boolean {
  if (leaf === undefined) return false;
  if (leaf === null) return s.typed === null;
  if (typeof leaf === "object") return false;
  if (leaf === s.typed) return true;
  if (s.strict) return false;
  return String(leaf) === s.raw;
}

function compareLeaf(leaf: unknown, s: Scalar): number | null {
  if (typeof s.typed === "number") {
    const n =
      typeof leaf === "number"
        ? leaf
        : typeof leaf === "string" && leaf.trim() !== ""
          ? Number(leaf)
          : NaN;
    if (Number.isNaN(n)) return null;
    return n === s.typed ? 0 : n < s.typed ? -1 : 1;
  }
  if (typeof leaf === "string" && typeof s.typed === "string") {
    return leaf === s.typed ? 0 : leaf < s.typed ? -1 : 1;
  }
  return null;
}

function pathArg(call: Call): string {
  const a = call.args[0];
  if (!a || a.kind !== "value") {
    throw new RqlSyntaxError(
      `${call.name}() requires an attribute name as its first argument`,
    );
  }
  return a.value.raw;
}

function valueArg(call: Call): Scalar {
  if (call.args.length !== 2 || call.args[1].kind !== "value") {
    throw new RqlSyntaxError(
      `${call.name}() requires an attribute and a single value`,
    );
  }
  return call.args[1].value;
}

function listArg(call: Call): Scalar[] {
  const rest = call.args.slice(1);
  if (rest.length === 0) {
    throw new RqlSyntaxError(`${call.name}() requires a list of values`);
  }
  const out: Scalar[] = [];
  for (const a of rest) {
    if (a.kind === "array") out.push(...a.items);
    else if (a.kind === "value") out.push(a.value);
    else
      throw new RqlSyntaxError(`${call.name}() values must not be operators`);
  }
  return out;
}

function compile(call: Call): RqlPredicate {
  switch (call.name) {
    case "and":
    case "or": {
      if (call.args.length === 0) {
        throw new RqlSyntaxError(
          `${call.name}() requires at least one argument`,
        );
      }
      const subs = call.args.map((a) => {
        if (a.kind !== "call") {
          throw new RqlSyntaxError(
            `${call.name}() arguments must be operators`,
          );
        }
        return compile(a.call);
      });
      return call.name === "and"
        ? (o) => subs.every((p) => p(o))
        : (o) => subs.some((p) => p(o));
    }
    case "not": {
      const a = call.args[0];
      if (call.args.length !== 1 || a.kind !== "call") {
        throw new RqlSyntaxError(
          "not() requires exactly one operator argument",
        );
      }
      const sub = compile(a.call);
      return (o) => !sub(o);
    }
    case "eq":
    case "ne": {
      const path = pathArg(call);
      const val = valueArg(call);
      const eq: RqlPredicate = (o) =>
        resolvePath(o, path).some((l) => scalarEquals(l, val));
      return call.name === "eq" ? eq : (o) => !eq(o);
    }
    case "gt":
    case "ge":
    case "lt":
    case "le": {
      const path = pathArg(call);
      const val = valueArg(call);
      const ok = (c: number): boolean =>
        call.name === "gt"
          ? c > 0
          : call.name === "ge"
            ? c >= 0
            : call.name === "lt"
              ? c < 0
              : c <= 0;
      return (o) =>
        resolvePath(o, path).some((l) => {
          const c = compareLeaf(l, val);
          return c !== null && ok(c);
        });
    }
    case "in":
    case "out": {
      const path = pathArg(call);
      const vals = listArg(call);
      const inn: RqlPredicate = (o) =>
        resolvePath(o, path).some((l) => vals.some((v) => scalarEquals(l, v)));
      return call.name === "in" ? inn : (o) => !inn(o);
    }
    case "like": {
      const path = pathArg(call);
      const matches = compileGlob(valueArg(call).raw);
      return (o) =>
        resolvePath(o, path).some(
          (l) =>
            (typeof l === "string" ||
              typeof l === "number" ||
              typeof l === "boolean") &&
            matches(String(l)),
        );
    }
    default:
      throw new RqlUnsupportedError(`RQL operator not supported: ${call.name}`);
  }
}

/**
 * Parses and compiles an RQL query into a predicate over resource objects.
 * Throws RqlSyntaxError (400) or RqlUnsupportedError (501).
 */
export function compileRql(query: string): RqlPredicate {
  if (query.length > MAX_LENGTH) throw new RqlSyntaxError("RQL query too long");
  if (query.trim() === "") throw new RqlSyntaxError("Empty RQL query");
  const calls = new Parser(query).parseTop();
  const preds = calls.map(compile);
  return (o) => preds.every((p) => p(o));
}

/**
 * Chooses the text to compile for a raw `query.rql` URL value.
 *
 * Two conventions exist for percent-encoding in a URL carrying RQL, and clients use both:
 *  - encode only what is *inside values* (`eq(label,a%2Cb)`: the comma is data), which is how the
 *    spec's examples read and what `compileRql` expects of the raw text; and
 *  - encode the whole expression, as every HTML form and most HTTP libraries do
 *    (`eq%28label%2Cx%29`, or `eq(label%2Cx)` from `encodeURIComponent`).
 *
 * The raw text is tried first, so a query that parses today keeps its meaning. Only when it is not
 * valid RQL is the once-decoded text tried, and used if that is valid. If neither is, the raw text
 * is returned so the error reported describes what the client actually sent.
 */
export function resolveRqlUrlParam(raw: string): string {
  const parses = (q: string) => {
    try {
      compileRql(q);
      return true;
    } catch (err) {
      // An unsupported operator is still well-formed RQL: let the caller report it as such.
      return !(err instanceof RqlSyntaxError);
    }
  };
  if (parses(raw)) return raw;
  let once: string;
  try {
    once = decodeURIComponent(raw);
  } catch {
    return raw;
  }
  return once !== raw && parses(once) ? once : raw;
}

/**
 * Extracts the raw (still percent-encoded) value of a query-string parameter from a request URL,
 * so that encoded commas/parentheses inside RQL values are not mistaken for syntax.
 * Returns undefined if the parameter is absent. A `+` is treated as a space.
 */
export function rawQueryParam(url: string, name: string): string | undefined {
  const qi = url.indexOf("?");
  if (qi < 0) return undefined;
  for (const part of url.slice(qi + 1).split("&")) {
    const eq = part.indexOf("=");
    const key = decode(eq < 0 ? part : part.slice(0, eq));
    if (key === name)
      return eq < 0 ? "" : part.slice(eq + 1).replace(/\+/g, " ");
  }
  return undefined;
}

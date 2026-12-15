/**
 * Tests for the RQL parser/evaluator.
 */
import { describe, expect, it } from "vitest";
import {
  compileRql,
  rawQueryParam,
  resolveRqlUrlParam,
  RqlSyntaxError,
  RqlUnsupportedError,
} from "./rql.js";

const src = {
  format: "urn:x-nmos:format:video",
  label: "cam, 1 (main)",
  n: 5,
  active: true,
  version: "1439299836:0",
  tags: { location: ["Salford"], studio: ["HQ1", "HQ2"] },
  services: [{ type: "urn:a" }, { type: "urn:b" }],
};
const run = (q: string, o: Record<string, unknown> = src) => compileRql(q)(o);

describe("rql", () => {
  it("eq / ne", () => {
    expect(run("eq(format,urn%3Ax-nmos%3Aformat%3Avideo)")).toBe(true);
    expect(run("eq(format,urn:x-nmos:format:audio)")).toBe(false);
    expect(run("ne(format,urn:x-nmos:format:audio)")).toBe(true);
    expect(run("eq(missing,x)")).toBe(false);
    expect(run("ne(missing,x)")).toBe(true);
  });

  it("types", () => {
    expect(run("eq(n,5)")).toBe(true);
    expect(run("eq(n,number:5)")).toBe(true);
    expect(run("eq(n,string:5)")).toBe(false);
    expect(run("eq(active,true)")).toBe(true);
    expect(run("eq(active,boolean:true)")).toBe(true);
    expect(() => run("eq(n,number:abc)")).toThrow(RqlSyntaxError);
  });

  it("encoded delimiters inside values", () => {
    expect(run("eq(label,cam%2C%201%20%28main%29)")).toBe(true);
  });

  it("nested paths and arrays", () => {
    expect(run("eq(tags.studio,HQ2)")).toBe(true);
    expect(run("eq(services.type,urn:b)")).toBe(true);
    expect(run("eq(services.type,urn:c)")).toBe(false);
  });

  it("ordering operators", () => {
    expect(run("gt(n,4)")).toBe(true);
    expect(run("ge(n,5)")).toBe(true);
    expect(run("lt(n,5)")).toBe(false);
    expect(run("le(n,5)")).toBe(true);
    expect(run("gt(label,a)")).toBe(true);
    expect(run("gt(missing,1)")).toBe(false);
  });

  it("in / out", () => {
    expect(run("in(tags.location,(Salford,London))")).toBe(true);
    expect(run("in(tags.location,(London,Paris))")).toBe(false);
    expect(run("out(tags.location,(London,Paris))")).toBe(true);
    expect(run("out(tags.location,(Salford))")).toBe(false);
  });

  it("and / or / not and implicit top-level and", () => {
    expect(
      run(
        "and(eq(format,urn%3Ax-nmos%3Aformat%3Avideo),in(tags.location,(Salford,London)))",
      ),
    ).toBe(true);
    expect(run("or(eq(n,1),eq(n,5))")).toBe(true);
    expect(run("not(eq(n,5))")).toBe(false);
    expect(run("eq(n,5),eq(active,true)")).toBe(true);
    expect(run("eq(n,5),eq(active,false)")).toBe(false);
  });

  it("unsupported operators yield RqlUnsupportedError", () => {
    for (const q of ["sort(label)", "limit(5)", "select(label)", "foo(a,b)"]) {
      expect(() => compileRql(q)).toThrow(RqlUnsupportedError);
    }
  });

  it("malformed queries yield RqlSyntaxError", () => {
    for (const q of [
      "",
      "eq(a",
      "eq(a,b",
      "eq(a,b))",
      "eq",
      "eq(a)",
      "not()",
      "and()",
      "and(a,b)",
      "eq(a,b)garbage",
      "eq(a,,b)",
    ]) {
      expect(() => compileRql(q), q).toThrow(RqlSyntaxError);
    }
  });

  it("enforces complexity limits", () => {
    const deep = "not(".repeat(40) + "eq(a,b)" + ")".repeat(40);
    expect(() => compileRql(deep)).toThrow(RqlSyntaxError);
    expect(() => compileRql("eq(a," + "x".repeat(5000) + ")")).toThrow(
      RqlSyntaxError,
    );
  });

  it("rawQueryParam returns the undecoded value", () => {
    expect(rawQueryParam("/n?a=1&query.rql=eq(a,b%2Cc)", "query.rql")).toBe(
      "eq(a,b%2Cc)",
    );
    expect(rawQueryParam("/n?a=1", "query.rql")).toBeUndefined();
    expect(rawQueryParam("/n", "query.rql")).toBeUndefined();
  });
});

describe("resolveRqlUrlParam", () => {
  it("leaves valid raw text alone, including encoded characters that are value data", () => {
    for (const raw of [
      "eq(label,my-label)",
      "eq(label,a%2Cb)", // an encoded comma inside a value stays data
      "in(label,(a%29b,c))",
      "and(eq(a,1),eq(b,2))",
    ]) {
      expect(resolveRqlUrlParam(raw)).toBe(raw);
    }
  });

  it("decodes once when the whole expression was encoded", () => {
    expect(resolveRqlUrlParam("eq%28label%2Cmy-label%29")).toBe(
      "eq(label,my-label)",
    );
    expect(resolveRqlUrlParam("eq(label%2Cmy-label)")).toBe(
      "eq(label,my-label)",
    );
    expect(resolveRqlUrlParam("and%28eq%28a%2C1%29%2Ceq%28b%2C2%29%29")).toBe(
      "and(eq(a,1),eq(b,2))",
    );
  });

  it("treats an unsupported operator as well-formed, in either form", () => {
    expect(resolveRqlUrlParam("sort(label)")).toBe("sort(label)");
    expect(resolveRqlUrlParam("sort%28label%29")).toBe("sort(label)");
  });

  it("returns the raw text when neither form is valid, so the error matches what was sent", () => {
    for (const raw of ["eq(label", "eq%28label", "%E0%A4%A", "", "%28%29"]) {
      expect(resolveRqlUrlParam(raw)).toBe(raw);
    }
  });
});

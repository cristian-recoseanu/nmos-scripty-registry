import { describe, expect, it } from "vitest";
import { compileGlob } from "./glob.js";

const m = (pattern: string, value: string) => compileGlob(pattern)(value);

describe("compileGlob", () => {
  it("matches the whole string when there is no wildcard, ignoring case", () => {
    expect(m("cam", "cam")).toBe(true);
    expect(m("cam", "CAM")).toBe(true);
    expect(m("cam", "camera")).toBe(false);
    expect(m("cam", "a cam")).toBe(false);
    expect(m("", "")).toBe(true);
    expect(m("", "x")).toBe(false);
  });

  it("* matches any run, including none: contains, prefix and suffix", () => {
    expect(m("*cam*", "My Camera 1")).toBe(true);
    expect(m("*cam*", "cam")).toBe(true);
    expect(m("*cam*", "microphone")).toBe(false);
    expect(m("cam*", "Camera")).toBe(true);
    expect(m("cam*", "a camera")).toBe(false);
    expect(m("*-01", "studio-01")).toBe(true);
    expect(m("*-01", "studio-010")).toBe(false);
    expect(m("*", "")).toBe(true);
    expect(m("*", "anything")).toBe(true);
    expect(m("**a**", "xax")).toBe(true);
  });

  it("? matches exactly one character", () => {
    expect(m("cam-?", "cam-1")).toBe(true);
    expect(m("cam-?", "cam-")).toBe(false);
    expect(m("cam-?", "cam-12")).toBe(false);
    expect(m("?", "é")).toBe(true);
  });

  it("handles several wildcards, needing backtracking", () => {
    expect(m("*a*b*c", "xxabxxbxc")).toBe(true);
    expect(m("*a*b*c", "xxabxxbx")).toBe(false);
    expect(m("a*a*a", "aaa")).toBe(true);
    expect(m("a*a*a", "aa")).toBe(false);
    expect(m("*ab", "aab")).toBe(true);
    expect(m("*aab", "ab")).toBe(false);
  });

  it("a backslash makes the next character literal", () => {
    expect(m("a\\*b", "a*b")).toBe(true);
    expect(m("a\\*b", "axb")).toBe(false);
    expect(m("a\\?b", "a?b")).toBe(true);
    expect(m("a\\?b", "axb")).toBe(false);
    expect(m("a\\\\b", "a\\b")).toBe(true);
    expect(m("*\\**", "x*y")).toBe(true);
    expect(m("a\\", "a\\")).toBe(true); // a trailing backslash is itself
  });

  it("folds case beyond ASCII and does not treat other characters as special", () => {
    expect(m("*É*", "café")).toBe(true);
    expect(m("a.b", "a.b")).toBe(true);
    expect(m("a.b", "axb")).toBe(false);
    expect(m("[a]+", "[a]+")).toBe(true);
    expect(m("^x$", "^x$")).toBe(true);
  });

  it("matches code points, not UTF-16 halves", () => {
    expect(m("?", "😀")).toBe(true);
    expect(m("??", "😀")).toBe(false);
    expect(m("*😀*", "a😀b")).toBe(true);
  });

  it("stays fast on a pattern that makes a backtracking regex blow up", () => {
    const pattern = "*a".repeat(30) + "*b";
    const value = "a".repeat(5000);
    const t = Date.now();
    expect(m(pattern, value)).toBe(false);
    expect(Date.now() - t).toBeLessThan(2000);
  });
});

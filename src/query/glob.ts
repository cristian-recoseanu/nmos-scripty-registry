/**
 * Case-insensitive wildcard matching for the RQL `like()` operator.
 *
 *   `*`  any run of characters, including none
 *   `?`  exactly one character
 *   `\`  makes the next character literal (`\*`, `\?`, `\\`)
 *
 * Everything else is literal, and the whole string must match: `cam` matches only "cam" (any case),
 * `*cam*` anything containing it. Case is folded with `toLowerCase`, so "É" matches "é".
 *
 * This is a hand-written matcher rather than a generated regular expression because patterns come
 * from clients: chained wildcards (`*a*a*a*b`) make a backtracking regex take exponential time,
 * where this takes at most pattern length x string length steps.
 */

type Token = { t: "star" } | { t: "one" } | { t: "lit"; c: string };

function fold(s: string): string[] {
  return Array.from(s.toLowerCase());
}

function tokenize(pattern: string): Token[] {
  const chars = Array.from(pattern);
  const out: Token[] = [];
  for (let i = 0; i < chars.length; i++) {
    const c = chars[i];
    if (c === "\\" && i + 1 < chars.length) {
      for (const f of fold(chars[++i])) out.push({ t: "lit", c: f });
    } else if (c === "*") {
      // consecutive stars mean the same as one
      if (out.length === 0 || out[out.length - 1].t !== "star") {
        out.push({ t: "star" });
      }
    } else if (c === "?") {
      out.push({ t: "one" });
    } else {
      for (const f of fold(c)) out.push({ t: "lit", c: f });
    }
  }
  return out;
}

/** Compiles a wildcard pattern into a predicate over strings. */
export function compileGlob(pattern: string): (value: string) => boolean {
  const p = tokenize(pattern);
  return (value: string): boolean => {
    const s = fold(value);
    let i = 0; // position in s
    let j = 0; // position in p
    let star = -1; // index in p of the last `*` seen
    let mark = 0; // position in s where that `*` last resumed
    while (i < s.length) {
      const tok = p[j];
      if (tok !== undefined && tok.t === "star") {
        star = j++;
        mark = i;
      } else if (
        tok !== undefined &&
        (tok.t === "one" || (tok.t === "lit" && tok.c === s[i]))
      ) {
        i++;
        j++;
      } else if (star >= 0) {
        // Let the last `*` swallow one more character and try again.
        j = star + 1;
        i = ++mark;
      } else {
        return false;
      }
    }
    while (j < p.length && p[j].t === "star") j++;
    return j === p.length;
  };
}

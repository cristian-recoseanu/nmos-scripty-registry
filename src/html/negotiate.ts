/**
 * Content negotiation for the HTML views.
 *
 * HTML is only served when the client explicitly prefers `text/html` over JSON, which is what
 * browsers do (`text/html` first, with a lower-weighted wildcard). Clients sending no Accept
 * header, only a wildcard, `application/json`, or an equal preference for both always receive JSON.
 */

type MediaRange = { type: string; q: number };

function parseAccept(header: string): MediaRange[] {
  const out: MediaRange[] = [];
  for (const part of header.split(",")) {
    const [rawType, ...params] = part.trim().split(";");
    const type = rawType?.trim().toLowerCase();
    if (!type) continue;
    let q = 1;
    for (const p of params) {
      const m = /^\s*q\s*=\s*([0-9.]+)\s*$/i.exec(p);
      if (m) {
        const n = Number(m[1]);
        q = Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 0;
      }
    }
    out.push({ type, q });
  }
  return out;
}

/**
 * True when the Accept header ranks `text/html` strictly above every JSON-capable range
 * (`application/json`, `application/` wildcard, or the full wildcard).
 */
export function prefersHtml(accept: string | string[] | undefined): boolean {
  if (accept === undefined) return false;
  const ranges = parseAccept(Array.isArray(accept) ? accept.join(",") : accept);
  let html = 0;
  let json = 0;
  for (const r of ranges) {
    if (r.type === "text/html") html = Math.max(html, r.q);
    else if (
      r.type === "application/json" ||
      r.type === "application/*" ||
      r.type === "*/*"
    ) {
      json = Math.max(json, r.q);
    }
  }
  return html > 0 && html > json;
}

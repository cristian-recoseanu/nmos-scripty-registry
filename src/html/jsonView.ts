/**
 * Renders JSON values as escaped, collapsible HTML with clickable links.
 *
 * Resource data is supplied by registering Nodes, so it is untrusted: every string is escaped and
 * only well-formed http(s) URLs are turned into anchors.
 */

/** Escapes text for use in HTML content or a quoted attribute. */
export function esc(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Returns the normalised URL if `s` is a well-formed http(s) URL, otherwise null. */
export function safeHttpUrl(s: string): string | null {
  if (s.length > 2048 || /\s/.test(s)) return null;
  try {
    const u = new URL(s);
    return u.protocol === "http:" || u.protocol === "https:" ? u.href : null;
  } catch {
    return null;
  }
}

/**
 * Maps an attribute name to the Query API collection its UUID value refers to.
 * `parents` refers to the same collection as the resource carrying it (Sources / Flows).
 */
export function referencedCollection(
  key: string | null,
  resourceType: string | null,
): string | null {
  switch (key) {
    case "node_id":
      return "nodes";
    case "device_id":
      return "devices";
    case "source_id":
      return "sources";
    case "flow_id":
      return "flows";
    case "sender_id":
    case "senders":
      return "senders";
    case "receiver_id":
    case "receivers":
      return "receivers";
    case "parents":
      return resourceType === "sources" || resourceType === "flows"
        ? resourceType
        : null;
    default:
      return null;
  }
}

export type ViewContext = {
  /** e.g. `/x-nmos/query/v1.3`; null disables resource cross-links (non-Query pages). */
  queryBase: string | null;
  /** Collection of the resource being rendered, e.g. `sources`. */
  resourceType: string | null;
  /** Containers nested deeper than this start collapsed (default 3). */
  openDepth?: number;
};

/** Builds the URL of an NMOS `{host, port, protocol}` endpoint object, if it describes one. */
function endpointUrl(o: Record<string, unknown>): string | null {
  const { host, protocol, port } = o;
  if (typeof host !== "string" || typeof protocol !== "string") return null;
  if (protocol !== "http" && protocol !== "https") return null;
  if (
    port !== undefined &&
    (typeof port !== "number" || !Number.isInteger(port))
  )
    return null;
  if (!/^[A-Za-z0-9.:_\-[\]]+$/.test(host)) return null;
  return safeHttpUrl(
    `${protocol}://${host}${port !== undefined ? `:${port}` : ""}/`,
  );
}

function renderString(v: string, key: string | null, ctx: ViewContext): string {
  const text = `"${esc(v)}"`;
  const url = safeHttpUrl(v);
  if (url) {
    return `<a class="s link" href="${esc(url)}" target="_blank" rel="noopener noreferrer">${text}</a>`;
  }
  if (ctx.queryBase && UUID_RE.test(v)) {
    const col = referencedCollection(key, ctx.resourceType);
    if (col) {
      return `<a class="s ref" href="${esc(`${ctx.queryBase}/${col}/${v.toLowerCase()}`)}" title="Open ${esc(col)} resource">${text}</a>`;
    }
  }
  return `<span class="s">${text}</span>`;
}

function renderNode(
  v: unknown,
  key: string | null,
  ctx: ViewContext,
  depth: number,
  prefix = "",
): string {
  const leaf = (html: string) => `${prefix}${html}`;
  if (v === null) return leaf('<span class="z">null</span>');
  switch (typeof v) {
    case "string":
      return leaf(renderString(v, key, ctx));
    case "number":
      return leaf(`<span class="n">${esc(String(v))}</span>`);
    case "boolean":
      return leaf(`<span class="b">${v}</span>`);
    case "object":
      break;
    default:
      return leaf(`<span>${esc(String(v))}</span>`);
  }
  const open = depth < (ctx.openDepth ?? 3) ? " open" : "";
  if (Array.isArray(v)) {
    if (v.length === 0) return leaf('<span class="p">[]</span>');
    const items = v
      .map(
        (el) => `<div class="row">${renderNode(el, key, ctx, depth + 1)}</div>`,
      )
      .join("");
    return `<details${open}><summary>${prefix}<span class="p">[${v.length}]</span></summary><div class="ind">${items}</div></details>`;
  }
  const rec = v as Record<string, unknown>;
  const entries = Object.entries(rec);
  if (entries.length === 0) return leaf('<span class="p">{}</span>');
  const rows = entries
    .map(
      ([k, val]) =>
        `<div class="row">${renderNode(val, k, ctx, depth + 1, `<span class="k">"${esc(k)}"</span><span class="p">: </span>`)}</div>`,
    )
    .join("");
  const ep = endpointUrl(rec);
  const syn = ep
    ? `<div class="row syn">↗ <a href="${esc(ep)}" target="_blank" rel="noopener noreferrer">${esc(ep)}</a></div>`
    : "";
  return `<details${open}><summary>${prefix}<span class="p">{${entries.length}}</span></summary><div class="ind">${rows}${syn}</div></details>`;
}

/** Renders any JSON value as an HTML tree. */
export function renderJson(value: unknown, ctx: ViewContext): string {
  return `<div class="json">${renderNode(value, null, ctx, 0)}</div>`;
}

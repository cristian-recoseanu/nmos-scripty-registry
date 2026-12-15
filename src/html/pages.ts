/**
 * Builds the HTML views for NMOS API JSON responses: index pages, Query API collections
 * (with paging, filter, RQL, ancestry and downgrade controls), single resources and errors.
 */
import { esc, renderJson, type ViewContext } from "./jsonView.js";
import { renderLayout, type Crumb } from "./layout.js";

export type HtmlRequest = {
  /** Request pathname, no query string. */
  path: string;
  query: Record<string, string | string[] | undefined>;
  statusCode: number;
  /** Relevant response headers (lower-case names). */
  headers: Record<string, string | undefined>;
  /** Parsed JSON response body. */
  body: unknown;
  nonce: string;
  /** API versions this registry serves, for the landing page. */
  supportedApiVersions?: string[];
};

const COLLECTIONS = [
  "nodes",
  "devices",
  "sources",
  "flows",
  "senders",
  "receivers",
];
const QUERY_RE = new RegExp(
  `^/x-nmos/query/(v\\d+\\.\\d+)/(${COLLECTIONS.join("|")})(?:/([^/]+))?/?$`,
);
const PAGE_SIZES = [10, 25, 50, 100, 250];

const RQL_COMMON = [
  "eq(label,my-label)",
  "like(label,*cam*)",
  "not(eq(description,x))",
];
const RQL_TRANSPORT =
  "or(eq(transport,urn:x-nmos:transport:rtp),eq(transport,urn:x-nmos:transport:rtp.mcast))";
const RQL_FORMAT =
  "and(eq(format,urn:x-nmos:format:video),in(tags.location,(Salford,London)))";

/**
 * Example RQL offered on a collection's page. Each uses attributes that collection's resources
 * actually have, so clicking one can match something.
 */
export function rqlExamplesFor(collection: string): string[] {
  switch (collection) {
    case "nodes":
      return [...RQL_COMMON, "in(hostname,(host-a,host-b))"];
    case "devices":
      return [...RQL_COMMON, "eq(type,urn:x-nmos:device:generic)"];
    case "sources":
    case "flows":
      return [...RQL_COMMON, RQL_FORMAT];
    case "senders":
    case "receivers":
      return [...RQL_COMMON, RQL_TRANSPORT];
    default:
      return RQL_COMMON;
  }
}

function crumbsFor(path: string): Crumb[] {
  const parts = path.split("/").filter(Boolean);
  if (parts.length === 0) return [{ label: "Home" }];
  const crumbs: Crumb[] = [{ label: "Home", href: "/" }];
  let acc = "";
  parts.forEach((p, i) => {
    acc += `/${p}`;
    const last = i === parts.length - 1;
    crumbs.push(last ? { label: p } : { label: p, href: acc });
  });
  return crumbs;
}

function parseLinks(link: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!link) return out;
  for (const m of link.matchAll(/<([^>]+)>\s*;\s*rel="([^"]+)"/g)) {
    try {
      const u = new URL(m[1], "http://x");
      out[m[2]] = u.pathname + u.search;
    } catch {
      /* ignore malformed link */
    }
  }
  return out;
}

function str(v: string | string[] | undefined): string {
  return Array.isArray(v) ? (v[0] ?? "") : (v ?? "");
}

function isErrorBody(
  b: unknown,
): b is { code: number; error: string; debug: string | null } {
  return (
    typeof b === "object" &&
    b !== null &&
    typeof (b as Record<string, unknown>).code === "number" &&
    typeof (b as Record<string, unknown>).error === "string"
  );
}

function rawBlock(body: unknown): string {
  return `<pre class="raw" id="raw" hidden>${esc(JSON.stringify(body, null, 2))}</pre>`;
}

function rawControls(): string {
  return `<div class="pager"><button type="button" id="toggleraw">Raw JSON</button><button type="button" id="copyraw">Copy JSON</button></div>`;
}

function renderIndex(r: HtmlRequest, items: string[]): string {
  const base = r.path.replace(/\/+$/, "");
  const lis = items
    .map((i) => `<li><a href="${esc(`${base}/${i}`)}">${esc(i)}</a></li>`)
    .join("");
  const title = base.split("/").pop() || "x-nmos";
  return renderLayout({
    title: `NMOS ${title}`,
    crumbs: crumbsFor(r.path),
    nonce: r.nonce,
    body: `<h1>${esc(title)}</h1><p class="sub">Select a resource</p><ul class="idx">${lis}</ul>`,
  });
}

function renderError(
  r: HtmlRequest,
  e: { code: number; error: string; debug: string | null },
): string {
  return renderLayout({
    title: `${e.code} ${e.error}`,
    crumbs: crumbsFor(r.path),
    nonce: r.nonce,
    body: `<div class="err"><h1>${e.code} ${esc(e.error)}</h1>${e.debug ? `<p>${esc(e.debug)}</p>` : ""}<p class="hint">Use your browser's back button to adjust the request.</p></div>`,
  });
}

/** Heading, id/version and ancestry actions for one resource. */
function resourceHeader(
  res: Record<string, unknown>,
  base: string,
  col: string,
  linkTitle: boolean,
): string {
  const id = typeof res.id === "string" ? res.id : "";
  const label =
    typeof res.label === "string" && res.label ? res.label : id || col;
  const href = `${base}/${col}/${id}`;
  const title =
    linkTitle && id ? `<a href="${esc(href)}">${esc(label)}</a>` : esc(label);
  const desc =
    typeof res.description === "string" && res.description
      ? `<div class="meta">${esc(res.description)}</div>`
      : "";
  const ver =
    typeof res.version === "string"
      ? ` · version <code>${esc(res.version)}</code>`
      : "";
  const ancestry =
    id && (col === "sources" || col === "flows")
      ? `<div class="actions"><a href="${esc(`${base}/${col}?query.ancestry_id=${id}&query.ancestry_type=children`)}">Children</a><a href="${esc(`${base}/${col}?query.ancestry_id=${id}&query.ancestry_type=parents`)}">Parents</a></div>`
      : "";
  return `<h2>${title}</h2><div class="meta"><code>${esc(id)}</code>${ver}</div>${desc}${ancestry}`;
}

function renderResource(r: HtmlRequest, ver: string, col: string): string {
  const base = `/x-nmos/query/${ver}`;
  const res = (r.body ?? {}) as Record<string, unknown>;
  const ctx: ViewContext = { queryBase: base, resourceType: col, openDepth: 6 };
  const singular = col.replace(/s$/, "");
  return renderLayout({
    title: `${singular} ${typeof res.label === "string" ? res.label : ""}`,
    crumbs: crumbsFor(r.path),
    nonce: r.nonce,
    body: `<div class="card">${resourceHeader(res, base, col, false)}</div>${rawControls()}<div id="tree">${renderJson(r.body, ctx)}</div>${rawBlock(r.body)}`,
  });
}

/**
 * The text of a label search made with the search box, or "" for any other query. The box writes
 * `like(label,*TEXT*)` with `\`, `*` and `?` in TEXT backslash-escaped; a hand-written pattern with
 * wildcards of its own is left to the RQL box.
 */
export function searchTerm(rql: string): string {
  const m = /^like\(label,\*(.*)\*\)$/s.exec(rql);
  if (!m) return "";
  let text: string;
  try {
    text = decodeURIComponent(m[1]);
  } catch {
    return "";
  }
  if (/(^|[^\\])(\\\\)*[*?]/.test(text)) return "";
  return text.replace(/\\([\\*?])/g, "$1");
}

/**
 * "Search label" box: finds resources whose label contains the text. It writes the RQL for the
 * user (the script does this on submit, so the form stays hidden without JavaScript) and replaces
 * any RQL already in the URL, keeping every other parameter except the paging cursor.
 */
function searchForm(r: HtmlRequest): string {
  const carried = Object.entries(r.query)
    .filter(
      ([k]) =>
        k !== "query.rql" && k !== "paging.since" && k !== "paging.until",
    )
    .flatMap(([k, v]) =>
      Array.isArray(v) ? v.map((x) => [k, x]) : [[k, v ?? ""]],
    )
    .map(([k, v]) => `<input type="hidden" name="${esc(k)}" value="${esc(v)}">`)
    .join("");
  const term = searchTerm(str(r.query["query.rql"]));
  return `<form id="sform" class="search" method="get" action="${esc(r.path)}" hidden><label>Search label <input type="search" name="q" value="${esc(term)}" placeholder="text within the label" autocomplete="off"></label><input type="hidden" name="query.rql" disabled>${carried}<button type="submit" class="primary">Search</button></form>`;
}

/** Page sizes to offer: the usual ones plus whatever is in effect right now. */
function pageSizes(r: HtmlRequest): { sizes: number[]; current: number } {
  const fromUrl = str(r.query["paging.limit"]);
  const raw = fromUrl !== "" ? fromUrl : (r.headers["x-paging-limit"] ?? "50");
  const current = Number(raw);
  const sizes = [...PAGE_SIZES];
  if (Number.isInteger(current) && current >= 0 && !sizes.includes(current)) {
    sizes.push(current);
  }
  return { sizes: sizes.sort((a, b) => a - b), current };
}

/**
 * "Per page" selector. A plain GET form that carries every other query parameter, so it works
 * without JavaScript; the script submits it on change and remembers the choice in this browser.
 */
function pageSizeForm(r: HtmlRequest): string {
  const { sizes, current } = pageSizes(r);
  const carried = Object.entries(r.query)
    .filter(([k]) => k !== "paging.limit")
    .flatMap(([k, v]) =>
      Array.isArray(v) ? v.map((x) => [k, x]) : [[k, v ?? ""]],
    )
    .map(([k, v]) => `<input type="hidden" name="${esc(k)}" value="${esc(v)}">`)
    .join("");
  const opts = sizes
    .map(
      (n) =>
        `<option value="${n}"${n === current ? " selected" : ""}>${n}</option>`,
    )
    .join("");
  return `<form class="psz" method="get" action="${esc(r.path)}">${carried}<label>Per page <select class="pszsel" name="paging.limit" title="Remembered in this browser">${opts}</select></label><noscript><button type="submit">Apply</button></noscript></form>`;
}

function pagerHtml(
  r: HtmlRequest,
  links: Record<string, string>,
  h: HtmlRequest["headers"],
): string {
  const btn = (rel: string, label: string, off = false) =>
    links[rel]
      ? `<a class="btn${off ? " off" : ""}" href="${esc(links[rel])}" rel="${rel}">${label}</a>`
      : "";
  const atStart = h["x-paging-since"] === "0:0";
  const info = `<span class="meta">since <code>${esc(h["x-paging-since"] ?? "-")}</code> · until <code>${esc(h["x-paging-until"] ?? "-")}</code> · limit <code>${esc(h["x-paging-limit"] ?? "-")}</code>${h["x-ancestry-generations"] ? ` · ancestry generations <code>${esc(h["x-ancestry-generations"])}</code>` : ""}</span>`;
  return `<div class="pager">${btn("first", "« First")}${btn("prev", "‹ Previous (older)", atStart)}${btn("next", "Next (newer) ›")}${btn("last", "Last »")}${pageSizeForm(r)}${info}</div>`;
}

function downgradeOptions(ver: string, current: string): string {
  const m = /^v(\d+)\.(\d+)$/.exec(ver);
  let opts = `<option value=""${current === "" ? " selected" : ""}>none</option>`;
  if (m) {
    for (let minor = Number(m[2]) - 1; minor >= 0; minor--) {
      const v = `v${m[1]}.${minor}`;
      opts += `<option value="${v}"${current === v ? " selected" : ""}>${v}</option>`;
    }
  }
  return opts;
}

function filterRow(k: string, v: string): string {
  return `<div class="frow"><input class="fk mono" placeholder="attribute (e.g. services.type)" value="${esc(k)}"><input class="fv mono" placeholder="value" value="${esc(v)}"><button type="button" class="frm" title="Remove">✕</button></div>`;
}

function queryForm(r: HtmlRequest, ver: string, col: string): string {
  const q = r.query;
  const limit = str(q["paging.limit"]);
  const sizes = [...PAGE_SIZES];
  const limitNum = Number(r.headers["x-paging-limit"]);
  const cur = limit !== "" ? Number(limit) : limitNum;
  if (Number.isInteger(cur) && cur >= 0 && !sizes.includes(cur))
    sizes.push(cur);
  sizes.sort((a, b) => a - b);
  const sizeOpts =
    `<option value=""${limit === "" ? " selected" : ""}>default (${esc(r.headers["x-paging-limit"] ?? "50")})</option>` +
    sizes
      .map(
        (n) =>
          `<option value="${n}"${limit === String(n) ? " selected" : ""}>${n}</option>`,
      )
      .join("");
  const order = str(q["paging.order"]);
  const filters = Object.entries(q)
    .filter(([k]) => !k.startsWith("paging.") && !k.startsWith("query."))
    .flatMap(([k, v]) =>
      Array.isArray(v) ? v.map((x) => [k, x]) : [[k, v ?? ""]],
    );
  const ancestry =
    col === "sources" || col === "flows"
      ? `<fieldset><legend>Ancestry (${esc(col)} only)</legend><div class="grid"><div><label for="aid">query.ancestry_id</label><input id="aid" class="mono" name="query.ancestry_id" value="${esc(str(q["query.ancestry_id"]))}" placeholder="resource UUID"></div><div><label for="aty">query.ancestry_type</label><select id="aty" name="query.ancestry_type"><option value=""></option><option value="children"${str(q["query.ancestry_type"]) === "children" ? " selected" : ""}>children</option><option value="parents"${str(q["query.ancestry_type"]) === "parents" ? " selected" : ""}>parents</option></select></div><div><label for="agen">query.ancestry_generations</label><input id="agen" name="query.ancestry_generations" type="number" min="1" max="32" value="${esc(str(q["query.ancestry_generations"]))}" placeholder="all (max 32)"></div></div></fieldset>`
      : "";
  const chips = rqlExamplesFor(col)
    .map(
      (e) =>
        `<button type="button" class="chip" data-v="${esc(e)}">${esc(e)}</button>`,
    )
    .join("");
  // paging.limit alone (set by the page-size control, or remembered) is not a query worth opening
  // the panel for.
  const active = Object.keys(q).some((k) => k !== "paging.limit");
  return `<details class="tools"${active ? " open" : ""}><summary>Query &amp; paging</summary><form id="qform" method="get" action="${esc(r.path)}">
<div class="grid">
<div><label for="lim">paging.limit</label><select id="lim" name="paging.limit">${sizeOpts}</select></div>
<div><label for="ord">paging.order</label><select id="ord" name="paging.order"><option value=""${order === "" ? " selected" : ""}>update (default)</option><option value="create"${order === "create" ? " selected" : ""}>create</option></select></div>
<div><label for="since">paging.since</label><input id="since" class="mono" name="paging.since" value="${esc(str(q["paging.since"]))}" placeholder="seconds:nanoseconds"></div>
<div><label for="until">paging.until</label><input id="until" class="mono" name="paging.until" value="${esc(str(q["paging.until"]))}" placeholder="seconds:nanoseconds"></div>
<div><label for="dg">query.downgrade</label><select id="dg" name="query.downgrade">${downgradeOptions(ver, str(q["query.downgrade"]))}</select></div>
</div>
<fieldset><legend>Basic query (attribute = value, all must match; dotted paths allowed)</legend><div id="filters">${filters.map(([k, v]) => filterRow(k, v)).join("")}</div><button type="button" id="addfilter">+ Add filter</button><template id="ftpl">${filterRow("", "")}</template></fieldset>
<fieldset><legend>RQL</legend><input id="rql" class="mono" name="query.rql" value="${esc(str(q["query.rql"]))}" placeholder="and(eq(format,urn:x-nmos:format:video),in(tags.location,(Salford,London)))"><div class="hint">Supported: and, or, not, eq, ne, gt, ge, lt, le, in, out, and like (case-insensitive text match: <code>*</code> any characters, <code>?</code> one character). Examples (click to use):</div><div class="chips">${chips}</div></fieldset>
${ancestry}
<div class="pager"><button class="primary" type="submit">Run query</button><a class="btn" href="${esc(r.path)}">Reset</a></div>
</form></details>`;
}

function renderCollection(
  r: HtmlRequest,
  ver: string,
  col: string,
  items: unknown[],
): string {
  const base = `/x-nmos/query/${ver}`;
  const links = parseLinks(r.headers.link);
  const ctx: ViewContext = { queryBase: base, resourceType: col, openDepth: 5 };
  const cards = items
    .map((it) => {
      const res = (it ?? {}) as Record<string, unknown>;
      return `<div class="card">${resourceHeader(res, base, col, true)}${renderJson(it, ctx)}</div>`;
    })
    .join("");
  const empty =
    items.length === 0 ? `<p class="sub">No resources matched.</p>` : "";
  const pager = pagerHtml(r, links, r.headers);
  return renderLayout({
    title: `${col} · Query API ${ver}`,
    crumbs: crumbsFor(r.path),
    nonce: r.nonce,
    body: `<h1>${esc(col)}</h1><p class="sub">${items.length} resource${items.length === 1 ? "" : "s"} in this page · Query API ${esc(ver)}</p>${searchForm(r)}${queryForm(r, ver, col)}${pager}${empty}${rawControls()}<div id="tree">${cards}</div>${rawBlock(r.body)}${items.length > 5 ? pager : ""}`,
  });
}

type ServiceLink = { label: string; href: string };
type Service = {
  name: string;
  description: string;
  /** Link groups, each with a heading (e.g. one per API version). */
  groups: { heading: string; note?: string; links: ServiceLink[] }[];
};

/** Newest API version first. */
function newestFirst(versions: string[]): string[] {
  const num = (v: string) => {
    const m = /^v(\d+)\.(\d+)$/.exec(v);
    return m ? Number(m[1]) * 1000 + Number(m[2]) : -1;
  };
  return [...versions].sort((a, b) => num(b) - num(a));
}

/**
 * The services this site hosts. Today that is NMOS only; another service is another entry here
 * (and another path in the root index).
 */
function servicesFor(versions: string[]): Service[] {
  const ordered = newestFirst(versions);
  return [
    {
      name: "NMOS",
      description:
        "AMWA IS-04 Discovery and Registration: Nodes register their resources, clients query them.",
      groups: [
        ...ordered.map((v) => ({
          heading: `Query API ${v}`,
          note: "Browse registered resources",
          links: [
            ...COLLECTIONS.map((c) => ({
              label: c,
              href: `/x-nmos/query/${v}/${c}`,
            })),
            {
              label: "subscriptions",
              href: `/x-nmos/query/${v}/subscriptions`,
            },
          ],
        })),
        ...ordered.map((v) => ({
          heading: `Registration API ${v}`,
          note: "Write-only, used by Nodes",
          links: [{ label: "index", href: `/x-nmos/registration/${v}` }],
        })),
        {
          heading: "All NMOS APIs",
          links: [{ label: "/x-nmos", href: "/x-nmos" }],
        },
      ],
    },
  ];
}

function renderRoot(r: HtmlRequest): string {
  const cards = servicesFor(r.supportedApiVersions ?? [])
    .map((svc) => {
      const groups = svc.groups
        .map(
          (g) =>
            `<div class="grp"><h3>${esc(g.heading)}</h3>${g.note ? `<div class="meta">${esc(g.note)}</div>` : ""}<div class="chips2">${g.links.map((l) => `<a class="btn" href="${esc(l.href)}">${esc(l.label)}</a>`).join("")}</div></div>`,
        )
        .join("");
      return `<div class="card"><h2>${esc(svc.name)}</h2><div class="meta">${esc(svc.description)}</div>${groups}</div>`;
    })
    .join("");
  const status = `<p class="hint">Service status: <a href="/healthz">/healthz</a> · <a href="/readyz">/readyz</a></p>`;
  return renderLayout({
    title: "NMOS Registry",
    crumbs: crumbsFor(r.path),
    nonce: r.nonce,
    body: `<h1>NMOS Registry</h1><p class="sub">Hosted services</p>${cards}${status}`,
  });
}

function renderGeneric(r: HtmlRequest): string {
  const ctx: ViewContext = { queryBase: null, resourceType: null };
  return renderLayout({
    title: r.path,
    crumbs: crumbsFor(r.path),
    nonce: r.nonce,
    body: `<h1>${esc(r.path)}</h1>${rawControls()}<div id="tree">${renderJson(r.body, ctx)}</div>${rawBlock(r.body)}`,
  });
}

/** Renders the HTML view for a JSON response. */
export function renderHtmlPage(r: HtmlRequest): string {
  if (r.statusCode >= 400 && isErrorBody(r.body)) return renderError(r, r.body);
  if (r.path === "/" && Array.isArray(r.body)) return renderRoot(r);
  if (
    Array.isArray(r.body) &&
    r.body.length > 0 &&
    r.body.every((i) => typeof i === "string" && i.endsWith("/"))
  ) {
    return renderIndex(r, r.body as string[]);
  }
  const m = QUERY_RE.exec(r.path);
  if (m) {
    const [, ver, col, id] = m;
    if (!id && Array.isArray(r.body))
      return renderCollection(r, ver, col, r.body);
    if (id && r.body && typeof r.body === "object" && !Array.isArray(r.body)) {
      return renderResource(r, ver, col);
    }
  }
  return renderGeneric(r);
}

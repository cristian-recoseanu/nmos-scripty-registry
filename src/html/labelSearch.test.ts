/**
 * The "Search label" box: the RQL the page script writes must find what the user typed, however
 * awkward the text, once it has gone through a browser form submission and the real route.
 */
import { randomUUID } from "node:crypto";
import vm from "node:vm";
import cassandra from "cassandra-driver";
import { describe, expect, it } from "vitest";
import type { RegistryConfig } from "../config.js";
import { createApp } from "../http/createApp.js";
import { InMemoryRegistryStore } from "../store/inMemoryRegistryStore.js";
import { SubscriptionManager } from "../subscriptions/subscriptionManager.js";
import { searchTerm } from "./pages.js";

const BROWSER = "text/html,application/xhtml+xml,*/*;q=0.8";
const config = {
  host: "127.0.0.1",
  port: 8080,
  supportedApiVersions: ["v1.3"],
  queryApiSourceId: "aaaaaaaa-bbbb-4ccc-bddd-eeeeeeeeeeee",
  publicHttpBase: "http://127.0.0.1:8080",
  publicWsBase: "ws://127.0.0.1:8080",
  scylla: {
    contactPoints: [],
    localDataCenter: "dc",
    keyspace: "k",
    replicationFactor: 1,
  },
  changePollMs: 200,
  changeLogTtlSeconds: 3600,
  persistedSubscriptionTtlSeconds: 86400,
  heartbeatGcIntervalSeconds: 12,
  validateRegistrations: false,
} as RegistryConfig;

const LABELS = [
  "Studio Camera 1",
  "camera (spare)",
  "Microphone",
  "50% off*",
  "50% off!",
  "a,b",
  "path\\to",
  "what?",
  "whatx",
  "ÉCLAIR",
  "R&D #1",
  "a+b",
  "x=y",
];

async function make() {
  const store = new InMemoryRegistryStore();
  for (const label of LABELS) {
    await store.upsertResource(
      "nodes",
      cassandra.types.Uuid.fromString(randomUUID()),
      "v1.3",
      JSON.stringify({
        id: randomUUID(),
        version: "1:1",
        label,
        description: "",
        tags: {},
      }),
    );
  }
  const app = await createApp({
    config,
    store,
    subs: new SubscriptionManager(config, store),
    logger: false,
  });
  return app;
}

/** Runs the page's own script and types `text` into its search box, returning the query.rql it submits. */
async function submittedRql(
  app: Awaited<ReturnType<typeof make>>,
  text: string,
) {
  const html = (
    await app.inject({
      method: "GET",
      url: "/x-nmos/query/v1.3/nodes",
      headers: { accept: BROWSER },
    })
  ).body;
  const script = /<script nonce="[^"]+">([^]*?)<\/script>/.exec(html)![1];
  const q = { value: text, disabled: false };
  const r = { value: "", disabled: true };
  let onSubmit: (() => void) | undefined;
  const form = {
    hidden: true,
    addEventListener: (_e: string, fn: () => void) => (onSubmit = fn),
    querySelector: (sel: string) => (sel === "input[name=q]" ? q : r),
  };
  vm.runInNewContext(script, {
    document: {
      getElementById: (id: string) => (id === "sform" ? form : null),
      querySelectorAll: () => [],
    },
    localStorage: { getItem: () => null, setItem: () => {} },
    location: { search: "", pathname: "/", replace: () => {} },
    URLSearchParams,
  });
  expect(form.hidden, "the script reveals the form").toBe(false);
  onSubmit!();
  return { rql: r.disabled ? null : r.value, qSent: !q.disabled };
}

/** What a browser sends for that RQL (form-encoded), and what the route returns. */
async function search(app: Awaited<ReturnType<typeof make>>, text: string) {
  const { rql, qSent } = await submittedRql(app, text);
  expect(qSent, "the raw search text itself is not submitted").toBe(false);
  const qs =
    rql === null ? "" : new URLSearchParams({ "query.rql": rql }).toString();
  const res = await app.inject({
    method: "GET",
    url: `/x-nmos/query/v1.3/nodes?${qs}`,
  });
  expect(
    res.statusCode,
    `${JSON.stringify(text)} -> ${rql}: ${res.body.slice(0, 120)}`,
  ).toBe(200);
  return (res.json() as { label: string }[]).map((n) => n.label).sort();
}

describe("label search box: typed text -> RQL -> results", () => {
  const cases: [string, string[]][] = [
    ["cam", ["Studio Camera 1", "camera (spare)"]],
    ["CAMERA", ["Studio Camera 1", "camera (spare)"]],
    ["  cam  ", ["Studio Camera 1", "camera (spare)"]],
    ["(spare)", ["camera (spare)"]],
    ["a,b", ["a,b"]],
    ["50%", ["50% off!", "50% off*"]],
    ["off*", ["50% off*"]], // a typed * is a star, not a wildcard
    ["what?", ["what?"]], // and so is ?
    ["path\\to", ["path\\to"]],
    ["éclair", ["ÉCLAIR"]],
    ["&D #", ["R&D #1"]],
    ["a+b", ["a+b"]],
    ["x=y", ["x=y"]],
    ["nothing like this", []],
  ];
  for (const [text, expected] of cases) {
    it(`finds ${JSON.stringify(text)}`, async () => {
      const app = await make();
      expect(await search(app, text)).toEqual([...expected].sort());
      await app.close();
    });
  }

  it("an empty box submits no query, so everything is listed", async () => {
    const app = await make();
    expect(await search(app, "")).toEqual([...LABELS].sort());
    await app.close();
  });
});

describe("searchTerm (re-filling the box)", () => {
  it("recovers what the box wrote", () => {
    expect(searchTerm("like(label,*cam*)")).toBe("cam");
    expect(searchTerm("like(label,*a%2Cb*)")).toBe("a,b");
    expect(searchTerm("like(label,*off%5C**)")).toBe("off*");
    expect(searchTerm("like(label,*path%5C%5Cto*)")).toBe("path\\to");
    expect(searchTerm("like(label,**)")).toBe("");
  });

  it("leaves hand-written queries to the RQL box", () => {
    for (const q of [
      "eq(label,cam)",
      "like(label,cam*)",
      "like(label,*a*b*)",
      "like(hostname,*cam*)",
      "and(like(label,*cam*),eq(a,b))",
      "",
      "like(label,*%E0%A4%A*)",
    ]) {
      expect(searchTerm(q), q).toBe("");
    }
  });
});

describe("search form markup", () => {
  async function page(url: string) {
    const app = await make();
    const res = await app.inject({
      method: "GET",
      url,
      headers: { accept: BROWSER },
    });
    await app.close();
    return res.body;
  }

  it("is on every collection page, hidden until the script runs", async () => {
    for (const c of [
      "nodes",
      "devices",
      "sources",
      "flows",
      "senders",
      "receivers",
    ]) {
      expect(await page(`/x-nmos/query/v1.3/${c}`), c).toMatch(
        /<form id="sform"[^>]* hidden>/,
      );
    }
  });

  it("is not on index pages, single resources or the landing page", async () => {
    for (const u of ["/", "/x-nmos", "/x-nmos/query/v1.3"]) {
      expect(await page(u), u).not.toContain('id="sform"');
    }
  });

  it("carries the other parameters but not the old query or the paging cursor", async () => {
    const b = await page(
      "/x-nmos/query/v1.3/nodes?paging.limit=10&paging.order=create&paging.since=1:1&label=a&query.rql=like(label,*cam*)",
    );
    const form = /<form id="sform"[^]*?<\/form>/.exec(b)![0];
    expect(form).toContain('name="paging.limit" value="10"');
    expect(form).toContain('name="paging.order" value="create"');
    expect(form).toContain('name="label" value="a"');
    expect(form).not.toContain("paging.since");
    expect(form).not.toMatch(/name="query.rql" value=/);
    expect(form).toContain('name="q" value="cam"');
  });

  it("escapes the re-filled text", async () => {
    const b = await page(
      "/x-nmos/query/v1.3/nodes?query.rql=" +
        encodeURIComponent('like(label,*"><script>x*)'),
    );
    const form = /<form id="sform"[^]*?<\/form>/.exec(b)![0];
    expect(form).not.toContain("<script>");
    expect(form).toContain("&quot;&gt;&lt;script&gt;");
  });
});

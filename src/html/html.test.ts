/**
 * Tests for HTML content negotiation and rendering.
 */
import vm from "node:vm";
import { describe, expect, it } from "vitest";
import cassandra from "cassandra-driver";
import type { RegistryConfig } from "../config.js";
import { createApp } from "../http/createApp.js";
import { InMemoryRegistryStore } from "../store/inMemoryRegistryStore.js";
import { SubscriptionManager } from "../subscriptions/subscriptionManager.js";
import { renderJson, safeHttpUrl } from "./jsonView.js";
import { prefersHtml } from "./negotiate.js";

const BROWSER_ACCEPT =
  "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8";

function testConfig(): RegistryConfig {
  return {
    host: "127.0.0.1",
    port: 8080,
    supportedApiVersions: ["v1.2", "v1.3"],
    queryApiSourceId: "aaaaaaaa-bbbb-4ccc-bddd-eeeeeeeeeeee",
    publicHttpBase: "http://127.0.0.1:8080",
    publicWsBase: "ws://127.0.0.1:8080",
    scylla: {
      contactPoints: ["127.0.0.1"],
      localDataCenter: "datacenter1",
      keyspace: "nmos_registry",
      replicationFactor: 1,
    },
    changePollMs: 200,
    changeLogTtlSeconds: 3600,
    persistedSubscriptionTtlSeconds: 86400,
    heartbeatGcIntervalSeconds: 12,
    // These tests register minimal payloads; schema validation has its own tests.
    validateRegistrations: false,
  };
}

async function makeApp() {
  const config = testConfig();
  const store = new InMemoryRegistryStore();
  const subs = new SubscriptionManager(config, store);
  return createApp({ config, store, subs, logger: false });
}

describe("prefersHtml", () => {
  it("is true for browser Accept headers", () => {
    expect(prefersHtml(BROWSER_ACCEPT)).toBe(true);
    expect(prefersHtml("text/html")).toBe(true);
  });
  it("is false for API clients", () => {
    expect(prefersHtml(undefined)).toBe(false);
    expect(prefersHtml("*/*")).toBe(false);
    expect(prefersHtml("application/json")).toBe(false);
    expect(prefersHtml("application/json, text/plain, */*")).toBe(false);
    expect(prefersHtml("text/html, application/json")).toBe(false);
    expect(prefersHtml("text/html;q=0.5, application/json")).toBe(false);
    expect(prefersHtml("text/html;q=0")).toBe(false);
  });
});

describe("renderJson", () => {
  const ctx = { queryBase: "/x-nmos/query/v1.3", resourceType: "devices" };

  it("escapes untrusted content", () => {
    const html = renderJson(
      { label: '<script>alert(1)</script>"><img src=x onerror=y>' },
      ctx,
    );
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("<img");
    expect(html).toContain("&lt;script&gt;");
  });

  it("links only http(s) URLs", () => {
    const html = renderJson(
      {
        href: "http://example.com/a?b=1&c=2",
        bad: "javascript:alert(1)",
        ws: "ws://example.com/x",
        data: "data:text/html,<b>",
      },
      ctx,
    );
    expect(html).toContain('href="http://example.com/a?b=1&amp;c=2"');
    expect(html).not.toContain('href="javascript');
    expect(html).not.toContain('href="ws:');
    expect(html).not.toContain('href="data:');
    expect(safeHttpUrl("javascript:alert(1)")).toBeNull();
    expect(safeHttpUrl("http://a b/")).toBeNull();
  });

  it("links host/port/protocol endpoint objects", () => {
    const html = renderJson(
      {
        api: {
          endpoints: [{ host: "10.0.0.5", port: 8080, protocol: "http" }],
        },
      },
      ctx,
    );
    expect(html).toContain('href="http://10.0.0.5:8080/"');
    expect(
      renderJson({ host: "evil.com/<x>", port: 1, protocol: "http" }, ctx),
    ).not.toContain("href=");
  });

  it("links UUID references to Query API resources", () => {
    const id = "9126cc2f-4c26-4c9b-a6cd-93c4381c9be5";
    const html = renderJson({ node_id: id, id, senders: [id] }, ctx);
    expect(html).toContain(`href="/x-nmos/query/v1.3/nodes/${id}"`);
    expect(html).toContain(`href="/x-nmos/query/v1.3/senders/${id}"`);
    expect(html.match(/class="s ref"/g)?.length).toBe(2);
  });

  it("does not link references without a Query context", () => {
    const id = "9126cc2f-4c26-4c9b-a6cd-93c4381c9be5";
    expect(
      renderJson({ node_id: id }, { queryBase: null, resourceType: null }),
    ).not.toContain("href=");
  });
});

describe("HTML views over HTTP", () => {
  async function seed(app: Awaited<ReturnType<typeof makeApp>>) {
    const nodeId = cassandra.types.Uuid.random().toString();
    const deviceId = cassandra.types.Uuid.random().toString();
    await app.inject({
      method: "POST",
      url: "/x-nmos/registration/v1.3/resource",
      payload: {
        type: "node",
        data: {
          id: nodeId,
          label: "<b>node</b>",
          version: "1:0",
          href: "http://10.0.0.5/",
        },
      },
    });
    await app.inject({
      method: "POST",
      url: "/x-nmos/registration/v1.3/resource",
      payload: {
        type: "device",
        data: {
          id: deviceId,
          label: "dev",
          node_id: nodeId,
          controls: [
            { href: "http://10.0.0.5/x-nmos/connection/v1.1/", type: "urn:x" },
          ],
        },
      },
    });
    return { nodeId, deviceId };
  }

  it("returns JSON by default and for API clients, with Vary: Accept", async () => {
    const app = await makeApp();
    await seed(app);
    for (const accept of [undefined, "*/*", "application/json"]) {
      const res = await app.inject({
        method: "GET",
        url: "/x-nmos/query/v1.3/nodes",
        headers: accept ? { accept } : {},
      });
      expect(res.statusCode).toBe(200);
      expect(res.headers["content-type"]).toMatch(/^application\/json/);
      expect(res.headers.vary).toMatch(/Accept/i);
      expect(Array.isArray(res.json())).toBe(true);
    }
    await app.close();
  });

  it("returns an HTML collection page to browsers", async () => {
    const app = await makeApp();
    const { nodeId } = await seed(app);
    const res = await app.inject({
      method: "GET",
      url: "/x-nmos/query/v1.3/nodes?paging.limit=10",
      headers: { accept: BROWSER_ACCEPT },
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toMatch(/^text\/html/);
    expect(res.headers["content-security-policy"]).toMatch(
      /script-src 'nonce-/,
    );
    expect(res.headers.vary).toMatch(/Accept/i);
    expect(res.body).toContain("<!DOCTYPE html>");
    expect(res.body).toContain("&lt;b&gt;node&lt;/b&gt;");
    expect(res.body).not.toContain("<b>node</b>");
    expect(res.body).toContain(`/x-nmos/query/v1.3/nodes/${nodeId}`);
    expect(res.body).toContain('name="query.rql"');
    expect(res.body).toContain('rel="next"');
    // current query is reflected in the form
    expect(res.body).toMatch(/<option value="10" selected>/);
    await app.close();
  });

  it("renders resource pages with cross-links and control URLs", async () => {
    const app = await makeApp();
    const { nodeId, deviceId } = await seed(app);
    const res = await app.inject({
      method: "GET",
      url: `/x-nmos/query/v1.3/devices/${deviceId}`,
      headers: { accept: "text/html" },
    });
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain(`href="/x-nmos/query/v1.3/nodes/${nodeId}"`);
    expect(res.body).toContain(
      'href="http://10.0.0.5/x-nmos/connection/v1.1/"',
    );
    await app.close();
  });

  it("shows ancestry controls only for sources and flows", async () => {
    const app = await makeApp();
    const get = (c: string) =>
      app.inject({
        method: "GET",
        url: `/x-nmos/query/v1.3/${c}`,
        headers: { accept: "text/html" },
      });
    expect((await get("sources")).body).toContain("query.ancestry_id");
    expect((await get("nodes")).body).not.toContain("query.ancestry_id");
    await app.close();
  });

  it("renders index pages and errors as HTML for browsers only", async () => {
    const app = await makeApp();
    const idx = await app.inject({
      method: "GET",
      url: "/x-nmos/query",
      headers: { accept: "text/html" },
    });
    expect(idx.headers["content-type"]).toMatch(/^text\/html/);
    expect(idx.body).toContain('href="/x-nmos/query/v1.3/"');

    const bad = await app.inject({
      method: "GET",
      url: "/x-nmos/query/v1.3/nodes?query.rql=eq(a,",
      headers: { accept: "text/html" },
    });
    expect(bad.statusCode).toBe(400);
    expect(bad.headers["content-type"]).toMatch(/^text\/html/);
    expect(bad.body).toContain("400");

    const json = await app.inject({
      method: "GET",
      url: "/x-nmos/query/v1.3/nodes?query.rql=eq(a,",
    });
    expect(json.statusCode).toBe(400);
    expect(json.json()).toMatchObject({ code: 400 });
    await app.close();
  });

  it("never returns HTML for non-GET requests or outside /x-nmos", async () => {
    const app = await makeApp();
    const post = await app.inject({
      method: "POST",
      url: "/x-nmos/registration/v1.3/resource",
      headers: { accept: "text/html" },
      payload: { type: "node", data: { id: "nope" } },
    });
    expect(post.headers["content-type"]).toMatch(/^application\/json/);
    const other = await app.inject({
      method: "GET",
      url: "/nothing",
      headers: { accept: "text/html" },
    });
    expect(other.headers["content-type"]).toMatch(/^application\/json/);
    await app.close();
  });
});

describe("site root", () => {
  it("lists the hosted services as JSON for API clients", async () => {
    const app = await makeApp();
    const res = await app.inject({ method: "GET", url: "/" });
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toMatch(/^application\/json/);
    expect(res.headers.vary).toMatch(/Accept/i);
    expect(res.json()).toEqual(["x-nmos/"]);
    await app.close();
  });

  it("serves a landing page to browsers linking every supported API version, newest first", async () => {
    const app = await makeApp();
    const res = await app.inject({
      method: "GET",
      url: "/",
      headers: { accept: BROWSER_ACCEPT },
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toMatch(/^text\/html/);
    const b = res.body;
    expect(b).toContain("NMOS Registry");
    for (const v of ["v1.2", "v1.3"]) {
      expect(b).toContain(`Query API ${v}`);
      expect(b).toContain(`Registration API ${v}`);
      for (const c of [
        "nodes",
        "devices",
        "sources",
        "flows",
        "senders",
        "receivers",
        "subscriptions",
      ]) {
        expect(b).toContain(`href="/x-nmos/query/${v}/${c}"`);
      }
    }
    expect(b.indexOf("Query API v1.3")).toBeLessThan(
      b.indexOf("Query API v1.2"),
    );
    expect(b).toContain('href="/x-nmos"');
    expect(b).toContain('href="/healthz"');
    // the root is the current page, so its breadcrumb is not a link
    expect(b).toContain("<span>Home</span>");
    await app.close();
  });

  it("makes Home link to the root from every other page", async () => {
    const app = await makeApp();
    for (const url of ["/x-nmos", "/x-nmos/query/v1.3/nodes"]) {
      const res = await app.inject({
        method: "GET",
        url,
        headers: { accept: BROWSER_ACCEPT },
      });
      expect(res.body).toContain('<a href="/">Home</a>');
    }
    const idx = await app.inject({
      method: "GET",
      url: "/x-nmos/query",
      headers: { accept: BROWSER_ACCEPT },
    });
    expect(idx.body).toContain('<a href="/x-nmos">x-nmos</a>');
    await app.close();
  });
});

describe("page size control", () => {
  const get = async (url: string) => {
    const app = await makeApp();
    const res = await app.inject({
      method: "GET",
      url,
      headers: { accept: BROWSER_ACCEPT },
    });
    await app.close();
    return res.body;
  };

  it("shows the effective page size, the default when none is given", async () => {
    const b = await get("/x-nmos/query/v1.3/nodes");
    expect(b).toMatch(
      /<select class="pszsel" name="paging.limit"[^>]*>[^]*?<option value="50" selected>/,
    );
  });

  it("keeps the query panel closed for a bare page size, and opens it for a real query", async () => {
    expect(await get("/x-nmos/query/v1.3/nodes?paging.limit=10")).toContain(
      '<details class="tools"><summary>',
    );
    expect(await get("/x-nmos/query/v1.3/nodes")).toContain(
      '<details class="tools"><summary>',
    );
    for (const q of [
      "query.rql=eq(label,a)",
      "label=a",
      "paging.order=create",
    ]) {
      expect(
        await get(`/x-nmos/query/v1.3/nodes?paging.limit=10&${q}`),
      ).toContain('<details class="tools" open>');
    }
  });

  it("offers an unusual size that is in effect", async () => {
    const b = await get("/x-nmos/query/v1.3/nodes?paging.limit=7");
    expect(b).toMatch(/<option value="7" selected>/);
  });

  it("carries every other parameter through the form, but not the old limit", async () => {
    const b = await get(
      "/x-nmos/query/v1.3/nodes?paging.limit=10&query.rql=eq(label,a)&hostname=h1",
    );
    const form = /<form class="psz"[^>]*>([^]*?)<\/form>/.exec(b)?.[1] ?? "";
    expect(form).toContain('name="query.rql" value="eq(label,a)"');
    expect(form).toContain('name="hostname" value="h1"');
    expect(form).not.toMatch(/<input type="hidden" name="paging.limit"/);
  });

  it("escapes carried values", async () => {
    const b = await get("/x-nmos/query/v1.3/nodes?label=%22%3E%3Cscript%3E");
    const form = /<form class="psz"[^>]*>([^]*?)<\/form>/.exec(b)?.[1] ?? "";
    expect(form).not.toContain("<script>");
    expect(form).toContain("&quot;&gt;&lt;script&gt;");
  });

  it("has a no-JavaScript fallback and is absent from non-collection pages", async () => {
    const b = await get("/x-nmos/query/v1.3/nodes");
    expect(b).toContain("<noscript><button");
    expect(await get("/x-nmos/query/v1.3")).not.toContain('class="psz"');
    expect(await get("/")).not.toContain('class="psz"');
  });

  describe("the remembered size (page script)", () => {
    /** Runs the page's own inline script against a stub DOM and reports what it did. */
    async function run(opts: {
      stored: string | null;
      search: string;
      selected: string;
    }) {
      const b = await get("/x-nmos/query/v1.3/nodes");
      const script = /<script nonce="[^"]+">([^]*?)<\/script>/.exec(b)![1];
      const log: string[] = [];
      const store: Record<string, string> =
        opts.stored === null ? {} : { "nmos.pageLimit": opts.stored };
      let onChange: (() => void) | undefined;
      const select = {
        value: opts.selected,
        form: { submit: () => log.push("submit") },
        addEventListener: (_e: string, fn: () => void) => (onChange = fn),
      };
      const sandbox = {
        document: {
          getElementById: () => null,
          querySelectorAll: (sel: string) =>
            sel === ".pszsel" ? [select] : [],
        },
        localStorage: {
          getItem: (k: string) => store[k] ?? null,
          setItem: (k: string, v: string) => {
            store[k] = v;
          },
        },
        location: {
          search: opts.search,
          pathname: "/x-nmos/query/v1.3/nodes",
          replace: (u: string) => log.push(`replace ${u}`),
        },
        URLSearchParams,
      };
      vm.runInNewContext(script, sandbox);
      return {
        log,
        store,
        change: (v: string) => {
          select.value = v;
          onChange?.();
        },
      };
    }

    it("applies a remembered size to a page that does not set one", async () => {
      const r = await run({ stored: "100", search: "", selected: "50" });
      expect(r.log).toEqual([
        "replace /x-nmos/query/v1.3/nodes?paging.limit=100",
      ]);
    });

    it("keeps the other parameters when it applies it", async () => {
      const r = await run({
        stored: "100",
        search: "?label=a",
        selected: "50",
      });
      expect(r.log).toEqual([
        "replace /x-nmos/query/v1.3/nodes?label=a&paging.limit=100",
      ]);
    });

    it("does nothing when the URL already sets a size, or it matches, or nothing is remembered, or the value is junk", async () => {
      expect(
        (
          await run({
            stored: "100",
            search: "?paging.limit=25",
            selected: "25",
          })
        ).log,
      ).toEqual([]);
      expect(
        (await run({ stored: "50", search: "", selected: "50" })).log,
      ).toEqual([]);
      expect(
        (await run({ stored: null, search: "", selected: "50" })).log,
      ).toEqual([]);
      expect(
        (await run({ stored: "<x>", search: "", selected: "50" })).log,
      ).toEqual([]);
    });

    it("remembers a new choice and reloads with it", async () => {
      const r = await run({ stored: null, search: "", selected: "50" });
      r.change("250");
      expect(r.store["nmos.pageLimit"]).toBe("250");
      expect(r.log).toEqual(["submit"]);
    });
  });
});

describe("RQL examples on collection pages", () => {
  it("offers examples that use attributes the collection has", async () => {
    const app = await makeApp();
    const page = async (c: string) =>
      (
        await app.inject({
          method: "GET",
          url: `/x-nmos/query/v1.3/${c}`,
          headers: { accept: BROWSER_ACCEPT },
        })
      ).body;
    expect(await page("nodes")).toContain("in(hostname,(host-a,host-b))");
    expect(await page("nodes")).not.toContain("urn:x-nmos:transport");
    expect(await page("senders")).toContain("urn:x-nmos:transport:rtp.mcast");
    expect(await page("sources")).toContain("urn:x-nmos:format:video");
    expect(await page("devices")).toContain("urn:x-nmos:device:generic");
    for (const c of [
      "nodes",
      "devices",
      "sources",
      "flows",
      "senders",
      "receivers",
    ]) {
      expect(await page(c)).toContain("eq(label,my-label)");
    }
    await app.close();
  });
});

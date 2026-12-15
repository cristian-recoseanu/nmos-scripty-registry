/**
 * Tests for HTML content negotiation and rendering.
 */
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

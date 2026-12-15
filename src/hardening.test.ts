/**
 * Tests for the hardening fixes: input validation, subscription limits/expiry,
 * cross-instance subscription deletion, Registration API origin guard and poller overlap.
 */
import cassandra from "cassandra-driver";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WebSocket } from "ws";
import type { RegistryConfig } from "./config.js";
import { createApp } from "./http/createApp.js";
import { validateSubscriptionRequest } from "./query/subscriptionRequest.js";
import { InMemoryRegistryStore } from "./store/inMemoryRegistryStore.js";
import { ChangePoller } from "./subscriptions/changePoller.js";
import { SubscriptionManager } from "./subscriptions/subscriptionManager.js";

function testConfig(over: Partial<RegistryConfig> = {}): RegistryConfig {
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
    ...over,
  };
}

async function makeApp(
  over: Partial<RegistryConfig> = {},
  store = new InMemoryRegistryStore(),
) {
  const config = testConfig(over);
  const subs = new SubscriptionManager(config, store);
  const app = await createApp({ config, store, subs, logger: false });
  return { app, subs, store, config };
}

const QUERY = "/x-nmos/query/v1.3";
const REG = "/x-nmos/registration/v1.3/resource";
const uuid = () => cassandra.types.Uuid.random().toString();

function mockWs(): WebSocket {
  return {
    OPEN: 1,
    readyState: 1,
    send: () => {},
    on: () => {},
    close: () => {},
  } as unknown as WebSocket;
}

afterEach(() => {
  vi.useRealTimers();
});

describe("A1: registration type lookup", () => {
  it("rejects prototype property names as resource types", async () => {
    const { app } = await makeApp();
    for (const type of [
      "constructor",
      "__proto__",
      "toString",
      "hasOwnProperty",
    ]) {
      const res = await app.inject({
        method: "POST",
        url: REG,
        payload: { type, data: { id: uuid(), label: "x" } },
      });
      expect(res.statusCode, type).toBe(400);
    }
    const nonString = await app.inject({
      method: "POST",
      url: REG,
      payload: { type: ["node"], data: { id: uuid(), label: "x" } },
    });
    expect(nonString.statusCode).toBe(400);
    await app.close();
  });
});

describe("A3: paging parameter validation", () => {
  it("returns 400 for malformed paging.since / paging.until / paging.order", async () => {
    const { app } = await makeApp();
    for (const qs of [
      "paging.since=abc",
      "paging.until=1:2:3",
      "paging.since=1:",
      "paging.since=-1:0",
      "paging.until=1:1234567890",
      "paging.order=bogus",
    ]) {
      const res = await app.inject({
        method: "GET",
        url: `${QUERY}/nodes?${qs}`,
      });
      expect(res.statusCode, qs).toBe(400);
    }
    await app.close();
  });

  it("accepts valid values and treats empty values as absent", async () => {
    const { app } = await makeApp();
    for (const qs of [
      "paging.since=0:0&paging.until=5:5&paging.order=create",
      "paging.since=&paging.until=&paging.limit=&paging.order=",
    ]) {
      const res = await app.inject({
        method: "GET",
        url: `${QUERY}/nodes?${qs}`,
      });
      expect(res.statusCode, qs).toBe(200);
    }
    const res = await app.inject({
      method: "GET",
      url: `${QUERY}/nodes?paging.limit=`,
    });
    expect(res.headers["x-paging-limit"]).toBe("50");
    await app.close();
  });
});

describe("A4: subscription request validation", () => {
  it("validateSubscriptionRequest", () => {
    expect(validateSubscriptionRequest(null)).not.toBeNull();
    expect(validateSubscriptionRequest([])).not.toBeNull();
    expect(validateSubscriptionRequest({})).toMatch(/resource_path/);
    const base = { resource_path: "/nodes" };
    expect(validateSubscriptionRequest(base)).toBeNull();
    expect(
      validateSubscriptionRequest({
        ...base,
        max_update_rate_ms: 100,
        persist: true,
        secure: false,
        authorization: false,
        params: {},
      }),
    ).toBeNull();
    for (const bad of [
      { max_update_rate_ms: "abc" },
      { max_update_rate_ms: -5 },
      { max_update_rate_ms: 1.5 },
      { max_update_rate_ms: 10_000_000 },
      { persist: "yes" },
      { secure: 1 },
      { authorization: null },
      { params: [1] },
      { params: "x" },
    ]) {
      expect(
        validateSubscriptionRequest({ ...base, ...bad }),
        JSON.stringify(bad),
      ).not.toBeNull();
    }
  });

  it("POST /subscriptions returns 400 for invalid bodies", async () => {
    const { app } = await makeApp();
    for (const payload of [
      { resource_path: "/nodes", max_update_rate_ms: "abc" },
      { resource_path: "/nodes", max_update_rate_ms: -5 },
      { resource_path: "/nodes", params: [1] },
      { resource_path: "/nodes", persist: "true" },
      { resource_path: "/bogus" },
    ]) {
      const res = await app.inject({
        method: "POST",
        url: `${QUERY}/subscriptions`,
        payload,
      });
      expect(res.statusCode, JSON.stringify(payload)).toBe(400);
    }
    await app.close();
  });
});

describe("C1: subscription limits and idle expiry", () => {
  it("refuses new subscriptions beyond maxSubscriptions with 503", async () => {
    const { app } = await makeApp({ maxSubscriptions: 3 });
    const post = () =>
      app.inject({
        method: "POST",
        url: `${QUERY}/subscriptions`,
        payload: { resource_path: "/nodes" },
      });
    for (let i = 0; i < 3; i++) expect((await post()).statusCode).toBe(201);
    const res = await post();
    expect(res.statusCode).toBe(503);
    expect(res.headers["retry-after"]).toBeDefined();
    await app.close();
  });

  it("discards a non-persistent subscription no client ever connects to", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { subs, store } = await makeApp({ subscriptionIdleTtlSeconds: 60 });
    const def = await subs.createSubscription({
      max_update_rate_ms: 100,
      persist: false,
      secure: false,
      authorization: false,
      resource_path: "/nodes",
      params: {},
      queryApiPathVersion: "v1.3",
    });
    expect(subs.list()).toHaveLength(1);

    vi.setSystemTime(Date.now() + 61_000);
    await subs.syncPersistedFromStore();
    expect(subs.list()).toHaveLength(0);
    expect(
      await store.getPersistedSubscription(
        cassandra.types.Uuid.fromString(def.id),
      ),
    ).toBeNull();
  });

  it("keeps a subscription alive once a client has attached", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { subs } = await makeApp({ subscriptionIdleTtlSeconds: 60 });
    const def = await subs.createSubscription({
      max_update_rate_ms: 100,
      persist: false,
      secure: false,
      authorization: false,
      resource_path: "/nodes",
      params: {},
      queryApiPathVersion: "v1.3",
    });
    expect(await subs.attachSocket(def.id, mockWs())).toBe(true);
    await Promise.resolve();

    vi.setSystemTime(Date.now() + 3600_000);
    await subs.refreshPersistedTtls();
    await subs.syncPersistedFromStore();
    expect(subs.list()).toHaveLength(1);
  });

  it("persistent subscriptions keep the full TTL", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { subs } = await makeApp({ subscriptionIdleTtlSeconds: 60 });
    await subs.createSubscription({
      max_update_rate_ms: 100,
      persist: true,
      secure: false,
      authorization: false,
      resource_path: "/nodes",
      params: {},
      queryApiPathVersion: "v1.3",
    });
    vi.setSystemTime(Date.now() + 3600_000);
    await subs.syncPersistedFromStore();
    expect(subs.list()).toHaveLength(1);
  });
});

describe("C3: failed subscription store write", () => {
  it("does not leave a ghost subscription behind", async () => {
    const store = new InMemoryRegistryStore();
    vi.spyOn(store, "savePersistedSubscription").mockRejectedValue(
      new Error("scylla down"),
    );
    const { app, subs } = await makeApp({}, store);
    const res = await app.inject({
      method: "POST",
      url: `${QUERY}/subscriptions`,
      payload: { resource_path: "/nodes" },
    });
    expect(res.statusCode).toBe(500);
    expect(subs.count()).toBe(0);
    await app.close();
  });
});

describe("A8: subscription endpoints", () => {
  it("returns an absolute-path Location independent of the request URL", async () => {
    const { app } = await makeApp();
    const res = await app.inject({
      method: "POST",
      url: `${QUERY}/subscriptions/?foo=bar`,
      payload: { resource_path: "/nodes" },
    });
    expect(res.statusCode).toBe(201);
    expect(res.headers.location).toBe(
      `${QUERY}/subscriptions/${(res.json() as { id: string }).id}`,
    );
    await app.close();
  });

  it("scopes GET and DELETE by id to the API path version", async () => {
    const { app } = await makeApp();
    const created = await app.inject({
      method: "POST",
      url: `${QUERY}/subscriptions`,
      payload: { resource_path: "/nodes" },
    });
    const id = (created.json() as { id: string }).id;
    const other = "/x-nmos/query/v1.2/subscriptions";
    expect(
      (await app.inject({ method: "GET", url: `${other}/${id}` })).statusCode,
    ).toBe(404);
    expect(
      (await app.inject({ method: "DELETE", url: `${other}/${id}` }))
        .statusCode,
    ).toBe(404);
    expect(
      (await app.inject({ method: "GET", url: `${QUERY}/subscriptions/${id}` }))
        .statusCode,
    ).toBe(200);
    expect(
      (
        await app.inject({
          method: "DELETE",
          url: `${QUERY}/subscriptions/${id}`,
        })
      ).statusCode,
    ).toBe(204);
    await app.close();
  });

  it("DELETE succeeds on an instance that has not yet synced the subscription", async () => {
    const store = new InMemoryRegistryStore();
    const a = await makeApp({}, store);
    const b = await makeApp({}, store);
    const created = await a.app.inject({
      method: "POST",
      url: `${QUERY}/subscriptions`,
      payload: { resource_path: "/nodes" },
    });
    const id = (created.json() as { id: string }).id;
    expect(b.subs.list()).toHaveLength(0);

    const del = await b.app.inject({
      method: "DELETE",
      url: `${QUERY}/subscriptions/${id}`,
    });
    expect(del.statusCode).toBe(204);
    expect(
      await store.getPersistedSubscription(cassandra.types.Uuid.fromString(id)),
    ).toBeNull();

    // instance A drops its local copy on its next sync
    await a.subs.syncPersistedFromStore();
    expect(a.subs.list()).toHaveLength(0);
    await a.app.close();
    await b.app.close();
  });
});

describe("D7: Registration API cross-origin write guard (opt-in)", () => {
  const node = () => ({
    type: "node",
    data: { id: uuid(), label: "n", version: "1:0" },
  });
  const blocking = (over: Partial<RegistryConfig> = {}) => ({
    registrationBlockCrossOriginWrites: true,
    ...over,
  });

  it("is off by default: any origin, including Origin: null, may write", async () => {
    const { app } = await makeApp();
    for (const origin of [undefined, "null", "https://anything.example"]) {
      const res = await app.inject({
        method: "POST",
        url: REG,
        headers: origin ? { origin } : {},
        payload: node(),
      });
      expect(res.statusCode, String(origin)).toBe(201);
    }
    await app.close();
  });

  it("when enabled, allows requests without an Origin header (Nodes)", async () => {
    const { app } = await makeApp(blocking());
    const res = await app.inject({ method: "POST", url: REG, payload: node() });
    expect(res.statusCode).toBe(201);
    await app.close();
  });

  it("when enabled, refuses browser writes from foreign and null origins", async () => {
    const { app } = await makeApp(blocking());
    for (const origin of ["https://evil.example", "null"]) {
      const post = await app.inject({
        method: "POST",
        url: REG,
        headers: { origin },
        payload: node(),
      });
      expect(post.statusCode, origin).toBe(403);
    }
    const del = await app.inject({
      method: "DELETE",
      url: `${REG}/nodes/${uuid()}`,
      headers: { origin: "https://evil.example" },
    });
    expect(del.statusCode).toBe(403);
    const health = await app.inject({
      method: "POST",
      url: `/x-nmos/registration/v1.3/health/nodes/${uuid()}`,
      headers: { origin: "https://evil.example" },
    });
    expect(health.statusCode).toBe(403);
    await app.close();
  });

  it("when enabled, allows same-origin and explicitly allowed origins", async () => {
    const { app } = await makeApp(
      blocking({ registrationAllowedOrigins: ["https://controller.example"] }),
    );
    const same = await app.inject({
      method: "POST",
      url: REG,
      headers: {
        origin: "http://registry.local:8080",
        host: "registry.local:8080",
      },
      payload: node(),
    });
    expect(same.statusCode).toBe(201);
    const allowed = await app.inject({
      method: "POST",
      url: REG,
      headers: { origin: "https://controller.example" },
      payload: node(),
    });
    expect(allowed.statusCode).toBe(201);
    await app.close();
  });

  it("when enabled, a wildcard allows all origins", async () => {
    const { app } = await makeApp(
      blocking({ registrationAllowedOrigins: ["*"] }),
    );
    const res = await app.inject({
      method: "POST",
      url: REG,
      headers: { origin: "https://anything.example" },
      payload: node(),
    });
    expect(res.statusCode).toBe(201);
    await app.close();
  });

  it("keeps CORS preflight and reads working for all origins (IS-04 requires CORS)", async () => {
    const { app } = await makeApp(blocking());
    const pre = await app.inject({
      method: "OPTIONS",
      url: REG,
      headers: {
        origin: "https://web.example",
        "access-control-request-method": "POST",
        "access-control-request-headers": "content-type",
      },
    });
    expect(pre.statusCode).toBe(200);
    expect(pre.headers["access-control-allow-origin"]).toBeDefined();
    expect(String(pre.headers["access-control-allow-methods"])).toMatch(/POST/);
    const get = await app.inject({
      method: "GET",
      url: `${QUERY}/nodes`,
      headers: { origin: "https://web.example" },
    });
    expect(get.statusCode).toBe(200);
    expect(get.headers["access-control-allow-origin"]).toBeDefined();
    await app.close();
  });
});

describe("B5a: change poller overlap", () => {
  it("does not dispatch events twice when polls overlap", async () => {
    class SlowStore extends InMemoryRegistryStore {
      override async fetchChangesAfter(
        ...args: Parameters<InMemoryRegistryStore["fetchChangesAfter"]>
      ) {
        await new Promise((r) => setTimeout(r, 30));
        return super.fetchChangesAfter(...args);
      }
    }
    const store = new SlowStore();
    const seen: string[] = [];
    const poller = new ChangePoller(
      store,
      { dispatchEvent: (ev) => void seen.push(ev.resource_id.toString()) },
      60_000,
    );
    const id = cassandra.types.Uuid.random();
    await store.upsertResource(
      "nodes",
      id,
      "v1.3",
      `{"id":"${id.toString()}","label":"a"}`,
    );

    await Promise.all([poller.poll(), poller.poll(), poller.poll()]);
    expect(seen).toEqual([id.toString()]);

    // and a later poll still works once the previous one has finished
    const id2 = cassandra.types.Uuid.random();
    await store.upsertResource(
      "nodes",
      id2,
      "v1.3",
      `{"id":"${id2.toString()}","label":"b"}`,
    );
    await poller.poll();
    expect(seen).toEqual([id.toString(), id2.toString()]);
  });
});

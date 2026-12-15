/**
 * End-to-end WebSocket tests against a real listening server and real `ws` clients:
 * liveness pings, the connection cap, and the proxy-header trust setting.
 */
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import type { RegistryConfig } from "../config.js";
import { InMemoryRegistryStore } from "../store/inMemoryRegistryStore.js";
import { SubscriptionManager } from "../subscriptions/subscriptionManager.js";
import { createApp } from "./createApp.js";

function config(over: Partial<RegistryConfig> = {}): RegistryConfig {
  return {
    host: "127.0.0.1",
    port: 0,
    supportedApiVersions: ["v1.3"],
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
    validateRegistrations: false,
    ...over,
  };
}

type App = Awaited<ReturnType<typeof createApp>>;
const apps: App[] = [];
const clients: WebSocket[] = [];

async function start(over: Partial<RegistryConfig> = {}) {
  const cfg = config(over);
  const store = new InMemoryRegistryStore();
  const app = await createApp({
    config: cfg,
    store,
    subs: new SubscriptionManager(cfg, store),
    logger: false,
  });
  await app.listen({ host: "127.0.0.1", port: 0 });
  apps.push(app);
  const port = (app.server.address() as { port: number }).port;
  return { app, port };
}

async function subscribe(app: App, headers: Record<string, string> = {}) {
  const res = await app.inject({
    method: "POST",
    url: "/x-nmos/query/v1.3/subscriptions",
    headers,
    payload: {
      max_update_rate_ms: 100,
      persist: true,
      resource_path: "/nodes",
      params: {},
    },
  });
  expect(res.statusCode).toBe(201);
  return res.json() as { id: string; ws_href: string };
}

function connect(
  port: number,
  id: string,
  opts: ConstructorParameters<typeof WebSocket>[2] = {},
) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?uid=${id}`, opts);
  clients.push(ws);
  const events: string[] = [];
  const closed = new Promise<number>((resolve) =>
    ws.on("close", (code) => {
      events.push("close");
      resolve(code);
    }),
  );
  const opened = new Promise<void>((resolve) => ws.on("open", () => resolve()));
  ws.on("error", () => {});
  return { ws, closed, opened, events };
}

afterEach(async () => {
  for (const c of clients.splice(0)) c.terminate();
  for (const a of apps.splice(0)) await a.close();
});

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("WebSocket liveness", () => {
  it("drops a client that never answers pings, and keeps one that does", async () => {
    const { app, port } = await start({ wsPingIntervalSeconds: 1 });
    const sub = await subscribe(app);

    const live = connect(port, sub.id); // `ws` answers pings automatically
    const dead = connect(port, sub.id, { autoPong: false });
    await Promise.all([live.opened, dead.opened]);

    const deadCode = await Promise.race([
      dead.closed,
      wait(5000).then(() => "timeout" as const),
    ]);
    expect(deadCode).not.toBe("timeout"); // the server terminated it
    expect(live.ws.readyState).toBe(WebSocket.OPEN);
  }, 15_000);

  it("never pings when the interval is 0", async () => {
    const { app, port } = await start({ wsPingIntervalSeconds: 0 });
    const sub = await subscribe(app);
    const c = connect(port, sub.id, { autoPong: false });
    await c.opened;
    await wait(2500);
    expect(c.ws.readyState).toBe(WebSocket.OPEN);
  }, 15_000);
});

describe("WebSocket connection cap", () => {
  it("refuses connections over the limit with 1013", async () => {
    const { app, port } = await start({ wsMaxConnections: 1 });
    const sub = await subscribe(app);
    const first = connect(port, sub.id);
    await first.opened;
    const second = connect(port, sub.id);
    expect(await second.closed).toBe(1013);
    expect(first.ws.readyState).toBe(WebSocket.OPEN);
  }, 15_000);

  it("rejects an unknown subscription with 1008 and a missing uid with 1008", async () => {
    const { port } = await start();
    const unknown = connect(port, "00000000-0000-4000-8000-00000000dead");
    expect(await unknown.closed).toBe(1008);
    const noUid = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    clients.push(noUid);
    noUid.on("error", () => {});
    expect(await new Promise((r) => noUid.on("close", (c) => r(c)))).toBe(1008);
  }, 15_000);
});

describe("X-Forwarded-Proto trust", () => {
  it("is ignored by default, so a client cannot make the registry advertise wss://", async () => {
    const { app } = await start();
    const sub = await subscribe(app, { "x-forwarded-proto": "https" });
    expect(sub.ws_href.startsWith("ws://")).toBe(true);
  });

  it("is honoured when the proxy is trusted", async () => {
    const { app } = await start({ trustProxy: true });
    const sub = await subscribe(app, { "x-forwarded-proto": "https" });
    expect(sub.ws_href.startsWith("wss://")).toBe(true);
    const plain = await subscribe(app, { "x-forwarded-proto": "http" });
    expect(plain.ws_href.startsWith("ws://")).toBe(true);
  });
});

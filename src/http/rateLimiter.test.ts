/**
 * Tests for the request rate limiter, alone and wired into the app.
 */
import { afterEach, describe, expect, it } from "vitest";
import type { RegistryConfig } from "../config.js";
import { InMemoryRegistryStore } from "../store/inMemoryRegistryStore.js";
import { SubscriptionManager } from "../subscriptions/subscriptionManager.js";
import { createApp } from "./createApp.js";
import { RateLimiter } from "./rateLimiter.js";

describe("RateLimiter", () => {
  it("allows up to the limit in a window, then refuses, then recovers in the next window", () => {
    let t = 1_000_000;
    const rl = new RateLimiter(3, 60_000, () => t);
    expect([1, 2, 3].map(() => rl.check("a").allowed)).toEqual([
      true,
      true,
      true,
    ]);
    const over = rl.check("a");
    expect(over.allowed).toBe(false);
    expect(over.retryAfterSeconds).toBe(60);
    t += 30_000;
    expect(rl.check("a").retryAfterSeconds).toBe(30);
    t += 30_000;
    expect(rl.check("a").allowed).toBe(true); // new window
  });

  it("counts clients separately", () => {
    const rl = new RateLimiter(1, 60_000, () => 0);
    expect(rl.check("a").allowed).toBe(true);
    expect(rl.check("b").allowed).toBe(true);
    expect(rl.check("a").allowed).toBe(false);
    expect(rl.check("b").allowed).toBe(false);
  });

  it("forgets expired clients so memory stays bounded", () => {
    let t = 0;
    const rl = new RateLimiter(5, 1000, () => t);
    for (let i = 0; i < 500; i++) rl.check(`ip${i}`);
    expect(rl.size).toBe(500);
    t += 5000;
    rl.check("fresh");
    expect(rl.size).toBe(1);
  });
});

function config(over: Partial<RegistryConfig> = {}): RegistryConfig {
  return {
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
    ...over,
  } as RegistryConfig;
}

const apps: Array<{ close(): Promise<unknown> }> = [];
afterEach(async () => {
  for (const a of apps.splice(0)) await a.close();
});

async function make(over: Partial<RegistryConfig> = {}) {
  const cfg = config(over);
  const store = new InMemoryRegistryStore();
  const app = await createApp({
    config: cfg,
    store,
    subs: new SubscriptionManager(cfg, store),
    logger: false,
  });
  apps.push(app);
  return app;
}

describe("rate limit in the app", () => {
  it("is off by default", async () => {
    const app = await make();
    for (let i = 0; i < 50; i++) {
      expect(
        (await app.inject({ method: "GET", url: "/x-nmos/query/v1.3/nodes" }))
          .statusCode,
      ).toBe(200);
    }
  });

  it("returns 429 in the NMOS error format with Retry-After once the limit is hit", async () => {
    const app = await make({ rateLimitPerMinute: 3 });
    const codes: number[] = [];
    for (let i = 0; i < 5; i++) {
      codes.push(
        (await app.inject({ method: "GET", url: "/x-nmos/query/v1.3/nodes" }))
          .statusCode,
      );
    }
    expect(codes).toEqual([200, 200, 200, 429, 429]);
    const res = await app.inject({
      method: "GET",
      url: "/x-nmos/query/v1.3/nodes",
    });
    expect(res.json()).toMatchObject({ code: 429, error: "Too many requests" });
    expect(Number(res.headers["retry-after"])).toBeGreaterThanOrEqual(1);
  });

  it("never throttles the health check", async () => {
    const app = await make({ rateLimitPerMinute: 1 });
    await app.inject({ method: "GET", url: "/x-nmos/query/v1.3/nodes" });
    for (let i = 0; i < 10; i++) {
      expect(
        (await app.inject({ method: "GET", url: "/healthz" })).statusCode,
      ).toBe(200);
    }
  });

  it("limits each client address separately, using the forwarded address only when trusted", async () => {
    const trusted = await make({ rateLimitPerMinute: 1, trustProxy: true });
    const get = (ip: string) =>
      trusted.inject({
        method: "GET",
        url: "/x-nmos/query/v1.3/nodes",
        headers: { "x-forwarded-for": ip },
      });
    expect((await get("10.0.0.1")).statusCode).toBe(200);
    expect((await get("10.0.0.2")).statusCode).toBe(200);
    expect((await get("10.0.0.1")).statusCode).toBe(429);

    // Untrusted: the header is ignored, so rotating it does not evade the limit.
    const untrusted = await make({ rateLimitPerMinute: 1 });
    const get2 = (ip: string) =>
      untrusted.inject({
        method: "GET",
        url: "/x-nmos/query/v1.3/nodes",
        headers: { "x-forwarded-for": ip },
      });
    expect((await get2("10.0.0.1")).statusCode).toBe(200);
    expect((await get2("10.0.0.2")).statusCode).toBe(429);
  });
});

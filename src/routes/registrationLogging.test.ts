/**
 * Registration bodies are client-controlled and can be large, so they must not reach the info log.
 * Also covers the liveness endpoint.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RegistryConfig } from "../config.js";
import { createApp } from "../http/createApp.js";
import logger from "../logger.js";
import { InMemoryRegistryStore } from "../store/inMemoryRegistryStore.js";
import { SubscriptionManager } from "../subscriptions/subscriptionManager.js";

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

afterEach(() => vi.restoreAllMocks());

async function make() {
  const store = new InMemoryRegistryStore();
  return createApp({
    config,
    store,
    subs: new SubscriptionManager(config, store),
    logger: false,
  });
}

describe("registration logging", () => {
  it("logs type and id at info, and the body only at debug", async () => {
    const info = vi.spyOn(logger, "info");
    const debug = vi.spyOn(logger, "debug");
    const app = await make();
    const secretish = "x".repeat(5000);
    const id = "3b8be755-08ff-452b-b217-c9151eb21193";
    await app.inject({
      method: "POST",
      url: "/x-nmos/registration/v1.3/resource",
      payload: { type: "node", data: { id, label: secretish, version: "1:0" } },
    });
    const infoText = JSON.stringify(info.mock.calls);
    expect(infoText).not.toContain(secretish);
    expect(infoText).toContain(id);
    expect(JSON.stringify(debug.mock.calls)).toContain(secretish);
    await app.close();
  });
});

describe("GET /healthz", () => {
  it("answers 200 JSON and is not served as an HTML page to browsers", async () => {
    const app = await make();
    const res = await app.inject({
      method: "GET",
      url: "/healthz",
      headers: { accept: "text/html" },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: "ok" });
    await app.close();
  });
});

/**
 * A registered resource cannot be moved to a different parent by re-registering it.
 */
import { describe, expect, it } from "vitest";
import type { RegistryConfig } from "../config.js";
import { createApp } from "../http/createApp.js";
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

const N1 = "3b8be755-08ff-452b-b217-c9151eb21193";
const N2 = "3b8be755-08ff-452b-b217-c9151eb21194";
const D1 = "9126cc2f-4c26-4c9b-a6cd-93c4381c9be5";
const D2 = "9126cc2f-4c26-4c9b-a6cd-93c4381c9be6";
const R = "0f1d2b7c-5d5a-4f0e-8a38-4c2d4f6d9a05";

async function make() {
  const store = new InMemoryRegistryStore();
  const app = await createApp({
    config,
    store,
    subs: new SubscriptionManager(config, store),
    logger: false,
  });
  const post = async (type: string, data: Record<string, unknown>) => {
    const r = await app.inject({
      method: "POST",
      url: "/x-nmos/registration/v1.3/resource",
      payload: { type, data: { label: "x", version: "1:1", ...data } },
    });
    return { status: r.statusCode, body: r.json() as { debug?: string } };
  };
  return { post };
}

describe("registration: parents cannot change", () => {
  it("rejects a Device re-registered under another Node, and keeps the original", async () => {
    const { post } = await make();
    await post("node", { id: N1 });
    await post("node", { id: N2 });
    expect((await post("device", { id: D1, node_id: N1 })).status).toBe(201);
    const moved = await post("device", { id: D1, node_id: N2 });
    expect(moved.status).toBe(400);
    expect(moved.body.debug).toContain(N1);
    expect(moved.body.debug).toContain(N2);
  });

  it("rejects a Receiver re-registered under another Device", async () => {
    const { post } = await make();
    await post("node", { id: N1 });
    await post("device", { id: D1, node_id: N1 });
    await post("device", { id: D2, node_id: N1 });
    expect((await post("receiver", { id: R, device_id: D1 })).status).toBe(201);
    expect((await post("receiver", { id: R, device_id: D2 })).status).toBe(400);
  });

  it("still accepts an update that keeps the same parent", async () => {
    const { post } = await make();
    await post("node", { id: N1 });
    expect((await post("device", { id: D1, node_id: N1 })).status).toBe(201);
    expect(
      (await post("device", { id: D1, node_id: N1, label: "renamed" })).status,
    ).toBe(200);
  });

  it("treats the parent id case-insensitively", async () => {
    const { post } = await make();
    await post("node", { id: N1 });
    await post("device", { id: D1, node_id: N1 });
    expect(
      (await post("device", { id: D1, node_id: N1.toUpperCase() })).status,
    ).toBe(200);
  });
});

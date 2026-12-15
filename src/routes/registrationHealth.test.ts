/**
 * Registering a Node counts as its first heartbeat (garbage collection only scans health records).
 */
import cassandra from "cassandra-driver";
import { describe, expect, it } from "vitest";
import type { RegistryConfig } from "../config.js";
import { createApp } from "../http/createApp.js";
import { InMemoryRegistryStore } from "../store/inMemoryRegistryStore.js";
import { SubscriptionManager } from "../subscriptions/subscriptionManager.js";

describe("Node registration creates a health record", () => {
  it("registers health with the node, and not for other resource types", async () => {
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
    const store = new InMemoryRegistryStore();
    const app = await createApp({
      config,
      store,
      subs: new SubscriptionManager(config, store),
      logger: false,
    });
    const nodeId = cassandra.types.Uuid.random();
    const post = (type: string, data: object) =>
      app.inject({
        method: "POST",
        url: "/x-nmos/registration/v1.3/resource",
        payload: { type, data },
      });
    expect(await store.getHealth(nodeId)).toBeNull();
    const res = await post("node", {
      id: nodeId.toString(),
      label: "n",
      version: "1:0",
    });
    expect(res.statusCode).toBe(201);
    expect(await store.getHealth(nodeId)).not.toBeNull();

    const devId = cassandra.types.Uuid.random();
    await post("device", {
      id: devId.toString(),
      label: "d",
      node_id: nodeId.toString(),
      version: "1:0",
    });
    expect(await store.getHealth(devId)).toBeNull();
    await app.close();
  });
});

/**
 * Registration API behaviour that conformance runs only touch in passing: rejecting bad bodies,
 * reading and deleting what was registered (with cascades), API-version clashes, and node health.
 */
import { describe, expect, it } from "vitest";
import type { RegistryConfig } from "../config.js";
import { createApp } from "../http/createApp.js";
import { InMemoryRegistryStore } from "../store/inMemoryRegistryStore.js";
import { SubscriptionManager } from "../subscriptions/subscriptionManager.js";

const config = {
  host: "127.0.0.1",
  port: 8080,
  supportedApiVersions: ["v1.2", "v1.3"],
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

const N = "3b8be755-08ff-452b-b217-c9151eb21193";
const D = "9126cc2f-4c26-4c9b-a6cd-93c4381c9be5";
const R = "0f1d2b7c-5d5a-4f0e-8a38-4c2d4f6d9a05";

async function make() {
  const store = new InMemoryRegistryStore();
  const app = await createApp({
    config,
    store,
    subs: new SubscriptionManager(config, store),
    logger: false,
  });
  const post = (payload: unknown, v = "v1.3") =>
    app.inject({
      method: "POST",
      url: `/x-nmos/registration/${v}/resource`,
      payload: payload as object,
    });
  const reg = (type: string, data: Record<string, unknown>, v = "v1.3") =>
    post({ type, data: { label: "x", version: "1:1", ...data } }, v);
  const req = (method: "GET" | "DELETE" | "POST", url: string) =>
    app.inject({ method, url: `/x-nmos/registration/v1.3${url}` });
  return { app, store, post, reg, req };
}

describe("registration: rejects bad requests", () => {
  it.each([
    ["no body fields", {}, "Invalid registration body"],
    ["no data", { type: "node" }, "Invalid registration body"],
    [
      "unknown type",
      { type: "bogus", data: { label: "x", id: N } },
      "Unknown resource type",
    ],
    ["no label", { type: "node", data: { id: N } }, "label is required"],
    [
      "non-string id",
      { type: "node", data: { label: "x", id: 7 } },
      "must be a string UUID",
    ],
    [
      "malformed id",
      { type: "node", data: { label: "x", id: "nope" } },
      "Invalid UUID in data.id",
    ],
  ])("%s -> 400", async (_name, body, message) => {
    const { post } = await make();
    const res = await post(body);
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toContain(message);
  });

  it("rejects a child whose parent field is missing or not a UUID", async () => {
    const { reg } = await make();
    await reg("node", { id: N });
    expect((await reg("device", { id: D })).statusCode).toBe(400);
    expect((await reg("device", { id: D, node_id: "nope" })).statusCode).toBe(
      400,
    );
  });

  it("rejects a child of an unregistered parent", async () => {
    const { reg } = await make();
    const res = await reg("receiver", { id: R, device_id: D });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toContain("unregistered device");
  }, 15_000);

  it("rejects a registration under a different API version than the resource already has (409)", async () => {
    const { reg } = await make();
    expect((await reg("node", { id: N }, "v1.3")).statusCode).toBe(201);
    const clash = await reg("node", { id: N }, "v1.2");
    expect(clash.statusCode).toBe(409);
    expect(clash.headers.location).toContain("/v1.3/");
  });
});

describe("registration: reading and deleting", () => {
  it("serves a registered resource and rejects the wrong version, an unknown id and a bad id", async () => {
    const { reg, req, app } = await make();
    await reg("node", { id: N });
    const ok = await req("GET", `/resource/nodes/${N}`);
    expect(ok.statusCode).toBe(200);
    expect(ok.json().id).toBe(N);
    expect(
      (
        await app.inject({
          method: "GET",
          url: `/x-nmos/registration/v1.2/resource/nodes/${N}`,
        })
      ).statusCode,
    ).toBe(409);
    expect((await req("GET", `/resource/nodes/${D}`)).statusCode).toBe(404);
    expect((await req("GET", "/resource/nodes/not-a-uuid")).statusCode).toBe(
      404,
    );
    expect((await req("GET", `/resource/bogus/${N}`)).statusCode).toBe(404);
  });

  it("deleting a Node removes its Devices and their children; deleting a Device removes its children", async () => {
    const { reg, req, store } = await make();
    await reg("node", { id: N });
    await reg("device", { id: D, node_id: N });
    await reg("receiver", { id: R, device_id: D });
    expect((await req("DELETE", `/resource/devices/${D}`)).statusCode).toBe(
      204,
    );
    expect(await store.listResources("receivers")).toHaveLength(0);
    expect(await store.listResources("devices")).toHaveLength(0);
    expect(await store.listResources("nodes")).toHaveLength(1);

    await reg("device", { id: D, node_id: N });
    await reg("receiver", { id: R, device_id: D });
    expect((await req("DELETE", `/resource/nodes/${N}`)).statusCode).toBe(204);
    for (const t of ["nodes", "devices", "receivers"] as const) {
      expect(await store.listResources(t)).toHaveLength(0);
    }
  });

  it("answers 404 deleting something that is not there, or with a bad id or type", async () => {
    const { req } = await make();
    expect((await req("DELETE", `/resource/nodes/${N}`)).statusCode).toBe(404);
    expect((await req("DELETE", "/resource/nodes/not-a-uuid")).statusCode).toBe(
      404,
    );
    expect((await req("DELETE", `/resource/bogus/${N}`)).statusCode).toBe(404);
  });
});

describe("registration: node health", () => {
  it("records a heartbeat for a registered Node and reads it back", async () => {
    const { reg, req } = await make();
    await reg("node", { id: N });
    const hb = await req("POST", `/health/nodes/${N}`);
    expect(hb.statusCode).toBe(200);
    expect(hb.json().health).toMatch(/^\d+$/);
    expect((await req("GET", `/health/nodes/${N}`)).statusCode).toBe(200);
  });

  it("answers 404 for an unknown Node, and 400 or 404 for a malformed id", async () => {
    const { req } = await make();
    expect((await req("POST", `/health/nodes/${N}`)).statusCode).toBe(404);
    expect((await req("POST", "/health/nodes/not-a-uuid")).statusCode).toBe(
      400,
    );
    expect((await req("GET", `/health/nodes/${N}`)).statusCode).toBe(404);
    expect((await req("GET", "/health/nodes/not-a-uuid")).statusCode).toBe(404);
  });
});

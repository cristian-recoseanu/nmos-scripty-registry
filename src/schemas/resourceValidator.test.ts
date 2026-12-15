/**
 * Tests for IS-04 schema validation, directly and through the Registration API.
 */
import { readFileSync } from "node:fs";
import cassandra from "cassandra-driver";
import { describe, expect, it } from "vitest";
import type { RegistryConfig } from "../config.js";
import { createApp } from "../http/createApp.js";
import { InMemoryRegistryStore } from "../store/inMemoryRegistryStore.js";
import type { ResourcePlural } from "../store/registryPort.js";
import { SubscriptionManager } from "../subscriptions/subscriptionManager.js";
import { ResourceValidator } from "./resourceValidator.js";

type Obj = Record<string, unknown>;
const fixture = (t: string): Obj =>
  JSON.parse(
    readFileSync(new URL(`./fixtures/v1.3_${t}.json`, import.meta.url), "utf8"),
  ) as Obj;

const TYPES: Array<[string, ResourcePlural]> = [
  ["node", "nodes"],
  ["device", "devices"],
  ["source", "sources"],
  ["flow", "flows"],
  ["sender", "senders"],
  ["receiver", "receivers"],
];

describe("ResourceValidator", () => {
  const v = new ResourceValidator();

  it("accepts the AMWA example resources", () => {
    for (const [single, plural] of TYPES) {
      expect(v.validate("v1.3", plural, fixture(single)), single).toEqual({
        ok: true,
      });
    }
  });

  it("rejects wrongly typed, missing and malformed fields with readable errors", () => {
    const bad: Obj = {
      ...fixture("node"),
      label: 5,
      version: 42,
      href: { a: 1 },
    };
    delete bad.hostname;
    const r = v.validate("v1.3", "nodes", bad);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    const text = r.errors.join("\n");
    expect(text).toMatch(/data\.label must be string/);
    expect(r.errors.length).toBeLessThanOrEqual(5);
  });

  it("rejects uppercase UUIDs (resolving the id-normalisation audit finding)", () => {
    const n = fixture("node");
    n.id = String(n.id).toUpperCase();
    expect(v.validate("v1.3", "nodes", n).ok).toBe(false);
  });

  it("rejects payloads that match no source/flow variant", () => {
    const f = fixture("flow");
    f.format = "urn:x-nmos:format:bogus";
    expect(v.validate("v1.3", "flows", f).ok).toBe(false);
  });

  it("does not validate API versions without schemas, nor odd version strings", () => {
    expect(v.supports("v1.3")).toBe(true);
    expect(v.supports("v9.9")).toBe(false);
    expect(v.supports("../../etc")).toBe(false);
    expect(v.validate("v9.9", "nodes", { garbage: true })).toEqual({
      ok: true,
    });
  });
});

function config(over: Partial<RegistryConfig> = {}): RegistryConfig {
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
    ...over,
  };
}

async function makeApp(over: Partial<RegistryConfig> = {}) {
  const cfg = config(over);
  const store = new InMemoryRegistryStore();
  const subs = new SubscriptionManager(cfg, store);
  return createApp({ config: cfg, store, subs, logger: false });
}

const post = (
  app: Awaited<ReturnType<typeof makeApp>>,
  type: string,
  data: Obj,
  version = "v1.3",
) =>
  app.inject({
    method: "POST",
    url: `/x-nmos/registration/${version}/resource`,
    payload: { type, data },
  });

describe("Registration API schema validation", () => {
  it("registers the full AMWA example chain and rejects each corrupted variant", async () => {
    const app = await makeApp();
    for (const [single] of TYPES) {
      const res = await post(app, single, fixture(single));
      expect(res.statusCode, `${single}: ${res.body}`).toBe(201);
    }
    for (const [single] of TYPES) {
      const bad = {
        ...fixture(single),
        id: cassandra.types.Uuid.random().toString(),
        label: 7,
      };
      const res = await post(app, single, bad);
      expect(res.statusCode, single).toBe(400);
      const body = res.json() as { code: number; error: string; debug: string };
      expect(body.error).toMatch(/does not conform to the IS-04 v1.3/);
      expect(body.debug).toMatch(/label/);
    }
    await app.close();
  });

  it("validates against the schema of the version in the URL", async () => {
    const app = await makeApp();
    // A v1.3 node without v1.3-only keys is a valid v1.2 node
    const res = await post(app, "node", fixture("node"), "v1.2");
    expect(res.statusCode).toBe(201);
    // 'authorization' is not required by either; but a missing required key fails on both
    const noHref = fixture("node");
    delete noHref.href;
    noHref.id = cassandra.types.Uuid.random().toString();
    expect((await post(app, "node", noHref, "v1.2")).statusCode).toBe(400);
    await app.close();
  });

  it("rejects uppercase ids, so the same resource cannot exist in two spellings", async () => {
    const app = await makeApp();
    await post(app, "node", fixture("node"));
    const upper = fixture("node");
    upper.id = String(upper.id).toUpperCase();
    expect((await post(app, "node", upper)).statusCode).toBe(400);
    await app.close();
  });

  it("can be disabled with validateRegistrations=false", async () => {
    const app = await makeApp({ validateRegistrations: false });
    const res = await post(app, "node", {
      id: cassandra.types.Uuid.random().toString(),
      label: 5,
    });
    expect(res.statusCode).toBe(201);
    await app.close();
  });

  it("serves downgraded resources through the Query API", async () => {
    const app = await makeApp();
    for (const [single] of TYPES) await post(app, single, fixture(single));
    const nodeId = fixture("node").id as string;
    const deviceId = fixture("device").id as string;

    const v13 = (
      await app.inject({
        method: "GET",
        url: `/x-nmos/query/v1.3/nodes/${nodeId}`,
      })
    ).json() as Obj;
    const v12 = (
      await app.inject({
        method: "GET",
        url: `/x-nmos/query/v1.2/nodes/${nodeId}`,
      })
    ).json() as Obj;
    // the example node carries authorization flags and attached_network_device (v1.3 keys)
    expect(JSON.stringify(v13)).toMatch(/"authorization"/);
    expect(JSON.stringify(v13)).toMatch(/attached_network_device/);
    expect(JSON.stringify(v12)).not.toMatch(/"authorization"/);
    expect(JSON.stringify(v12)).not.toMatch(/attached_network_device/);

    const dev12 = (
      await app.inject({
        method: "GET",
        url: `/x-nmos/query/v1.2/devices/${deviceId}`,
      })
    ).json() as Obj;
    expect(JSON.stringify(dev12)).not.toMatch(/"authorization"/);
    await app.close();
  });
});

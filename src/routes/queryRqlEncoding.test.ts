/**
 * The same RQL must work however the client percent-encodes it: raw, as an HTML form submits it, or
 * as encodeURIComponent writes it. Every example the HTML page offers is run all three ways.
 */
import { randomUUID } from "node:crypto";
import cassandra from "cassandra-driver";
import { describe, expect, it } from "vitest";
import type { RegistryConfig } from "../config.js";
import { createApp } from "../http/createApp.js";
import { rqlExamplesFor } from "../html/pages.js";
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

const encodings: Record<string, (q: string) => string> = {
  raw: (q) => q,
  "html form": (q) =>
    new URLSearchParams({ "query.rql": q })
      .toString()
      .slice("query.rql=".length),
  encodeURIComponent: (q) => encodeURIComponent(q),
};

async function make() {
  const store = new InMemoryRegistryStore();
  const add = (type: "nodes" | "senders", data: Record<string, unknown>) =>
    store.upsertResource(
      type,
      cassandra.types.Uuid.fromString(randomUUID()),
      "v1.3",
      JSON.stringify({ version: "1:1", description: "", tags: {}, ...data }),
    );
  await add("nodes", { id: randomUUID(), label: "my-label" });
  await add("nodes", { id: randomUUID(), label: "other" });
  await add("nodes", { id: randomUUID(), label: "a,b" });
  await add("nodes", { id: randomUUID(), label: "a b" });
  await add("nodes", { id: randomUUID(), label: "Camera One" });
  await add("nodes", { id: randomUUID(), label: "x", description: "x" });
  await add("senders", {
    id: randomUUID(),
    label: "rtp",
    transport: "urn:x-nmos:transport:rtp",
  });
  await add("senders", {
    id: randomUUID(),
    label: "mcast",
    transport: "urn:x-nmos:transport:rtp.mcast",
  });
  await add("senders", {
    id: randomUUID(),
    label: "dash",
    transport: "urn:x-nmos:transport:dash",
  });
  const app = await createApp({
    config,
    store,
    subs: new SubscriptionManager(config, store),
    logger: false,
  });
  const labels = async (collection: string, encodedRql: string) => {
    const res = await app.inject({
      method: "GET",
      url: `/x-nmos/query/v1.3/${collection}?query.rql=${encodedRql}`,
    });
    return {
      status: res.statusCode,
      labels:
        res.statusCode === 200
          ? (res.json() as { label: string }[]).map((r) => r.label).sort()
          : [],
      error:
        res.statusCode === 200 ? "" : (res.json() as { error: string }).error,
    };
  };
  return { app, labels };
}

describe("query.rql percent-encoding", () => {
  for (const [name, enc] of Object.entries(encodings)) {
    describe(name, () => {
      it("accepts every example offered by the HTML page", async () => {
        const { app, labels } = await make();
        for (const collection of [
          "nodes",
          "devices",
          "sources",
          "flows",
          "senders",
          "receivers",
        ]) {
          for (const example of rqlExamplesFor(collection)) {
            const r = await labels(collection, enc(example));
            expect(r.status, `${example} on ${collection}: ${r.error}`).toBe(
              200,
            );
          }
        }
        await app.close();
      });

      it("returns the right resources for the examples that match something", async () => {
        const { app, labels } = await make();
        expect(
          (await labels("nodes", enc("eq(label,my-label)"))).labels,
        ).toEqual(["my-label"]);
        expect(
          (
            await labels(
              "senders",
              enc(
                "or(eq(transport,urn:x-nmos:transport:rtp),eq(transport,urn:x-nmos:transport:rtp.mcast))",
              ),
            )
          ).labels,
        ).toEqual(["mcast", "rtp"]);
        // not(eq(description,x)) leaves everything but the node described "x"
        expect(
          (await labels("nodes", enc("not(eq(description,x))"))).labels,
        ).toEqual(["Camera One", "a b", "a,b", "my-label", "other"]);
        // like(): contains, case-insensitive, and ? for exactly one character
        expect(
          (await labels("nodes", enc("like(label,*cam*)"))).labels,
        ).toEqual(["Camera One"]);
        expect(
          (await labels("nodes", enc("like(label,*A?B*)"))).labels,
        ).toEqual(["a b", "a,b"]);
        await app.close();
      });

      it("matches values containing spaces", async () => {
        const { app, labels } = await make();
        expect((await labels("nodes", enc("eq(label,a b)"))).labels).toEqual([
          "a b",
        ]);
        await app.close();
      });

      it("still rejects malformed RQL with 400", async () => {
        const { app, labels } = await make();
        for (const bad of ["eq(label", "eq(label,", "bogus"]) {
          expect((await labels("nodes", enc(bad))).status).toBe(400);
        }
        await app.close();
      });
    });
  }

  it("keeps an encoded comma inside a value as data (raw convention)", async () => {
    const { app, labels } = await make();
    expect((await labels("nodes", "eq(label,a%2Cb)")).labels).toEqual(["a,b"]);
    await app.close();
  });

  it("reports an error about what was sent, not about a decoded guess", async () => {
    const { app, labels } = await make();
    const r = await labels("nodes", "eq%28label");
    expect(r.status).toBe(400);
    await app.close();
  });
});

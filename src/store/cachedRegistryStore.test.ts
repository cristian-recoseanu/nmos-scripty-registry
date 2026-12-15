/**
 * Tests for the in-memory read model (CachedRegistryStore).
 */
import cassandra from "cassandra-driver";
import { describe, expect, it, vi } from "vitest";
import { CachedRegistryStore } from "./cachedRegistryStore.js";
import { InMemoryRegistryStore } from "./inMemoryRegistryStore.js";
import type { ChangeEventRow, ResourcePlural } from "./registryPort.js";
import { newChangeKey } from "./timeBuckets.js";

const uuid = () => cassandra.types.Uuid.random();

function event(
  type: ResourcePlural,
  id: cassandra.types.Uuid,
  action: ChangeEventRow["action"] = "update",
): ChangeEventRow {
  const k = newChangeKey();
  return {
    hour_bucket: k.hourBucket,
    event_id: k.eventId,
    resource_type: type,
    resource_id: id,
    action,
    pre_json: null,
    post_json: null,
    resource_api_version: "v1.3",
  };
}

async function setup() {
  const inner = new InMemoryRegistryStore();
  const cache = new CachedRegistryStore(inner);
  await cache.load();
  return { inner, cache };
}

const labels = async (c: CachedRegistryStore, t: ResourcePlural) =>
  (await c.listResources(t))
    .map((r) => (JSON.parse(r.json) as { label: string }).label)
    .sort();

describe("CachedRegistryStore", () => {
  it("loads existing resources and serves lists without touching the store", async () => {
    const inner = new InMemoryRegistryStore();
    for (let i = 0; i < 20; i++) {
      await inner.upsertResource("nodes", uuid(), "v1.3", `{"label":"n${i}"}`);
    }
    const cache = new CachedRegistryStore(inner);
    await cache.load();
    const spy = vi.spyOn(inner, "listResources");
    expect(await cache.listResources("nodes")).toHaveLength(20);
    expect(await cache.listResources("devices")).toHaveLength(0);
    expect(spy).not.toHaveBeenCalled();
  });

  it("shows its own writes and deletes immediately", async () => {
    const { cache } = await setup();
    const id = uuid();
    const r = await cache.upsertResource("nodes", id, "v1.3", '{"label":"a"}');
    expect(r.created).toBe(true);
    expect(await labels(cache, "nodes")).toEqual(["a"]);
    await cache.upsertResource("nodes", id, "v1.3", '{"label":"b"}');
    expect(await labels(cache, "nodes")).toEqual(["b"]);
    expect(await cache.deleteResource("nodes", id)).toBe(true);
    expect(await labels(cache, "nodes")).toEqual([]);
  });

  it("follows writes made by another instance through change events", async () => {
    const { inner, cache } = await setup();
    const id = uuid();
    await inner.upsertResource("nodes", id, "v1.3", '{"label":"remote"}');
    expect(await labels(cache, "nodes")).toEqual([]); // not seen yet
    cache.applyChange(event("nodes", id, "create"));
    await cache.idle();
    expect(await labels(cache, "nodes")).toEqual(["remote"]);

    await inner.deleteResource("nodes", id);
    cache.applyChange(event("nodes", id, "delete"));
    await cache.idle();
    expect(await labels(cache, "nodes")).toEqual([]);
  });

  it("is correct even when events are stale, duplicated or out of order", async () => {
    const { inner, cache } = await setup();
    const id = uuid();
    await inner.upsertResource("nodes", id, "v1.3", '{"label":"v1"}');
    await inner.upsertResource("nodes", id, "v1.3", '{"label":"v2"}');
    // Events for both versions arrive, newest first, then the oldest again.
    const e1 = event("nodes", id, "create");
    const e2 = event("nodes", id, "update");
    for (const e of [e2, e1, e2, e1]) cache.applyChange(e);
    await cache.idle();
    expect(await labels(cache, "nodes")).toEqual(["v2"]);
  });

  it("reconcile repairs a change whose event was missed, then reports no differences", async () => {
    const { inner, cache } = await setup();
    const keep = uuid();
    const gone = uuid();
    await cache.upsertResource("nodes", keep, "v1.3", '{"label":"keep"}');
    await cache.upsertResource("nodes", gone, "v1.3", '{"label":"gone"}');
    // Changes made behind the cache's back, with no events:
    await inner.upsertResource("nodes", keep, "v1.3", '{"label":"changed"}');
    await inner.upsertResource("nodes", uuid(), "v1.3", '{"label":"new"}');
    await inner.deleteResource("nodes", gone);

    expect(await cache.reconcileOnce()).toBe(3);
    expect(await labels(cache, "nodes")).toEqual(["changed", "new"]);
    expect(await cache.reconcileOnce()).toBe(0);
  });

  it("indexes children by parent and follows a re-parenting update", async () => {
    const { cache } = await setup();
    const n1 = uuid();
    const n2 = uuid();
    const dev = uuid();
    const snd = uuid();
    const rcv = uuid();
    await cache.upsertResource("nodes", n1, "v1.3", '{"label":"n1"}');
    await cache.upsertResource("nodes", n2, "v1.3", '{"label":"n2"}');
    await cache.upsertResource(
      "devices",
      dev,
      "v1.3",
      JSON.stringify({ label: "d", node_id: n1.toString() }),
    );
    await cache.upsertResource(
      "senders",
      snd,
      "v1.3",
      JSON.stringify({ label: "s", device_id: dev.toString() }),
    );
    await cache.upsertResource(
      "receivers",
      rcv,
      "v1.3",
      JSON.stringify({ label: "r", device_id: dev.toString() }),
    );

    expect(
      (await cache.listChildren("nodes", n1.toString())).map((c) => c.type),
    ).toEqual(["devices"]);
    // children come back in deletion order: receivers before senders
    expect(
      (await cache.listChildren("devices", dev.toString())).map((c) => c.type),
    ).toEqual(["receivers", "senders"]);

    await cache.upsertResource(
      "devices",
      dev,
      "v1.3",
      JSON.stringify({ label: "d", node_id: n2.toString() }),
    );
    expect(await cache.listChildren("nodes", n1.toString())).toEqual([]);
    expect(
      (await cache.listChildren("nodes", n2.toString())).map((c) =>
        c.id.toString(),
      ),
    ).toEqual([dev.toString()]);

    await cache.deleteResource("senders", snd);
    expect(
      (await cache.listChildren("devices", dev.toString())).map((c) => c.type),
    ).toEqual(["receivers"]);
  });

  it("cascade-deletes a node's tree without reading unrelated resources", async () => {
    const inner = new InMemoryRegistryStore();
    // 3000 unrelated resources that a scan-based cascade would have to read and parse.
    for (let i = 0; i < 1000; i++) {
      const d = uuid();
      await inner.upsertResource(
        "devices",
        d,
        "v1.3",
        JSON.stringify({ label: `x${i}`, node_id: uuid().toString() }),
      );
      await inner.upsertResource(
        "senders",
        uuid(),
        "v1.3",
        JSON.stringify({ label: `s${i}`, device_id: d.toString() }),
      );
      await inner.upsertResource(
        "receivers",
        uuid(),
        "v1.3",
        JSON.stringify({ label: `r${i}`, device_id: d.toString() }),
      );
    }
    const cache = new CachedRegistryStore(inner);
    const node = uuid();
    const dev = uuid();
    await cache.upsertResource("nodes", node, "v1.3", '{"label":"n"}');
    await cache.upsertResource(
      "devices",
      dev,
      "v1.3",
      JSON.stringify({ label: "d", node_id: node.toString() }),
    );
    await cache.upsertResource(
      "senders",
      uuid(),
      "v1.3",
      JSON.stringify({ label: "s", device_id: dev.toString() }),
    );
    await cache.upsertResource(
      "sources",
      uuid(),
      "v1.3",
      JSON.stringify({ label: "src", device_id: dev.toString() }),
    );
    await cache.upsertHealth(node, "{}");
    await cache.load();

    const list = vi.spyOn(inner, "listResources");
    const get = vi.spyOn(inner, "getResource");
    const deleted = await cache.deleteResourcesByNode(node);
    expect(deleted.sort()).toEqual(["devices", "nodes", "senders", "sources"]);
    expect(list).not.toHaveBeenCalled();
    // one refresh read per deleted resource, nothing proportional to the 3000 others
    expect(get.mock.calls.length).toBeLessThan(20);
    expect(await cache.getHealth(node)).toBeNull();
    expect(await cache.listChildren("nodes", node.toString())).toEqual([]);
    expect(await cache.listResources("devices")).toHaveLength(1000);
  }, 30_000); // 3,000 rows of setup; coverage instrumentation makes this several times slower

  it("produces one change event per cascaded resource (subscribers still hear every delete)", async () => {
    const { inner, cache } = await setup();
    const node = uuid();
    const dev = uuid();
    await cache.upsertResource("nodes", node, "v1.3", '{"label":"n"}');
    await cache.upsertResource(
      "devices",
      dev,
      "v1.3",
      JSON.stringify({ label: "d", node_id: node.toString() }),
    );
    await cache.deleteResourcesByNode(node);
    const events = await inner.fetchChangesAfter(
      newChangeKey().hourBucket,
      undefined,
      100,
    );
    const deletes = events
      .filter((e) => e.action === "delete")
      .map((e) => e.resource_type)
      .sort();
    expect(deletes).toEqual(["devices", "nodes"]);
  });

  it("does not leak index entries for deleted resources", async () => {
    const { cache } = await setup();
    const node = uuid();
    const dev = uuid();
    await cache.upsertResource("nodes", node, "v1.3", '{"label":"n"}');
    await cache.upsertResource(
      "devices",
      dev,
      "v1.3",
      JSON.stringify({ label: "d", node_id: node.toString() }),
    );
    await cache.deleteResource("devices", dev);
    await cache.deleteResource("nodes", node);
    expect(
      (cache as unknown as { children: Map<string, unknown> }).children.size,
    ).toBe(0);
  });
});

/**
 * Integration tests for ScyllaRegistryStore against a real ScyllaDB/Cassandra.
 *
 * Skipped unless SCYLLA_TEST_HOST is set (e.g. `SCYLLA_TEST_HOST=127.0.0.1 npm test`). Each run uses
 * a throwaway keyspace that is dropped afterwards.
 */
import cassandra from "cassandra-driver";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { RegistryConfig } from "../config.js";
import { connectScylla, type Scylla } from "../db/scylla.js";
import { ChangePoller } from "../subscriptions/changePoller.js";
import { CachedRegistryStore } from "./cachedRegistryStore.js";
import { ScyllaRegistryStore } from "./scyllaRegistryStore.js";
import { utcHourBucket } from "./timeBuckets.js";

const HOST = process.env.SCYLLA_TEST_HOST;

// The driver returns one page of this many rows per query unless every page is requested.
const PAGE = 5000;

describe.skipIf(!HOST)("ScyllaRegistryStore (integration)", () => {
  const keyspace = `nmos_it_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let db: Scylla;
  let store: ScyllaRegistryStore;

  const insertConcurrently = (
    statements: Array<{ query: string; params: unknown[] }>,
  ) =>
    cassandra.concurrent.executeConcurrent(db.client, statements, {
      concurrencyLevel: 64,
    });

  /** Every change-log row for a resource, across the current and previous hour buckets. */
  const changesFor = async (id: cassandra.types.Uuid) => {
    const now = utcHourBucket();
    const prev = utcHourBucket(new Date(Date.now() - 3_600_000));
    const rows = [];
    for (const bucket of new Set([prev, now])) {
      rows.push(...(await store.fetchChangesAfter(bucket, undefined, 1000)));
    }
    return rows.filter((r) => r.resource_id.toString() === id.toString());
  };

  beforeAll(async () => {
    db = await connectScylla({
      scylla: {
        contactPoints: [HOST!],
        localDataCenter: process.env.SCYLLA_TEST_DC ?? "datacenter1",
        keyspace,
        replicationFactor: 1,
      },
      changeLogTtlSeconds: 3600,
    } as RegistryConfig);
    store = new ScyllaRegistryStore(db.client);
  }, 60_000);

  afterAll(async () => {
    if (!db) return;
    await db.client.execute(`DROP KEYSPACE IF EXISTS ${keyspace}`);
    await db.shutdown();
  }, 60_000);

  it("listResources returns every row, not just the first page", async () => {
    const n = PAGE + 500;
    await insertConcurrently(
      Array.from({ length: n }, (_, i) => ({
        query:
          "INSERT INTO resources (resource_type, id, api_version, json, created_tai, updated_tai) VALUES (?, ?, ?, ?, ?, ?)",
        params: [
          "nodes",
          cassandra.types.Uuid.random(),
          "v1.3",
          JSON.stringify({ label: `n${i}` }),
          "1:0",
          `1:${i}`,
        ],
      })),
    );
    const rows = await store.listResources("nodes");
    expect(rows).toHaveLength(n);
    expect(new Set(rows.map((r) => r.id.toString())).size).toBe(n);
  }, 120_000);

  it("listStaleNodes reads every health record (not just the first page) and ignores nodes without one", async () => {
    // More health rows than fit in one page. The 5500 nodes inserted by the first test have no
    // health record and must not be reported: GC scans node_health only.
    const n = PAGE + 100;
    await insertConcurrently(
      Array.from({ length: n }, () => ({
        query:
          "INSERT INTO node_health (node_id, json, updated_tai) VALUES (?, ?, ?)",
        params: [cassandra.types.Uuid.random(), "{}", "1:0"],
      })),
    );
    const stale = await store.listStaleNodes("99999999999:0");
    expect(stale).toHaveLength(n);
    // and a fresh heartbeat is not stale
    const fresh = cassandra.types.Uuid.random();
    await store.upsertHealth(fresh, "{}");
    expect(
      (await store.listStaleNodes("1:0")).some((s) => s.id.equals(fresh)),
    ).toBe(false);
  }, 120_000);

  it("listPersistedSubscriptions returns every row", async () => {
    const n = PAGE + 100;
    await insertConcurrently(
      Array.from({ length: n }, () => ({
        query:
          "INSERT INTO persisted_subscriptions (id, json) VALUES (?, ?) USING TTL 3600",
        params: [cassandra.types.Uuid.random(), "{}"],
      })),
    );
    expect(await store.listPersistedSubscriptions()).toHaveLength(n);
  }, 120_000);

  it("round-trips a single resource and its change-log entry", async () => {
    const id = cassandra.types.Uuid.random();
    const created = await store.upsertResource(
      "devices",
      id,
      "v1.3",
      '{"a":1}',
    );
    expect(created.created).toBe(true);
    const updated = await store.upsertResource(
      "devices",
      id,
      "v1.3",
      '{"a":2}',
    );
    expect(updated.created).toBe(false);
    expect((await store.getResource("devices", id))?.json).toBe('{"a":2}');
    expect(await store.deleteResource("devices", id)).toBe(true);
    expect(await store.getResource("devices", id)).toBeNull();
  }, 60_000);

  it("concurrent upserts of one resource: exactly one create, and a coherent change chain", async () => {
    const id = cassandra.types.Uuid.random();
    const results = await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        store.upsertResource("nodes", id, "v1.3", JSON.stringify({ n: i })),
      ),
    );
    expect(results.filter((r) => r.created)).toHaveLength(1);
    expect(new Set(results.map((r) => r.updated_tai)).size).toBe(10);

    // The change log must read create, update x9 with each pre_json equal to the previous post_json.
    const events = (await changesFor(id)).sort(
      (a, b) =>
        a.event_id.getDate().getTime() - b.event_id.getDate().getTime() ||
        a.event_id.toString().localeCompare(b.event_id.toString()),
    );
    expect(events.map((e) => e.action)).toEqual([
      "create",
      ...Array(9).fill("update"),
    ]);
    for (let i = 1; i < events.length; i++) {
      expect(events[i].pre_json).toBe(events[i - 1].post_json);
    }
  }, 60_000);

  it("writes change events into the bucket that matches their timeuuid", async () => {
    const id = cassandra.types.Uuid.random();
    await store.upsertResource("senders", id, "v1.3", "{}");
    await store.deleteResource("senders", id);
    const events = await changesFor(id);
    expect(events).toHaveLength(2);
    for (const e of events) {
      expect(e.hour_bucket).toBe(utcHourBucket(e.event_id.getDate()));
    }
  }, 60_000);

  it("connectScylla migrates a legacy change_log and is idempotent", async () => {
    const legacy = `${keyspace}_legacy`;
    const config = {
      scylla: {
        contactPoints: [HOST!],
        localDataCenter: process.env.SCYLLA_TEST_DC ?? "datacenter1",
        keyspace: legacy,
        replicationFactor: 1,
      },
      changeLogTtlSeconds: 3600,
    } as RegistryConfig;
    // Create the keyspace and an old-style change_log without resource_api_version.
    await db.client.execute(
      `CREATE KEYSPACE ${legacy} WITH replication = {'class': 'NetworkTopologyStrategy', '${config.scylla.localDataCenter}': 1}`,
    );
    await db.client.execute(
      `CREATE TABLE ${legacy}.change_log (hour_bucket text, event_id timeuuid, resource_type text, resource_id uuid, action text, pre_json text, post_json text, PRIMARY KEY ((hour_bucket), event_id))`,
    );
    try {
      const first = await connectScylla(config);
      await first.shutdown();
      const second = await connectScylla(config); // second start: nothing to migrate, must not fail
      const cols = await second.client.execute(
        "SELECT column_name FROM system_schema.columns WHERE keyspace_name = ? AND table_name = 'change_log'",
        [legacy],
      );
      expect(cols.rows.map((r) => r.get("column_name"))).toContain(
        "resource_api_version",
      );
      await second.shutdown();
    } finally {
      await db.client.execute(`DROP KEYSPACE IF EXISTS ${legacy}`);
    }
  }, 120_000);

  it("deleteResourcesByNode removes the whole tree, leaves other nodes alone, and drops health", async () => {
    const mk = async (label: string) => {
      const node = cassandra.types.Uuid.random();
      const dev = cassandra.types.Uuid.random();
      const kids = {
        senders: cassandra.types.Uuid.random(),
        receivers: cassandra.types.Uuid.random(),
        flows: cassandra.types.Uuid.random(),
        sources: cassandra.types.Uuid.random(),
      } as const;
      await store.upsertResource(
        "nodes",
        node,
        "v1.3",
        JSON.stringify({ label }),
      );
      await store.upsertResource(
        "devices",
        dev,
        "v1.3",
        JSON.stringify({ label, node_id: node.toString() }),
      );
      for (const [type, id] of Object.entries(kids)) {
        await store.upsertResource(
          type as "senders",
          id,
          "v1.3",
          JSON.stringify({ label, device_id: dev.toString() }),
        );
      }
      await store.upsertHealth(node, "{}");
      return { node, dev, kids };
    };
    const a = await mk("a");
    const b = await mk("b");

    const deleted = await store.deleteResourcesByNode(a.node);
    expect(deleted.sort()).toEqual([
      "devices",
      "flows",
      "nodes",
      "receivers",
      "senders",
      "sources",
    ]);
    expect(await store.getResource("nodes", a.node)).toBeNull();
    expect(await store.getResource("devices", a.dev)).toBeNull();
    expect(await store.getResource("senders", a.kids.senders)).toBeNull();
    expect(await store.getHealth(a.node)).toBeNull();
    // the other tree is intact
    expect(await store.getResource("nodes", b.node)).not.toBeNull();
    expect(
      await store.getResource("receivers", b.kids.receivers),
    ).not.toBeNull();
  }, 60_000);

  it("two instances converge through the change log, and a missed event is repaired by reconcile", async () => {
    const other = new CachedRegistryStore(new ScyllaRegistryStore(db.client));
    const writer = new CachedRegistryStore(new ScyllaRegistryStore(db.client));
    await other.load();
    const poller = new ChangePoller(
      other,
      { dispatchEvent: (ev) => other.applyChange(ev) },
      60_000,
    );
    poller.fastForwardToNow();
    await new Promise((r) => setTimeout(r, 20));

    const id = cassandra.types.Uuid.random();
    await writer.upsertResource("nodes", id, "v1.3", '{"label":"from-writer"}');
    await poller.poll();
    await other.idle();
    const seen = (await other.listResources("nodes")).find((r) =>
      r.id.equals(id),
    );
    expect(seen && JSON.parse(seen.json).label).toBe("from-writer");

    await writer.deleteResource("nodes", id);
    await poller.poll();
    await other.idle();
    expect(
      (await other.listResources("nodes")).some((r) => r.id.equals(id)),
    ).toBe(false);

    // A write whose event the poller never delivers is found by reconcile.
    const missed = cassandra.types.Uuid.random();
    await writer.upsertResource("nodes", missed, "v1.3", '{"label":"missed"}');
    expect(
      (await other.listResources("nodes")).some((r) => r.id.equals(missed)),
    ).toBe(false);
    expect(await other.reconcileOnce()).toBeGreaterThanOrEqual(1);
    expect(
      (await other.listResources("nodes")).some((r) => r.id.equals(missed)),
    ).toBe(true);
    expect(await other.reconcileOnce()).toBe(0);
  }, 120_000);
});

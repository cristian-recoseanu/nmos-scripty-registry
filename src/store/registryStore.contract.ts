/**
 * Contract tests for RegistryPort.
 *
 * Every implementation of the port (in-memory, ScyllaDB, and the read-model wrapper over either)
 * must behave the same way, because the application and its tests use them interchangeably. This
 * suite states that behaviour once and is run against each implementation, so a difference between
 * stores shows up as a failing test instead of a surprise in production.
 *
 * The suite shares one store between tests (a real database is slow to set up), so it never asserts
 * on global counts: each test uses its own random ids and looks only at those.
 */
import cassandra from "cassandra-driver";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { taiFromDate } from "../tai.js";
import type {
  ChangeEventRow,
  RegistryPort,
  ResourcePlural,
} from "./registryPort.js";
import { utcHourBucket } from "./timeBuckets.js";

export type ContractTarget = {
  store: RegistryPort;
  teardown?: () => Promise<void>;
};

const uuid = () => cassandra.types.Uuid.random();
const j = (o: object) => JSON.stringify(o);
const ago = (ms: number) => taiFromDate(new Date(Date.now() - ms));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Registers the contract tests for the store produced by `setup`. */
export function describeRegistryStoreContract(
  name: string,
  setup: () => Promise<ContractTarget>,
): void {
  describe(`RegistryPort contract: ${name}`, () => {
    let store: RegistryPort;
    let teardown: (() => Promise<void>) | undefined;

    beforeAll(async () => {
      ({ store, teardown } = await setup());
    }, 120_000);
    afterAll(async () => {
      await teardown?.();
    }, 60_000);

    /** All change events for one resource, oldest first, from the current and previous hour. */
    const changesFor = async (id: cassandra.types.Uuid) => {
      const now = utcHourBucket();
      const prev = utcHourBucket(new Date(Date.now() - 3_600_000));
      const rows: ChangeEventRow[] = [];
      for (const bucket of [prev, now]) {
        rows.push(...(await store.fetchChangesAfter(bucket, undefined, 1000)));
      }
      return rows
        .filter((r) => r.resource_id.equals(id))
        .sort((a, b) => {
          const pa = a.event_id.getDatePrecision();
          const pb = b.event_id.getDatePrecision();
          return pa.date.getTime() - pb.date.getTime() || pa.ticks - pb.ticks;
        });
    };

    describe("resources", () => {
      it("creates, reads back byte-for-byte, updates and deletes", async () => {
        const id = uuid();
        const json = j({ label: "a", nested: { ключ: [1, 2, { x: null }] } });
        const created = await store.upsertResource("nodes", id, "v1.3", json);
        expect(created.created).toBe(true);

        const got = await store.getResource("nodes", id);
        expect(got?.json).toBe(json);
        expect(got?.api_version).toBe("v1.3");
        expect(got?.updated_tai).toBe(created.updated_tai);

        const updated = await store.upsertResource(
          "nodes",
          id,
          "v1.2",
          '{"label":"b"}',
        );
        expect(updated.created).toBe(false);
        const after = await store.getResource("nodes", id);
        expect(after?.json).toBe('{"label":"b"}');
        expect(after?.api_version).toBe("v1.2");

        expect(await store.deleteResource("nodes", id)).toBe(true);
        expect(await store.getResource("nodes", id)).toBeNull();
        expect(await store.deleteResource("nodes", id)).toBe(false);
      });

      it("returns null for a missing resource and false when deleting one", async () => {
        expect(await store.getResource("flows", uuid())).toBeNull();
        expect(await store.deleteResource("flows", uuid())).toBe(false);
      });

      it("keeps created_tai on update and moves updated_tai strictly forward", async () => {
        const id = uuid();
        const first = await store.upsertResource("sources", id, "v1.3", "{}");
        const a = await store.getResource("sources", id);
        const second = await store.upsertResource(
          "sources",
          id,
          "v1.3",
          '{"n":2}',
        );
        const b = await store.getResource("sources", id);
        expect(b?.created_tai).toBe(a?.created_tai);
        expect(a?.created_tai).toBe(first.updated_tai);
        const [as, an] = first.updated_tai.split(":").map(Number);
        const [bs, bn] = second.updated_tai.split(":").map(Number);
        expect(bs > as || (bs === as && bn > an)).toBe(true);
      });

      it("lists by type: sees its own resources and nothing from other types", async () => {
        const nid = uuid();
        const did = uuid();
        await store.upsertResource("nodes", nid, "v1.3", j({ label: "n" }));
        await store.upsertResource("devices", did, "v1.3", j({ label: "d" }));
        const nodes = (await store.listResources("nodes")).map((r) =>
          r.id.toString(),
        );
        const devices = (await store.listResources("devices")).map((r) =>
          r.id.toString(),
        );
        expect(nodes).toContain(nid.toString());
        expect(nodes).not.toContain(did.toString());
        expect(devices).toContain(did.toString());
        expect(devices).not.toContain(nid.toString());
        const row = (await store.listResources("nodes")).find((r) =>
          r.id.equals(nid),
        );
        expect(row?.json).toBe(j({ label: "n" }));
        expect(row?.api_version).toBe("v1.3");
        expect(typeof row?.created_tai).toBe("string");
      });

      it("a deleted resource disappears from lists", async () => {
        const id = uuid();
        await store.upsertResource("receivers", id, "v1.3", "{}");
        await store.deleteResource("receivers", id);
        expect(
          (await store.listResources("receivers")).some((r) => r.id.equals(id)),
        ).toBe(false);
      });

      it("concurrent upserts of one resource report exactly one create", async () => {
        const id = uuid();
        const results = await Promise.all(
          Array.from({ length: 8 }, (_, i) =>
            store.upsertResource("senders", id, "v1.3", j({ i })),
          ),
        );
        expect(results.filter((r) => r.created)).toHaveLength(1);
        expect(new Set(results.map((r) => r.updated_tai)).size).toBe(8);
      });
    });

    describe("change log", () => {
      it("records create, update and delete with pre/post json and api version", async () => {
        const id = uuid();
        await store.upsertResource("devices", id, "v1.3", '{"v":1}');
        await store.upsertResource("devices", id, "v1.2", '{"v":2}');
        await store.deleteResource("devices", id);

        const ev = await changesFor(id);
        expect(ev.map((e) => e.action)).toEqual(["create", "update", "delete"]);
        expect(ev.map((e) => [e.pre_json, e.post_json])).toEqual([
          [null, '{"v":1}'],
          ['{"v":1}', '{"v":2}'],
          ['{"v":2}', null],
        ]);
        expect(ev.map((e) => e.resource_api_version)).toEqual([
          "v1.3",
          "v1.2",
          "v1.2",
        ]);
        expect(ev.every((e) => e.resource_type === "devices")).toBe(true);
      });

      it("puts every event in the hour bucket that matches its timeuuid", async () => {
        const id = uuid();
        await store.upsertResource("flows", id, "v1.3", "{}");
        await store.deleteResource("flows", id);
        for (const e of await changesFor(id)) {
          expect(e.hour_bucket).toBe(utcHourBucket(e.event_id.getDate()));
        }
      });

      it("fetchChangesAfter honours the cursor and the limit", async () => {
        const id = uuid();
        for (let i = 0; i < 4; i++) {
          await store.upsertResource("sources", id, "v1.3", j({ i }));
        }
        const all = await changesFor(id);
        expect(all).toHaveLength(4);
        const bucket = all[0].hour_bucket;
        const same = all.filter((e) => e.hour_bucket === bucket);
        const after = await store.fetchChangesAfter(
          bucket,
          same[0].event_id,
          1000,
        );
        const ids = after.map((e) => e.event_id.toString());
        expect(ids).not.toContain(same[0].event_id.toString());
        expect(ids).toContain(same[same.length - 1].event_id.toString());

        const limited = await store.fetchChangesAfter(bucket, undefined, 2);
        expect(limited).toHaveLength(2);
        // ascending
        expect(limited[0].event_id.getDate().getTime()).toBeLessThanOrEqual(
          limited[1].event_id.getDate().getTime(),
        );
      });

      it("a concurrent burst yields a coherent chain: each pre_json is the previous post_json", async () => {
        const id = uuid();
        await Promise.all(
          Array.from({ length: 6 }, (_, i) =>
            store.upsertResource("nodes", id, "v1.3", j({ i })),
          ),
        );
        const ev = await changesFor(id);
        expect(ev.map((e) => e.action)).toEqual([
          "create",
          ...Array(5).fill("update"),
        ]);
        for (let i = 1; i < ev.length; i++)
          expect(ev[i].pre_json).toBe(ev[i - 1].post_json);
      });
    });

    describe("hierarchy", () => {
      const tree = async () => {
        const node = uuid();
        const dev = uuid();
        const kids: Record<string, cassandra.types.Uuid> = {
          receivers: uuid(),
          senders: uuid(),
          flows: uuid(),
          sources: uuid(),
        };
        await store.upsertResource("nodes", node, "v1.3", j({ label: "n" }));
        await store.upsertResource(
          "devices",
          dev,
          "v1.3",
          j({ label: "d", node_id: node.toString() }),
        );
        for (const [type, id] of Object.entries(kids)) {
          await store.upsertResource(
            type as ResourcePlural,
            id,
            "v1.3",
            j({ label: type, device_id: dev.toString() }),
          );
        }
        return { node, dev, kids };
      };

      it("listChildren returns a node's devices and a device's children, children in deletion order", async () => {
        const t = await tree();
        const devs = await store.listChildren("nodes", t.node.toString());
        expect(devs.map((d) => [d.type, d.id.toString()])).toEqual([
          ["devices", t.dev.toString()],
        ]);

        const kids = await store.listChildren("devices", t.dev.toString());
        expect(kids.map((k) => k.type)).toEqual([
          "receivers",
          "senders",
          "flows",
          "sources",
        ]);
        expect(kids.map((k) => k.id.toString())).toEqual(
          ["receivers", "senders", "flows", "sources"].map((x) =>
            t.kids[x].toString(),
          ),
        );
        expect(await store.listChildren("devices", uuid().toString())).toEqual(
          [],
        );
      });

      it("deleteResourcesByNode removes the whole tree and its health, and nothing else", async () => {
        const a = await tree();
        const b = await tree();
        await store.upsertHealth(a.node, "{}");
        await store.upsertHealth(b.node, "{}");

        const deleted = await store.deleteResourcesByNode(a.node);
        expect([...deleted].sort()).toEqual([
          "devices",
          "flows",
          "nodes",
          "receivers",
          "senders",
          "sources",
        ]);
        expect(await store.getResource("nodes", a.node)).toBeNull();
        expect(await store.getResource("devices", a.dev)).toBeNull();
        for (const [type, id] of Object.entries(a.kids)) {
          expect(
            await store.getResource(type as ResourcePlural, id),
          ).toBeNull();
        }
        expect(await store.getHealth(a.node)).toBeNull();
        expect(await store.listChildren("nodes", a.node.toString())).toEqual(
          [],
        );

        expect(await store.getResource("nodes", b.node)).not.toBeNull();
        expect(
          await store.getResource("senders", b.kids.senders),
        ).not.toBeNull();
        expect(await store.getHealth(b.node)).not.toBeNull();

        // every deletion is in the change log, so subscribers hear about each one
        const devEvents = await changesFor(a.dev);
        expect(devEvents.map((e) => e.action)).toEqual(["create", "delete"]);
      });

      it("deleteResourcesByNode on an unknown node still drops a leftover health record", async () => {
        const orphan = uuid();
        await store.upsertHealth(orphan, "{}");
        expect(await store.deleteResourcesByNode(orphan)).toEqual([]);
        expect(await store.getHealth(orphan)).toBeNull();
      });
    });

    describe("node health", () => {
      it("stores, returns and deletes a health record", async () => {
        const id = uuid();
        expect(await store.getHealth(id)).toBeNull();
        await store.upsertHealth(id, '{"a":1}');
        const h = await store.getHealth(id);
        expect(h?.json).toBe('{"a":1}');
        expect(typeof h?.updated_tai).toBe("string");
        await store.deleteNodeHealth(id);
        expect(await store.getHealth(id)).toBeNull();
        await store.deleteNodeHealth(id); // deleting nothing is not an error
      });

      it("a later heartbeat moves updated_tai forward", async () => {
        const id = uuid();
        await store.upsertHealth(id, "{}");
        const a = await store.getHealth(id);
        await sleep(5);
        await store.upsertHealth(id, "{}");
        const b = await store.getHealth(id);
        expect(
          b!.updated_tai > a!.updated_tai ||
            b!.updated_tai.length > a!.updated_tai.length,
        ).toBe(true);
      });

      it("listStaleNodes reports health records at or before the cutoff, including orphans, and only those", async () => {
        const staleWithNode = uuid();
        const fresh = uuid();
        const orphan = uuid();
        const noHealth = uuid();
        await store.upsertResource("nodes", staleWithNode, "v1.3", "{}");
        await store.upsertResource("nodes", fresh, "v1.3", "{}");
        await store.upsertResource("nodes", noHealth, "v1.3", "{}");
        await store.upsertHealth(staleWithNode, "{}");
        await store.upsertHealth(fresh, "{}");
        await store.upsertHealth(orphan, "{}");
        // Backdate by waiting: the cutoff sits between the stale ones and the fresh one.
        await sleep(30);
        const cutoff = taiFromDate();
        await sleep(30);
        await store.upsertHealth(fresh, "{}");

        const stale = (await store.listStaleNodes(cutoff)).map((s) =>
          s.id.toString(),
        );
        expect(stale).toContain(staleWithNode.toString());
        expect(stale).toContain(orphan.toString());
        expect(stale).not.toContain(fresh.toString());
        // Garbage collection works from health records alone; Registration creates one for every Node.
        expect(stale).not.toContain(noHealth.toString());

        // A cutoff in the past reports none of these.
        const none = (await store.listStaleNodes(ago(3_600_000))).map((s) =>
          s.id.toString(),
        );
        expect(none).not.toContain(staleWithNode.toString());
      });
    });

    describe("persisted subscriptions", () => {
      it("saves, reads, lists and deletes", async () => {
        const id = uuid();
        expect(await store.getPersistedSubscription(id)).toBeNull();
        await store.savePersistedSubscription(id, '{"s":1}', 3600);
        expect((await store.getPersistedSubscription(id))?.json).toBe(
          '{"s":1}',
        );
        expect(
          (await store.listPersistedSubscriptions()).some((s) =>
            s.id.equals(id),
          ),
        ).toBe(true);
        await store.savePersistedSubscription(id, '{"s":2}', 3600); // overwrite
        expect((await store.getPersistedSubscription(id))?.json).toBe(
          '{"s":2}',
        );
        await store.deletePersistedSubscription(id);
        expect(await store.getPersistedSubscription(id)).toBeNull();
        expect(
          (await store.listPersistedSubscriptions()).some((s) =>
            s.id.equals(id),
          ),
        ).toBe(false);
        await store.deletePersistedSubscription(id); // deleting nothing is not an error
      });

      it("expires after its TTL", async () => {
        const id = uuid();
        await store.savePersistedSubscription(id, "{}", 1);
        expect(await store.getPersistedSubscription(id)).not.toBeNull();
        await sleep(2500);
        expect(await store.getPersistedSubscription(id)).toBeNull();
        expect(
          (await store.listPersistedSubscriptions()).some((s) =>
            s.id.equals(id),
          ),
        ).toBe(false);
      }, 15_000);

      it("a re-save extends the TTL", async () => {
        const id = uuid();
        await store.savePersistedSubscription(id, "{}", 1);
        await store.savePersistedSubscription(id, "{}", 3600);
        await sleep(2500);
        expect(await store.getPersistedSubscription(id)).not.toBeNull();
        await store.deletePersistedSubscription(id);
      }, 15_000);
    });
  });
}

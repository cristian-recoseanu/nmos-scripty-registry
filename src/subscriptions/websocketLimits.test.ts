/**
 * Tests for WebSocket resource limits: slow clients, snapshot chunking and the pending-event cap.
 */
import cassandra from "cassandra-driver";
import { describe, expect, it } from "vitest";
import type { WebSocket } from "ws";
import type { RegistryConfig } from "../config.js";
import { InMemoryRegistryStore } from "../store/inMemoryRegistryStore.js";
import type { ChangeEventRow } from "../store/registryPort.js";
import { newChangeKey } from "../store/timeBuckets.js";
import { SubscriptionManager } from "./subscriptionManager.js";

function config(over: Partial<RegistryConfig> = {}): RegistryConfig {
  return {
    host: "127.0.0.1",
    port: 8080,
    supportedApiVersions: ["v1.3"],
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

type FakeWs = WebSocket & {
  sent: string[];
  terminated: boolean;
  bufferedAmount: number;
};

function fakeWs(): FakeWs {
  const ws = {
    OPEN: 1,
    readyState: 1,
    bufferedAmount: 0,
    sent: [] as string[],
    terminated: false,
    send(m: string) {
      this.sent.push(m);
    },
    terminate() {
      this.terminated = true;
      this.readyState = 3;
    },
    close() {
      this.readyState = 3;
    },
    on() {},
  };
  return ws as unknown as FakeWs;
}

const def = {
  max_update_rate_ms: 0,
  persist: false,
  secure: false,
  authorization: false,
  resource_path: "/nodes",
  params: {},
  queryApiPathVersion: "v1.3",
};

async function withNodes(n: number) {
  const store = new InMemoryRegistryStore();
  for (let i = 0; i < n; i++) {
    const id = cassandra.types.Uuid.random();
    await store.upsertResource(
      "nodes",
      id,
      "v1.3",
      JSON.stringify({ id: id.toString(), label: `n${i}` }),
    );
  }
  return store;
}

const dataOf = (msg: string) =>
  (JSON.parse(msg) as { grain: { data: Array<{ path: string }> } }).grain.data;

function createEvent(label: string): ChangeEventRow {
  const id = cassandra.types.Uuid.random();
  const k = newChangeKey();
  return {
    hour_bucket: k.hourBucket,
    event_id: k.eventId,
    resource_type: "nodes",
    resource_id: id,
    action: "create",
    pre_json: null,
    post_json: JSON.stringify({ id: id.toString(), label }),
    resource_api_version: "v1.3",
  };
}

describe("snapshot chunking", () => {
  it("splits a large snapshot into consecutive grains that together hold every resource once", async () => {
    const mgr = new SubscriptionManager(
      config({ wsSnapshotChunkSize: 3 }),
      await withNodes(10),
    );
    const sub = await mgr.createSubscription(def);
    const ws = fakeWs();
    expect(await mgr.attachSocket(sub.id, ws)).toBe(true);
    expect(ws.sent.map((m) => dataOf(m).length)).toEqual([3, 3, 3, 1]);
    const paths = ws.sent.flatMap((m) => dataOf(m).map((d) => d.path));
    expect(new Set(paths).size).toBe(10);
  });

  it("sends one grain when the registry fits in a chunk, or when chunking is off", async () => {
    for (const size of [2000, 0]) {
      const mgr = new SubscriptionManager(
        config({ wsSnapshotChunkSize: size }),
        await withNodes(25),
      );
      const sub = await mgr.createSubscription(def);
      const ws = fakeWs();
      await mgr.attachSocket(sub.id, ws);
      expect(ws.sent, `chunk size ${size}`).toHaveLength(1);
      expect(dataOf(ws.sent[0]).length).toBe(25);
    }
  });

  it("still sends one (empty) grain when nothing matches", async () => {
    const mgr = new SubscriptionManager(
      config({ wsSnapshotChunkSize: 3 }),
      await withNodes(0),
    );
    const sub = await mgr.createSubscription(def);
    const ws = fakeWs();
    await mgr.attachSocket(sub.id, ws);
    expect(ws.sent).toHaveLength(1);
    expect(dataOf(ws.sent[0])).toEqual([]);
  });

  it("applies the subscription's filter across chunks", async () => {
    const mgr = new SubscriptionManager(
      config({ wsSnapshotChunkSize: 2 }),
      await withNodes(7),
    );
    const sub = await mgr.createSubscription({
      ...def,
      params: { label: "n3" },
    });
    const ws = fakeWs();
    await mgr.attachSocket(sub.id, ws);
    expect(ws.sent.flatMap((m) => dataOf(m))).toHaveLength(1);
  });

  it("delivers a live event that arrives mid-snapshot after the snapshot, not before", async () => {
    const mgr = new SubscriptionManager(
      config({ wsSnapshotChunkSize: 2 }),
      await withNodes(6),
    );
    const sub = await mgr.createSubscription(def);
    const ws = fakeWs();
    const attach = mgr.attachSocket(sub.id, ws);
    mgr.dispatchEvent(createEvent("live")); // arrives while the snapshot is being sent
    await attach;
    await new Promise((r) => setTimeout(r, 20));
    const labels = ws.sent.flatMap((m) =>
      dataOf(m).map(
        (d) => (d as unknown as { post: { label: string } }).post?.label,
      ),
    );
    expect(labels).toContain("live");
    expect(labels.length).toBe(7);
    expect(labels.indexOf("live")).toBeGreaterThanOrEqual(6); // after all 6 snapshot entries
  });
});

describe("slow clients", () => {
  it("drops a client whose send buffer exceeds the limit instead of queueing more", async () => {
    const mgr = new SubscriptionManager(
      config({ wsMaxBufferedBytes: 1000 }),
      await withNodes(0),
    );
    const sub = await mgr.createSubscription(def);
    const ws = fakeWs();
    await mgr.attachSocket(sub.id, ws);
    const before = ws.sent.length;

    ws.bufferedAmount = 5000; // client has stopped reading
    mgr.dispatchEvent(createEvent("x"));
    await new Promise((r) => setTimeout(r, 20));
    expect(ws.terminated).toBe(true);
    expect(ws.sent.length).toBe(before); // nothing more was queued for it
  });

  it("keeps a client that is behind but under the limit", async () => {
    const mgr = new SubscriptionManager(
      config({ wsMaxBufferedBytes: 1000 }),
      await withNodes(0),
    );
    const sub = await mgr.createSubscription(def);
    const ws = fakeWs();
    await mgr.attachSocket(sub.id, ws);
    ws.bufferedAmount = 999;
    mgr.dispatchEvent(createEvent("x"));
    await new Promise((r) => setTimeout(r, 20));
    expect(ws.terminated).toBe(false);
    expect(ws.sent.length).toBe(2);
  });

  it("one slow client does not stop others on the same subscription", async () => {
    const mgr = new SubscriptionManager(
      config({ wsMaxBufferedBytes: 1000 }),
      await withNodes(0),
    );
    const sub = await mgr.createSubscription({ ...def, persist: true });
    const slow = fakeWs();
    const fine = fakeWs();
    await mgr.attachSocket(sub.id, slow);
    await mgr.attachSocket(sub.id, fine);
    slow.bufferedAmount = 5000;
    mgr.dispatchEvent(createEvent("x"));
    await new Promise((r) => setTimeout(r, 20));
    expect(slow.terminated).toBe(true);
    expect(fine.terminated).toBe(false);
    expect(fine.sent.length).toBe(2);
  });

  it("a limit of 0 disables the check", async () => {
    const mgr = new SubscriptionManager(
      config({ wsMaxBufferedBytes: 0 }),
      await withNodes(0),
    );
    const sub = await mgr.createSubscription(def);
    const ws = fakeWs();
    await mgr.attachSocket(sub.id, ws);
    ws.bufferedAmount = 1e9;
    mgr.dispatchEvent(createEvent("x"));
    await new Promise((r) => setTimeout(r, 20));
    expect(ws.terminated).toBe(false);
  });
});

describe("pending events during snapshot", () => {
  it("drops a client that is still receiving its snapshot after too many live events pile up", async () => {
    const store = await withNodes(3);
    const mgr = new SubscriptionManager(
      config({ wsSnapshotChunkSize: 1, wsMaxPendingEvents: 5 }),
      store,
    );
    const sub = await mgr.createSubscription(def);
    const ws = fakeWs();
    const attach = mgr.attachSocket(sub.id, ws);
    for (let i = 0; i < 20; i++) mgr.dispatchEvent(createEvent(`e${i}`));
    await attach;
    expect(ws.terminated).toBe(true);
  });
});

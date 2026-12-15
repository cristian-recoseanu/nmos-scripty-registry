import cassandra from "cassandra-driver";
import { describe, expect, it } from "vitest";
import { InMemoryRegistryStore } from "../store/inMemoryRegistryStore.js";
import type { SubscriptionEventSink } from "./subscriptionEventSink.js";
import { ChangePoller } from "./changePoller.js";
import { newChangeKey, utcHourBucket } from "../store/timeBuckets.js";

describe("ChangePoller", () => {
  it("delivers new change_log rows to the sink once per event", async () => {
    const store = new InMemoryRegistryStore();
    const seen: string[] = [];
    const sink: SubscriptionEventSink = {
      dispatchEvent(ev) {
        seen.push(`${ev.action}:${ev.resource_id.toString()}`);
      },
    };
    const poller = new ChangePoller(store, sink, 60_000);
    const nid = cassandra.types.Uuid.random();
    await store.upsertResource(
      "nodes",
      nid,
      "v1.3",
      `{"id":"${nid.toString()}","label":"a"}`,
    );
    await poller.poll();
    expect(seen).toEqual([`create:${nid.toString()}`]);
    await poller.poll();
    expect(seen).toEqual([`create:${nid.toString()}`]);
  });

  it("fastForwardToNow skips pre-existing change_log entries written before startup", async () => {
    const store = new InMemoryRegistryStore();
    const seen: string[] = [];
    const sink: SubscriptionEventSink = {
      dispatchEvent(ev) {
        seen.push(`${ev.action}:${ev.resource_id.toString()}`);
      },
    };

    const staleId = cassandra.types.Uuid.random();
    await store.upsertResource(
      "nodes",
      staleId,
      "v1.3",
      `{"id":"${staleId.toString()}","label":"stale"}`,
    );

    const poller = new ChangePoller(store, sink, 60_000);
    poller.fastForwardToNow();

    await poller.poll();
    expect(seen).toEqual([]);

    const freshId = cassandra.types.Uuid.random();
    await store.upsertResource(
      "nodes",
      freshId,
      "v1.3",
      `{"id":"${freshId.toString()}","label":"fresh"}`,
    );

    await poller.poll();
    expect(seen).toEqual([`create:${freshId.toString()}`]);
  });

  it("delivers a late-arriving event whose id sorts before an already-dispatched one", async () => {
    const store = new InMemoryRegistryStore();
    const seen: string[] = [];
    const sink: SubscriptionEventSink = {
      dispatchEvent(ev) {
        seen.push(ev.resource_id.toString());
      },
    };
    const poller = new ChangePoller(store, sink, 60_000, 2000);
    const a = cassandra.types.Uuid.random();
    const late = cassandra.types.Uuid.random();
    const b = cassandra.types.Uuid.random();

    // An event id is taken now, but its write only becomes visible after a later event was polled.
    const lateKey = newChangeKey();
    await new Promise((r) => setTimeout(r, 30));
    await store.upsertResource("nodes", a, "v1.3", "{}");
    await poller.poll();
    expect(seen).toEqual([a.toString()]);

    store.insertChangeForTest({
      hour_bucket: lateKey.hourBucket,
      event_id: lateKey.eventId,
      resource_type: "nodes",
      resource_id: late,
      action: "create",
      pre_json: null,
      post_json: "{}",
      resource_api_version: "v1.3",
    });
    await poller.poll();
    expect(seen).toEqual([a.toString(), late.toString()]);

    // and nothing is delivered twice by the overlapping re-read
    await store.upsertResource("nodes", b, "v1.3", "{}");
    await poller.poll();
    await poller.poll();
    expect(seen).toEqual([a.toString(), late.toString(), b.toString()]);
  });

  it("does not re-deliver events from the look-back window after fastForwardToNow", async () => {
    const store = new InMemoryRegistryStore();
    const seen: string[] = [];
    const poller = new ChangePoller(
      store,
      { dispatchEvent: (ev) => void seen.push(ev.resource_id.toString()) },
      60_000,
      60_000,
    );
    await store.upsertResource(
      "nodes",
      cassandra.types.Uuid.random(),
      "v1.3",
      "{}",
    );
    poller.fastForwardToNow();
    await poller.poll();
    expect(seen).toEqual([]);
  });

  describe("events delayed beyond the look-back", () => {
    // Everything here happens at a fixed instant in the middle of an hour, and the poller's clock
    // is told so. Using the real time made these tests depend on when they ran: within a minute of
    // an hour boundary, "a minute ago" falls in the previous hour's bucket, which has its own cursor.
    const T = Date.UTC(2026, 0, 1, 10, 30, 0);

    /** A create event whose id carries time `ms`. */
    function eventAt(ms: number, id: cassandra.types.Uuid) {
      const at = new Date(ms);
      return {
        hour_bucket: utcHourBucket(at),
        event_id: cassandra.types.TimeUuid.fromDate(at),
        resource_type: "nodes" as const,
        resource_id: id,
        action: "create" as const,
        pre_json: null,
        post_json: "{}",
        resource_api_version: "v1.3",
      };
    }

    function setup(slowPassEveryMs: number, slowLookbackMs: number) {
      const store = new InMemoryRegistryStore();
      const seen: string[] = [];
      const clock = { now: T };
      const poller = new ChangePoller(
        store,
        { dispatchEvent: (ev) => void seen.push(ev.resource_id.toString()) },
        60_000,
        2000,
        { slowPassEveryMs, slowLookbackMs, now: () => clock.now },
      );
      return { store, seen, clock, poller };
    }

    it("are delivered by the occasional wide pass, once, and not by the fast polls", async () => {
      const { store, seen, clock, poller } = setup(30_000, 120_000);
      const a = cassandra.types.Uuid.random();
      const late = cassandra.types.Uuid.random();
      store.insertChangeForTest(eventAt(T, a));
      await poller.poll();
      expect(seen).toEqual([a.toString()]);

      // Becomes visible 10 s after its id was taken, i.e. well behind the 2 s look-back.
      store.insertChangeForTest(eventAt(T - 10_000, late));
      clock.now += 5_000;
      await poller.poll();
      expect(seen).toEqual([a.toString()]);

      clock.now += 30_000;
      await poller.poll();
      expect(seen).toEqual([a.toString(), late.toString()]);

      // later polls, fast or wide, do not deliver it again
      await poller.poll();
      clock.now += 30_000;
      await poller.poll();
      expect(seen).toEqual([a.toString(), late.toString()]);
    });

    it("are still missed once older than the wide window", async () => {
      const { store, seen, clock, poller } = setup(1000, 20_000);
      store.insertChangeForTest(eventAt(T, cassandra.types.Uuid.random()));
      await poller.poll();
      const ancient = cassandra.types.Uuid.random();
      store.insertChangeForTest(eventAt(T - 60_000, ancient));
      clock.now += 5000;
      await poller.poll();
      expect(seen).not.toContain(ancient.toString());
    });

    it("do not depend on the time of day: same result in the first seconds of an hour", async () => {
      // 10:00:20 is 20 s after a boundary, so "10 s ago" is still this hour but "60 s ago" is not.
      const edge = Date.UTC(2026, 0, 1, 10, 0, 20);
      const store = new InMemoryRegistryStore();
      const seen: string[] = [];
      const clock = { now: edge };
      const poller = new ChangePoller(
        store,
        { dispatchEvent: (ev) => void seen.push(ev.resource_id.toString()) },
        60_000,
        2000,
        {
          slowPassEveryMs: 30_000,
          slowLookbackMs: 120_000,
          now: () => clock.now,
        },
      );
      const a = cassandra.types.Uuid.random();
      const late = cassandra.types.Uuid.random();
      store.insertChangeForTest(eventAt(edge, a));
      await poller.poll();
      store.insertChangeForTest(eventAt(edge - 10_000, late));
      clock.now += 5_000;
      await poller.poll();
      expect(seen).toEqual([a.toString()]);
      clock.now += 30_000;
      await poller.poll();
      expect(seen).toEqual([a.toString(), late.toString()]);
    });
  });

  describe("duplicate creates from a cross-instance race", () => {
    function collect() {
      const events: {
        action: string;
        pre: string | null;
        post: string | null;
      }[] = [];
      return {
        events,
        sink: {
          dispatchEvent: (ev: {
            action: string;
            pre_json: string | null;
            post_json: string | null;
          }) =>
            void events.push({
              action: ev.action,
              pre: ev.pre_json,
              post: ev.post_json,
            }),
        },
      };
    }
    const create = (id: cassandra.types.Uuid, post: string) => {
      const k = newChangeKey();
      return {
        hour_bucket: k.hourBucket,
        event_id: k.eventId,
        resource_type: "nodes" as const,
        resource_id: id,
        action: "create" as const,
        pre_json: null,
        post_json: post,
        resource_api_version: "v1.3",
      };
    };

    it("are delivered as one create then one update", async () => {
      const store = new InMemoryRegistryStore();
      const { events, sink } = collect();
      const poller = new ChangePoller(store, sink, 60_000);
      const id = cassandra.types.Uuid.random();
      // Both instances saw no previous version, so both logged a create.
      store.insertChangeForTest(create(id, '{"v":1}'));
      await new Promise((r) => setTimeout(r, 5));
      store.insertChangeForTest(create(id, '{"v":2}'));
      await poller.poll();
      expect(events).toEqual([
        { action: "create", pre: null, post: '{"v":1}' },
        { action: "update", pre: '{"v":1}', post: '{"v":2}' },
      ]);
    });

    it("leaves a genuine re-create after a delete as a create", async () => {
      const store = new InMemoryRegistryStore();
      const { events, sink } = collect();
      const poller = new ChangePoller(store, sink, 60_000);
      const id = cassandra.types.Uuid.random();
      store.insertChangeForTest(create(id, '{"v":1}'));
      await new Promise((r) => setTimeout(r, 5));
      const k = newChangeKey();
      store.insertChangeForTest({
        ...create(id, "{}"),
        hour_bucket: k.hourBucket,
        event_id: k.eventId,
        action: "delete",
        pre_json: '{"v":1}',
        post_json: null,
      });
      await new Promise((r) => setTimeout(r, 5));
      store.insertChangeForTest(create(id, '{"v":3}'));
      await poller.poll();
      expect(events.map((e) => e.action)).toEqual([
        "create",
        "delete",
        "create",
      ]);
      expect(events[2].pre).toBeNull();
    });

    it("keeps other resources' creates independent", async () => {
      const store = new InMemoryRegistryStore();
      const { events, sink } = collect();
      const poller = new ChangePoller(store, sink, 60_000);
      store.insertChangeForTest(create(cassandra.types.Uuid.random(), "{}"));
      await new Promise((r) => setTimeout(r, 5));
      store.insertChangeForTest(create(cassandra.types.Uuid.random(), "{}"));
      await poller.poll();
      expect(events.map((e) => e.action)).toEqual(["create", "create"]);
    });
  });
});

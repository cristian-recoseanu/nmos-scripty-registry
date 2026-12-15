import cassandra from "cassandra-driver";
import { describe, expect, it } from "vitest";
import { InMemoryRegistryStore } from "../store/inMemoryRegistryStore.js";
import type { SubscriptionEventSink } from "./subscriptionEventSink.js";
import { ChangePoller } from "./changePoller.js";
import { newChangeKey } from "../store/timeBuckets.js";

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
});

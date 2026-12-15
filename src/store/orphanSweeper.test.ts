import cassandra from "cassandra-driver";
import { describe, expect, it } from "vitest";
import { InMemoryRegistryStore } from "./inMemoryRegistryStore.js";
import { OrphanSweeper } from "./orphanSweeper.js";

const uuid = () => cassandra.types.Uuid.random();

async function tree() {
  const store = new InMemoryRegistryStore();
  const node = uuid();
  const dev = uuid();
  const rx = uuid();
  const tx = uuid();
  await store.upsertResource("nodes", node, "v1.3", "{}");
  await store.upsertResource(
    "devices",
    dev,
    "v1.3",
    JSON.stringify({ node_id: node.toString() }),
  );
  await store.upsertResource(
    "receivers",
    rx,
    "v1.3",
    JSON.stringify({ device_id: dev.toString() }),
  );
  await store.upsertResource(
    "senders",
    tx,
    "v1.3",
    JSON.stringify({ device_id: dev.toString() }),
  );
  return { store, node, dev, rx, tx };
}
const count = async (
  s: InMemoryRegistryStore,
  t: "devices" | "receivers" | "senders",
) => (await s.listResources(t)).length;

describe("OrphanSweeper", () => {
  it("leaves a healthy tree alone, however many times it sweeps", async () => {
    const { store } = await tree();
    const sweeper = new OrphanSweeper(store, 0);
    for (let i = 0; i < 3; i++) {
      expect(await sweeper.sweepOnce()).toEqual({ deleted: 0, suspects: 0 });
    }
    expect(await count(store, "devices")).toBe(1);
    expect(await count(store, "receivers")).toBe(1);
  });

  it("removes a Device and its children once its Node is gone, but only on the second sighting", async () => {
    const { store, node } = await tree();
    await store.deleteResource("nodes", node); // as if the cascade stopped after the Node
    const sweeper = new OrphanSweeper(store, 0);
    expect(await sweeper.sweepOnce()).toEqual({ deleted: 0, suspects: 1 });
    expect(await count(store, "devices")).toBe(1);
    expect(await sweeper.sweepOnce()).toEqual({ deleted: 3, suspects: 0 });
    expect(await count(store, "devices")).toBe(0);
    expect(await count(store, "receivers")).toBe(0);
    expect(await count(store, "senders")).toBe(0);
  });

  it("removes children whose Device is gone, and keeps their siblings elsewhere", async () => {
    const { store, dev, node } = await tree();
    const otherDev = uuid();
    const otherRx = uuid();
    await store.upsertResource(
      "devices",
      otherDev,
      "v1.3",
      JSON.stringify({ node_id: node.toString() }),
    );
    await store.upsertResource(
      "receivers",
      otherRx,
      "v1.3",
      JSON.stringify({ device_id: otherDev.toString() }),
    );
    await store.deleteResource("devices", dev);
    const sweeper = new OrphanSweeper(store, 0);
    await sweeper.sweepOnce();
    expect(await sweeper.sweepOnce()).toEqual({ deleted: 2, suspects: 0 });
    expect(
      (await store.listResources("receivers")).map((r) => r.id.toString()),
    ).toEqual([otherRx.toString()]);
  });

  it("forgets a suspect whose parent comes back before the next sweep", async () => {
    const { store, node } = await tree();
    await store.deleteResource("nodes", node);
    const sweeper = new OrphanSweeper(store, 0);
    await sweeper.sweepOnce();
    await store.upsertResource("nodes", node, "v1.3", "{}"); // the Node re-registers
    expect(await sweeper.sweepOnce()).toEqual({ deleted: 0, suspects: 0 });
    expect(await count(store, "devices")).toBe(1);
  });

  it("does not delete when the store still has the parent, even if the list does not show it", async () => {
    const { store, node } = await tree();
    // A lagging list: nodes look empty, but a direct read finds the Node.
    const lagging = {
      listResources: async (t: Parameters<typeof store.listResources>[0]) =>
        t === "nodes" ? [] : store.listResources(t),
      getResource: store.getResource.bind(store),
      deleteResource: store.deleteResource.bind(store),
      listChildren: store.listChildren.bind(store),
    };
    const sweeper = new OrphanSweeper(lagging, 0);
    await sweeper.sweepOnce();
    expect(await sweeper.sweepOnce()).toEqual({ deleted: 0, suspects: 0 });
    expect(await count(store, "devices")).toBe(1);
    expect(await store.getResource("nodes", node)).not.toBeNull();
  });

  it("reports a failing sweep without throwing, and sweeps again afterwards", async () => {
    const { store } = await tree();
    let fail = true;
    const flaky = {
      ...{
        getResource: store.getResource.bind(store),
        deleteResource: store.deleteResource.bind(store),
        listChildren: store.listChildren.bind(store),
      },
      listResources: async (t: Parameters<typeof store.listResources>[0]) => {
        if (fail) throw new Error("db down");
        return store.listResources(t);
      },
    };
    const sweeper = new OrphanSweeper(flaky, 0);
    await expect(sweeper.sweepOnce()).resolves.toEqual({
      deleted: 0,
      suspects: 0,
    });
    fail = false;
    await expect(sweeper.sweepOnce()).resolves.toEqual({
      deleted: 0,
      suspects: 0,
    });
  });

  it("stop() waits for a sweep in flight", async () => {
    const { store } = await tree();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let finished = false;
    const slow = {
      getResource: store.getResource.bind(store),
      deleteResource: store.deleteResource.bind(store),
      listChildren: store.listChildren.bind(store),
      listResources: async (t: Parameters<typeof store.listResources>[0]) => {
        await gate;
        finished = true;
        return store.listResources(t);
      },
    };
    const sweeper = new OrphanSweeper(slow, 0);
    void sweeper.sweepOnce();
    let stopped = false;
    const stopping = sweeper.stop().then(() => (stopped = true));
    await new Promise((r) => setTimeout(r, 20));
    expect(stopped).toBe(false);
    release();
    await stopping;
    expect(finished).toBe(true);
  });
});

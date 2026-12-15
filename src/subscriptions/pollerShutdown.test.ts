/**
 * Background loops must finish (or fail quietly) before the database connection is closed:
 * a run still querying when the client shuts down surfaced as an unhandled rejection and a crash
 * exit during a graceful stop.
 */
import { describe, expect, it } from "vitest";
import type { RegistryConfig } from "../config.js";
import { HeartbeatCleanupService } from "../store/heartbeatCleanupService.js";
import { InMemoryRegistryStore } from "../store/inMemoryRegistryStore.js";
import { ChangePoller } from "./changePoller.js";
import { PersistedSubscriptionSyncPoller } from "./persistedSubscriptionSyncPoller.js";
import type { SubscriptionManager } from "./subscriptionManager.js";

/** A gate that holds a call open until released. */
function gate() {
  let release!: () => void;
  const open = new Promise<void>((r) => (release = r));
  return { open, release };
}

describe("PersistedSubscriptionSyncPoller", () => {
  it("stop() waits for a run that is in progress", async () => {
    const g = gate();
    let finished = false;
    const mgr = {
      refreshPersistedTtls: async () => {
        await g.open;
        finished = true;
      },
      syncPersistedFromStore: async () => {},
    } as unknown as SubscriptionManager;
    const poller = new PersistedSubscriptionSyncPoller(mgr, 60_000);
    void poller.syncOnce();
    let stopped = false;
    const stopping = poller.stop().then(() => (stopped = true));
    await new Promise((r) => setTimeout(r, 20));
    expect(stopped).toBe(false); // still waiting on the run
    g.release();
    await stopping;
    expect(finished).toBe(true);
    expect(stopped).toBe(true);
  });

  it("a failing run is logged, not thrown", async () => {
    const mgr = {
      refreshPersistedTtls: async () => {
        throw new Error("Connecting after shutdown is not supported");
      },
      syncPersistedFromStore: async () => {},
    } as unknown as SubscriptionManager;
    const poller = new PersistedSubscriptionSyncPoller(mgr, 60_000);
    await expect(poller.syncOnce()).resolves.toBeUndefined();
    // and it can run again afterwards
    await expect(poller.syncOnce()).resolves.toBeUndefined();
  });
});

describe("ChangePoller", () => {
  it("stop() waits for a poll that is in progress", async () => {
    const g = gate();
    const store = new InMemoryRegistryStore();
    store.fetchChangesAfter = async () => {
      await g.open;
      return [];
    };
    const poller = new ChangePoller(store, { dispatchEvent() {} }, 60_000);
    void poller.poll();
    let stopped = false;
    const stopping = poller.stop().then(() => (stopped = true));
    await new Promise((r) => setTimeout(r, 20));
    expect(stopped).toBe(false);
    g.release();
    await stopping;
    expect(stopped).toBe(true);
  });
});

describe("HeartbeatCleanupService", () => {
  it("stop() waits for a cleanup run that is in progress", async () => {
    const g = gate();
    const store = new InMemoryRegistryStore();
    store.listStaleNodes = async () => {
      await g.open;
      return [];
    };
    const svc = new HeartbeatCleanupService(store, {
      heartbeatGcIntervalSeconds: 12,
    } as RegistryConfig);
    svc.start(); // starts a run immediately
    let stopped = false;
    const stopping = svc.stop().then(() => (stopped = true));
    await new Promise((r) => setTimeout(r, 20));
    expect(stopped).toBe(false);
    g.release();
    await stopping;
    expect(stopped).toBe(true);
  });
});

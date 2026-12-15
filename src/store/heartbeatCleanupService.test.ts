/**
 * Tests for heartbeat cleanup service.
 *
 * Tests garbage collection of stale nodes and their associated resources.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import cassandra from "cassandra-driver";
import { InMemoryRegistryStore } from "./inMemoryRegistryStore.js";
import {
  backfillNodeHealth,
  HeartbeatCleanupService,
} from "./heartbeatCleanupService.js";
import type { RegistryConfig } from "../config.js";
import { taiFromDate } from "../tai.js";

describe("HeartbeatCleanupService", () => {
  let store: InMemoryRegistryStore;
  let cleanupService: HeartbeatCleanupService;
  let config: RegistryConfig;

  beforeEach(() => {
    store = new InMemoryRegistryStore();
    config = {
      host: "localhost",
      port: 8080,
      supportedApiVersions: ["v1.2", "v1.3"],
      queryApiSourceId: "test-source-id",
      publicHttpBase: "http://localhost:8080",
      publicWsBase: "ws://localhost:8080",
      scylla: {
        contactPoints: ["127.0.0.1"],
        localDataCenter: "datacenter1",
        keyspace: "test",
        replicationFactor: 1,
      },
      changePollMs: 200,
      changeLogTtlSeconds: 604800,
      persistedSubscriptionTtlSeconds: 86400,
      heartbeatGcIntervalSeconds: 12,
    };
    cleanupService = new HeartbeatCleanupService(store, config);
  });

  afterEach(() => {
    cleanupService.stop();
  });

  describe("cleanup logic", () => {
    /**
     * Tests that stale nodes and their resources are identified and cleaned up.
     */
    it("should identify and clean up stale nodes", async () => {
      const nodeId1 = cassandra.types.Uuid.random();
      const nodeId2 = cassandra.types.Uuid.random();
      const nodeId3 = cassandra.types.Uuid.random();

      // Create nodes with different heartbeat times
      const oldTime = taiFromDate(new Date(Date.now() - 20000)); // 20 seconds ago

      // Register all nodes in resources
      const nodeData1 = {
        id: nodeId1.toString(),
        label: "Test Node 1",
        description: "Fresh node",
        version: "1.0.0",
        href: "http://localhost:8080",
        hosts: [],
        services: [],
      };
      await store.upsertResource(
        "nodes",
        nodeId1,
        "v1.3",
        JSON.stringify(nodeData1),
      );

      const nodeData2 = {
        id: nodeId2.toString(),
        label: "Test Node 2",
        description: "Stale node",
        version: "1.0.0",
        href: "http://localhost:8080",
        hosts: [],
        services: [],
      };
      await store.upsertResource(
        "nodes",
        nodeId2,
        "v1.3",
        JSON.stringify(nodeData2),
      );

      const nodeData3 = {
        id: nodeId3.toString(),
        label: "Test Node 3",
        description: "Stale node with resources",
        version: "1.0.0",
        href: "http://localhost:8080",
        hosts: [],
        services: [],
      };
      await store.upsertResource(
        "nodes",
        nodeId3,
        "v1.3",
        JSON.stringify(nodeData3),
      );

      // Node 1: fresh heartbeat
      await store.upsertHealth(nodeId1, JSON.stringify({ test: "data1" }));

      // Node 2: stale heartbeat
      await store.upsertHealth(nodeId2, JSON.stringify({ test: "data2" }));
      // Manually set old timestamp for testing
      const healthMap = (store as any).health;
      healthMap.set(nodeId2.toString(), {
        json: JSON.stringify({ test: "data2" }),
        updated_tai: oldTime,
      });

      // Node 3: stale heartbeat with resources
      await store.upsertHealth(nodeId3, JSON.stringify({ test: "data3" }));
      healthMap.set(nodeId3.toString(), {
        json: JSON.stringify({ test: "data3" }),
        updated_tai: oldTime,
      });

      const deviceId = cassandra.types.Uuid.random();
      const deviceData = {
        id: deviceId.toString(),
        label: "Test Device",
        description: "Test device",
        node_id: nodeId3.toString(),
        version: "1.0.0",
        senders: [],
        receivers: [],
      };
      await store.upsertResource(
        "devices",
        deviceId,
        "v1.3",
        JSON.stringify(deviceData),
      );

      // Run cleanup
      await cleanupService.runCleanup();

      // Verify fresh node still exists
      const health1 = await store.getHealth(nodeId1);
      expect(health1).toBeTruthy();
      const node1 = await store.getResource("nodes", nodeId1);
      expect(node1).toBeTruthy();

      // Verify stale nodes are cleaned up
      const health2 = await store.getHealth(nodeId2);
      expect(health2).toBeNull();
      const node2 = await store.getResource("nodes", nodeId2);
      expect(node2).toBeNull();

      const health3 = await store.getHealth(nodeId3);
      expect(health3).toBeNull();

      // Verify resources are cleaned up for node 3
      const node3 = await store.getResource("nodes", nodeId3);
      expect(node3).toBeNull();

      const device = await store.getResource("devices", deviceId);
      expect(device).toBeNull();
    });

    /**
     * Tests that cleanup handles the case when no stale nodes exist.
     */
    it("should handle cleanup when no stale nodes exist", async () => {
      const nodeId = cassandra.types.Uuid.random();

      // Register the node in resources
      const nodeData = {
        id: nodeId.toString(),
        label: "Test Node",
        description: "Fresh node",
        version: "1.0.0",
        href: "http://localhost:8080",
        hosts: [],
        services: [],
      };
      await store.upsertResource(
        "nodes",
        nodeId,
        "v1.3",
        JSON.stringify(nodeData),
      );

      await store.upsertHealth(nodeId, JSON.stringify({ test: "data" }));

      // Should not throw error
      await cleanupService.runCleanup();

      // Node should still exist
      const health = await store.getHealth(nodeId);
      expect(health).toBeTruthy();
      const node = await store.getResource("nodes", nodeId);
      expect(node).toBeTruthy();
    });

    /**
     * Tests that orphaned health records (without node resources) are cleaned up.
     */
    it("should handle cleanup for nodes without registered resources", async () => {
      const nodeId = cassandra.types.Uuid.random();
      const oldTime = taiFromDate(new Date(Date.now() - 20000));

      // Create a health record without a corresponding node resource (orphaned health)
      await store.upsertHealth(nodeId, JSON.stringify({ test: "data" }));
      const healthMap = (store as any).health;
      healthMap.set(nodeId.toString(), {
        json: JSON.stringify({ test: "data" }),
        updated_tai: oldTime,
      });

      await cleanupService.runCleanup();

      // Orphaned health record should be cleaned up
      const health = await store.getHealth(nodeId);
      expect(health).toBeNull();
    });

    /**
     * Garbage collection looks at health records only. A Node registered by an older version has
     * none, so it is left alone until backfillNodeHealth gives it a baseline, after which it
     * expires like any other silent Node.
     */
    it("leaves a node without a health record alone until it is backfilled, then expires it", async () => {
      const nodeId = cassandra.types.Uuid.random();
      await store.upsertResource(
        "nodes",
        nodeId,
        "v1.3",
        JSON.stringify({ id: nodeId.toString(), label: "Legacy Node" }),
      );

      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        vi.advanceTimersByTime(config.heartbeatGcIntervalSeconds * 1000 + 1000);
        await cleanupService.runCleanup();
        expect(await store.getResource("nodes", nodeId)).not.toBeNull();

        expect(await backfillNodeHealth(store)).toBeGreaterThanOrEqual(1);
        await cleanupService.runCleanup();
        expect(await store.getResource("nodes", nodeId)).not.toBeNull(); // baseline is "now"

        vi.advanceTimersByTime(config.heartbeatGcIntervalSeconds * 1000 + 1000);
        await cleanupService.runCleanup();
        expect(await store.getResource("nodes", nodeId)).toBeNull();
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe("service lifecycle", () => {
    /**
     * Tests that the service can be started and stopped correctly.
     */
    it("should start and stop the service", () => {
      expect(cleanupService["isRunning"]).toBe(false);

      cleanupService.start();
      expect(cleanupService["isRunning"]).toBe(true);

      cleanupService.stop();
      expect(cleanupService["isRunning"]).toBe(false);
    });

    /**
     * Tests that starting an already-running service is idempotent.
     */
    it("should not start if already running", () => {
      cleanupService.start();
      const timeoutId1 = cleanupService["timeoutId"];

      cleanupService.start();
      const timeoutId2 = cleanupService["timeoutId"];

      expect(timeoutId1).toBe(timeoutId2);
      cleanupService.stop();
    });

    /**
     * Tests that the service can handle multiple start/stop cycles.
     */
    it("should handle multiple start/stop cycles", () => {
      for (let i = 0; i < 3; i++) {
        cleanupService.start();
        expect(cleanupService["isRunning"]).toBe(true);
        cleanupService.stop();
        expect(cleanupService["isRunning"]).toBe(false);
      }
    });
  });

  describe("cutoff calculation", () => {
    /**
     * Tests that the cutoff TAI timestamp is calculated correctly.
     */
    it("should calculate correct cutoff time", () => {
      const cutoff = cleanupService["getCutoffTai"]();
      const cutoffDate = new Date();
      cutoffDate.setSeconds(
        cutoffDate.getSeconds() - config.heartbeatGcIntervalSeconds,
      );
      const expectedCutoff = taiFromDate(cutoffDate);

      // Allow for small timing differences
      const diff = Math.abs(
        parseInt(cutoff.split(":")[0]) - parseInt(expectedCutoff.split(":")[0]),
      );
      expect(diff).toBeLessThanOrEqual(1);
    });
  });
});

describe("HeartbeatCleanupService: B4 behaviour", () => {
  const cfg = (gcSeconds: number) =>
    ({
      heartbeatGcIntervalSeconds: gcSeconds,
    }) as RegistryConfig;
  const old = () => taiFromDate(new Date(Date.now() - 60_000));

  it("skips a node whose heartbeat arrives between the scan and the delete", async () => {
    const store = new InMemoryRegistryStore();
    const id = cassandra.types.Uuid.random();
    await store.upsertResource("nodes", id, "v1.3", `{"id":"${id}"}`);
    await store.upsertHealth(id, "{}");
    (store as any).health.set(id.toString(), {
      json: "{}",
      updated_tai: old(),
    });

    // The scan reports the node as stale, but by the time we re-check it has heartbeated.
    const scan = store.listStaleNodes.bind(store);
    store.listStaleNodes = async (cutoff: string) => {
      const stale = await scan(cutoff);
      await store.upsertHealth(id, "{}"); // heartbeat lands after the scan
      return stale;
    };
    await new HeartbeatCleanupService(store, cfg(12)).runCleanup();
    expect(await store.getResource("nodes", id)).not.toBeNull();
  });

  it("collects a silent node within one second of the timeout", async () => {
    // nmos-testing (test_27) sleeps timeout + 1 s and then expects the Node to be gone, so the
    // tick must be fine-grained: a node that goes stale just after a tick is deleted at the next.
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2030-01-01T00:00:00.000Z"));
      const store = new InMemoryRegistryStore();
      const id = cassandra.types.Uuid.random();
      await store.upsertResource("nodes", id, "v1.3", `{"id":"${id}"}`);
      await store.upsertHealth(id, "{}"); // registration time = t0
      const svc = new HeartbeatCleanupService(store, cfg(12));
      svc.start();
      await vi.advanceTimersByTimeAsync(13_000); // 12 s timeout + 1 s
      expect(await store.getResource("nodes", id)).toBeNull();
      svc.stop();
    } finally {
      vi.restoreAllMocks();
      vi.useRealTimers();
    }
  });

  it("backfillNodeHealth gives registered nodes without a health record one, and leaves others alone", async () => {
    const store = new InMemoryRegistryStore();
    const a = cassandra.types.Uuid.random();
    const b = cassandra.types.Uuid.random();
    await store.upsertResource("nodes", a, "v1.3", `{"id":"${a}"}`);
    await store.upsertResource("nodes", b, "v1.3", `{"id":"${b}"}`);
    const bTai = old();
    (store as any).health.set(b.toString(), { json: "{}", updated_tai: bTai });

    expect(await backfillNodeHealth(store)).toBe(1);
    expect(await store.getHealth(a)).not.toBeNull();
    expect((await store.getHealth(b))?.updated_tai).toBe(bTai);
    expect(await backfillNodeHealth(store)).toBe(0);
  });
});

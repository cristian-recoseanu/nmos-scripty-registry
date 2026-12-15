/**
 * Runs the RegistryPort contract against a real ScyllaDB/Cassandra, directly and through the
 * read-model wrapper. Skipped unless SCYLLA_TEST_HOST is set; each target uses a throwaway keyspace.
 */
import { describe, it } from "vitest";
import type { RegistryConfig } from "../config.js";
import { connectScylla } from "../db/scylla.js";
import { CachedRegistryStore } from "./cachedRegistryStore.js";
import { describeRegistryStoreContract } from "./registryStore.contract.js";
import { ScyllaRegistryStore } from "./scyllaRegistryStore.js";

const HOST = process.env.SCYLLA_TEST_HOST;

async function scyllaTarget() {
  const keyspace = `nmos_ct_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  const db = await connectScylla({
    scylla: {
      contactPoints: [HOST!],
      localDataCenter: process.env.SCYLLA_TEST_DC ?? "datacenter1",
      keyspace,
      replicationFactor: 1,
    },
    changeLogTtlSeconds: 3600,
  } as RegistryConfig);
  return {
    inner: new ScyllaRegistryStore(db.client),
    async teardown() {
      await db.client.execute(`DROP KEYSPACE IF EXISTS ${keyspace}`);
      await db.shutdown();
    },
  };
}

if (HOST) {
  describeRegistryStoreContract("ScyllaRegistryStore", async () => {
    const { inner, teardown } = await scyllaTarget();
    return { store: inner, teardown };
  });

  describeRegistryStoreContract(
    "CachedRegistryStore over ScyllaRegistryStore",
    async () => {
      const { inner, teardown } = await scyllaTarget();
      const store = new CachedRegistryStore(inner);
      await store.load();
      return { store, teardown };
    },
  );
} else {
  describe.skip("RegistryPort contract (ScyllaDB)", () => {
    it("needs SCYLLA_TEST_HOST", () => {});
  });
}

/**
 * Runs the RegistryPort contract against the stores that need no database.
 */
import { CachedRegistryStore } from "./cachedRegistryStore.js";
import { InMemoryRegistryStore } from "./inMemoryRegistryStore.js";
import { describeRegistryStoreContract } from "./registryStore.contract.js";

describeRegistryStoreContract("InMemoryRegistryStore", async () => ({
  store: new InMemoryRegistryStore(),
}));

describeRegistryStoreContract(
  "CachedRegistryStore over InMemoryRegistryStore",
  async () => {
    const store = new CachedRegistryStore(new InMemoryRegistryStore());
    await store.load();
    return { store };
  },
);

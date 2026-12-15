/**
 * Main entry point for the NMOS registry server.
 *
 * This module initializes all services (database, store, subscriptions, polling, cleanup),
 * creates the HTTP server, and handles graceful shutdown on SIGINT/SIGTERM.
 */
import { loadConfig } from "./config.js";
import { connectScylla } from "./db/scylla.js";
import { createApp } from "./http/createApp.js";
import { ScyllaRegistryStore } from "./store/scyllaRegistryStore.js";
import { CachedRegistryStore } from "./store/cachedRegistryStore.js";
import {
  backfillNodeHealth,
  HeartbeatCleanupService,
} from "./store/heartbeatCleanupService.js";
import { ChangePoller } from "./subscriptions/changePoller.js";
import { SubscriptionManager } from "./subscriptions/subscriptionManager.js";
import { PersistedSubscriptionSyncPoller } from "./subscriptions/persistedSubscriptionSyncPoller.js";
import logger from "./logger.js";

/**
 * Main application entry point.
 * Initializes all services and starts the HTTP server.
 */
async function main() {
  logger.info("Starting NMOS registry server");
  const config = loadConfig();
  const scylla = await connectScylla(config);
  // All reads of resource lists are served from an in-memory model of the registry that is kept
  // current from the change log (see CachedRegistryStore).
  const store = new CachedRegistryStore(new ScyllaRegistryStore(scylla.client));
  logger.info("Registry store initialized");
  const subs = new SubscriptionManager(config, store);
  await subs.restorePersisted();
  logger.info("Persisted subscriptions restored");

  // Events go to the read model first, then to subscribers.
  const poller = new ChangePoller(
    store,
    {
      dispatchEvent(ev) {
        store.applyChange(ev);
        subs.dispatchEvent(ev);
      },
    },
    config.changePollMs,
  );
  // Start following the change log *before* loading the model: anything written during the load is
  // then seen as an event and refreshed, instead of falling in a gap.
  poller.fastForwardToNow();
  await store.load();
  await backfillNodeHealth(store);
  store.startReconcile((config.readModelReconcileSeconds ?? 60) * 1000);

  const persistedSyncPoller = new PersistedSubscriptionSyncPoller(
    subs,
    config.subscriptionSyncMs ?? 2000,
  );
  persistedSyncPoller.start();
  void persistedSyncPoller.syncOnce();
  logger.info("Persisted subscription sync poller started");

  poller.start();
  void poller.poll();
  logger.info("Change poller started");

  const cleanupService = new HeartbeatCleanupService(store, config);
  cleanupService.start();
  logger.info("Heartbeat cleanup service started");

  const app = await createApp({ config, store, subs });

  const shutdown = async () => {
    logger.info("Shutting down server");
    persistedSyncPoller.stop();
    poller.stop();
    cleanupService.stop();
    store.stop();
    await app.close();
    await scylla.shutdown();
    logger.info("Server shutdown complete");
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());

  await app.listen({ host: config.host, port: config.port });
  logger.info(`Server listening on ${config.host}:${config.port}`);
}

main().catch((err) => {
  logger.error("Server startup failed", { error: err });
  process.exit(1);
});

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
import { OrphanSweeper } from "./store/orphanSweeper.js";
import { ChangePoller } from "./subscriptions/changePoller.js";
import { SubscriptionManager } from "./subscriptions/subscriptionManager.js";
import { PersistedSubscriptionSyncPoller } from "./subscriptions/persistedSubscriptionSyncPoller.js";
import logger from "./logger.js";
import { runShutdown } from "./shutdown.js";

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

  const orphanSweeper = new OrphanSweeper(
    store,
    (config.orphanSweepSeconds ?? 0) * 1000,
  );
  orphanSweeper.start();

  // Declared before the app so the readiness probe can report "not ready" as soon as shutdown starts,
  // letting a load balancer stop sending traffic while in-flight requests finish.
  let shuttingDown = false;
  const app = await createApp({
    config,
    store,
    subs,
    readiness: async () => {
      if (shuttingDown) throw new Error("shutting down");
      await scylla.client.execute("SELECT key FROM system.local");
    },
  });

  const shutdown = async (reason: string, exitCode = 0) => {
    if (shuttingDown) {
      // A second signal means "now".
      logger.error("Second shutdown request; exiting immediately", { reason });
      process.exit(1);
    }
    shuttingDown = true;
    logger.info("Shutting down server", { reason });
    const clean = await runShutdown(
      [
        // Stop producing work first...
        {
          name: "persisted subscription sync",
          run: () => persistedSyncPoller.stop(),
        },
        { name: "change poller", run: () => poller.stop() },
        { name: "heartbeat cleanup", run: () => cleanupService.stop() },
        { name: "orphan sweep", run: () => orphanSweeper.stop() },
        { name: "read model reconcile", run: () => store.stop() },
        { name: "subscription timers", run: () => subs.shutdown() },
        // ...then tell WebSocket clients to reconnect elsewhere, rather than just dropping them...
        {
          name: "websocket clients",
          run: () => {
            for (const client of app.websocketServer.clients) {
              client.close(1001, "server shutting down");
            }
          },
        },
        // ...stop accepting requests and let in-flight ones finish...
        { name: "http server", run: () => app.close() },
        // ...and only then drop the database connection they were using.
        { name: "scylla", run: () => scylla.shutdown() },
      ],
      (config.shutdownTimeoutSeconds ?? 10) * 1000,
    );
    logger.info("Server shutdown complete", { clean });
    process.exit(clean ? exitCode : 1);
  };
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  // A crash must still release the database and tell clients, then exit non-zero so a supervisor
  // restarts the process.
  process.on("uncaughtException", (err) => {
    logger.error("Uncaught exception", {
      error: String(err),
      stack: err.stack,
    });
    void shutdown("uncaughtException", 1);
  });
  process.on("unhandledRejection", (reason) => {
    logger.error("Unhandled promise rejection", { reason: String(reason) });
    void shutdown("unhandledRejection", 1);
  });

  await app.listen({ host: config.host, port: config.port });
  logger.info(`Server listening on ${config.host}:${config.port}`);
}

main().catch((err) => {
  logger.error("Server startup failed", { error: err });
  process.exit(1);
});

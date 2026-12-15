/**
 * Persisted subscription synchronization poller.
 *
 * This module periodically reconciles the persisted_subscriptions table from Scylla
 * into each instance's in-memory SubscriptionManager. This ensures multi-instance
 * consistency for the Query API /subscriptions endpoint.
 */
import type { SubscriptionManager } from "./subscriptionManager.js";
import logger from "../logger.js";

/**
 * Polls ScyllaDB for persisted subscription changes and syncs them to the local manager.
 * Ensures consistency across multiple registry instances.
 */
export class PersistedSubscriptionSyncPoller {
  private readonly mgr: SubscriptionManager;
  private readonly intervalMs: number;
  private timer: ReturnType<typeof setInterval> | null = null;
  private inFlight = false;
  /** The run in progress, so `stop()` can wait for it. */
  private current: Promise<void> | null = null;

  /**
   * Creates a new persisted subscription sync poller.
   */
  constructor(mgr: SubscriptionManager, intervalMs: number) {
    this.mgr = mgr;
    this.intervalMs = intervalMs;
  }

  /**
   * Starts the sync poller with periodic synchronization.
   */
  start() {
    if (this.timer) return;
    logger.info("Starting persisted subscription sync poller", {
      intervalMs: this.intervalMs,
    });
    this.timer = setInterval(() => void this.syncOnce(), this.intervalMs);
  }

  /**
   * Stops the sync poller.
   */
  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    // Let a run that is mid-query finish: the database connection is closed straight after.
    await this.current;
    logger.info("Stopped persisted subscription sync poller");
  }

  /**
   * Performs a single synchronization of persisted subscriptions.
   */
  syncOnce(): Promise<void> {
    if (this.inFlight) return Promise.resolve();
    this.inFlight = true;
    const run = (async () => {
      try {
        await this.mgr.refreshPersistedTtls();
        await this.mgr.syncPersistedFromStore();
        logger.debug("Persisted subscription sync completed");
      } catch (err) {
        // A failed pass is retried on the next tick; it must not become an unhandled rejection.
        logger.warn("Persisted subscription sync failed", {
          error: String(err),
        });
      } finally {
        this.inFlight = false;
        this.current = null;
      }
    })();
    this.current = run;
    return run;
  }
}

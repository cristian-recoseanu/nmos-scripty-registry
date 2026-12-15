/**
 * Heartbeat cleanup service for garbage collection of stale nodes.
 *
 * This module implements IS-04 heartbeating garbage collection by periodically
 * cleaning up nodes that haven't sent heartbeats within the configured interval,
 * along with all their associated resources.
 */
import { compareTai, taiFromDate } from "../tai.js";
import type { RegistryPort } from "./registryPort.js";
import type { RegistryConfig } from "../config.js";
import logger from "../logger.js";

/**
 * Service for cleaning up stale nodes and their resources based on heartbeat intervals.
 * Implements the IS-04 heartbeating garbage collection behavior.
 */
export class HeartbeatCleanupService {
  private readonly store: RegistryPort;
  private readonly config: RegistryConfig;
  private readonly intervalMs: number;
  /**
   * Time between cleanup runs. A node is collected at the first run after its timeout, so this is
   * also how late it can be. The IS-04 conformance suite allows only one second after the timeout,
   * so the tick must stay well under that. Each run reads one small table (node_health), so
   * running twice a second is cheap.
   */
  private readonly pollMs = 500;
  private timeoutId: ReturnType<typeof setTimeout> | null = null;
  private isRunning = false;
  /** The cleanup run in progress, so `stop()` can wait for it. */
  private current: Promise<void> | null = null;

  /**
   * Creates a new heartbeat cleanup service.
   */
  constructor(store: RegistryPort, config: RegistryConfig) {
    this.store = store;
    this.config = config;
    this.intervalMs = config.heartbeatGcIntervalSeconds * 1000;
  }

  /**
   * Start the heartbeat cleanup service.
   * Runs periodically based on the configured garbage collection interval.
   */
  start(): void {
    if (this.isRunning) {
      return;
    }

    this.isRunning = true;
    logger.info(
      `Starting heartbeat cleanup service with ${this.config.heartbeatGcIntervalSeconds}s interval`,
    );

    // Run immediately on start, then schedule periodic runs
    void this.runCleanup();
    this.scheduleNextRun();
  }

  /**
   * Stop the heartbeat cleanup service.
   */
  async stop(): Promise<void> {
    if (!this.isRunning) {
      return;
    }

    this.isRunning = false;
    if (this.timeoutId) {
      clearTimeout(this.timeoutId);
      this.timeoutId = null;
    }
    // Wait for a run that is mid-query: the database connection is closed straight after.
    await this.current;
    logger.info("Stopped heartbeat cleanup service");
  }

  /**
   * Perform a single cleanup run for stale nodes.
   */
  runCleanup(): Promise<void> {
    const run = this.cleanup().finally(() => {
      if (this.current === run) this.current = null;
    });
    this.current = run;
    return run;
  }

  private async cleanup(): Promise<void> {
    try {
      const cutoffTai = this.getCutoffTai();
      const staleNodes = await this.store.listStaleNodes(cutoffTai);

      if (staleNodes.length === 0) {
        return;
      }

      logger.info(`Found ${staleNodes.length} stale nodes for cleanup`);

      for (const node of staleNodes) {
        try {
          // Another instance (or a late heartbeat) may have refreshed the node since the scan.
          const health = await this.store.getHealth(node.id);
          if (health && compareTai(health.updated_tai, cutoffTai) > 0) {
            logger.debug("Node heartbeat arrived during cleanup; skipping", {
              nodeId: node.id.toString(),
            });
            continue;
          }
          const deletedTypes = await this.store.deleteResourcesByNode(node.id);
          logger.info(
            `Cleaned up node ${node.id} (last heartbeat: ${node.updated_tai}), deleted: ${deletedTypes.join(", ")}`,
          );
        } catch (error) {
          logger.error(`Failed to cleanup node ${node.id}`, { error });
        }
      }
    } catch (error) {
      logger.error("Heartbeat cleanup failed", { error });
    }
  }

  /**
   * Calculate the cutoff TAI timestamp for determining stale nodes.
   * Nodes with heartbeats older than this cutoff will be cleaned up.
   */
  private getCutoffTai(): string {
    const cutoffDate = new Date(Date.now() - this.intervalMs);
    return taiFromDate(cutoffDate);
  }

  /**
   * Schedule the next cleanup run.
   */
  private scheduleNextRun(): void {
    if (!this.isRunning) {
      return;
    }

    this.timeoutId = setTimeout(
      () => {
        if (this.isRunning) {
          void this.runCleanup().then(() => {
            this.scheduleNextRun();
          });
        }
      },
      this.pollMs * (0.8 + Math.random() * 0.4),
    );
  }
}

/**
 * Gives every registered Node a health record.
 *
 * Garbage collection only scans health records. Nodes registered by an older version have none, so
 * without this they would never expire. Their baseline is the time of this call.
 * Returns the number of records created.
 */
export async function backfillNodeHealth(store: RegistryPort): Promise<number> {
  let created = 0;
  for (const node of await store.listResources("nodes")) {
    if (!(await store.getHealth(node.id))) {
      await store.upsertHealth(node.id, "{}");
      created++;
    }
  }
  if (created > 0) {
    logger.info("Created missing node health records", { created });
  }
  return created;
}

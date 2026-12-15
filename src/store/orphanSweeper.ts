/**
 * Removes resources whose parent no longer exists.
 *
 * Deleting a Node or Device deletes its children first, one write at a time, so a registry that
 * stops part-way (a crash, a lost database connection), or a child registered at the instant its
 * parent is deleted, can leave children behind. They would show up in queries under a parent that
 * is gone. This sweep finds and deletes them.
 *
 * It never deletes on a single sighting: a child must be an orphan on two consecutive sweeps and
 * its parent still missing when re-read from the store, so a slow read model or an in-flight
 * registration is not mistaken for an orphan.
 */
import cassandra from "cassandra-driver";
import logger from "../logger.js";
import type { RegistryPort, ResourcePlural } from "./registryPort.js";
import {
  DEVICE_CHILD_TYPES,
  cascadeDeleteDevice,
  parentOf,
} from "./relations.js";

export type SweepResult = { deleted: number; suspects: number };

export class OrphanSweeper {
  private timer: ReturnType<typeof setInterval> | null = null;
  private current: Promise<unknown> | null = null;
  /** "type/id" of resources that were orphans on the previous sweep. */
  private suspects = new Set<string>();

  constructor(
    private readonly store: Pick<
      RegistryPort,
      "listResources" | "getResource" | "deleteResource" | "listChildren"
    >,
    private readonly intervalMs: number,
  ) {}

  start() {
    if (this.timer || this.intervalMs <= 0) return;
    this.timer = setInterval(() => void this.sweepOnce(), this.intervalMs);
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await this.current;
  }

  /** Runs one sweep. Never throws; sweeps do not overlap. */
  sweepOnce(): Promise<SweepResult> {
    if (this.current)
      return Promise.resolve({ deleted: 0, suspects: this.suspects.size });
    const run = this.sweep()
      .catch((err) => {
        logger.error("Orphan sweep failed", { error: err });
        return { deleted: 0, suspects: this.suspects.size };
      })
      .finally(() => {
        this.current = null;
      });
    this.current = run;
    return run;
  }

  private async sweep(): Promise<SweepResult> {
    const nodeIds = new Set(
      (await this.store.listResources("nodes")).map((r) => r.id.toString()),
    );
    const devices = await this.store.listResources("devices");
    const deviceIds = new Set(devices.map((r) => r.id.toString()));

    const candidates: {
      type: ResourcePlural;
      id: cassandra.types.Uuid;
      parentType: "nodes" | "devices";
      parentId: string;
    }[] = [];
    for (const row of devices) {
      const p = parentOf("devices", row.json);
      if (p && !nodeIds.has(p.id.toLowerCase())) {
        candidates.push({
          type: "devices",
          id: row.id,
          parentType: "nodes",
          parentId: p.id,
        });
      }
    }
    for (const type of DEVICE_CHILD_TYPES) {
      for (const row of await this.store.listResources(type)) {
        const p = parentOf(type, row.json);
        if (p && !deviceIds.has(p.id.toLowerCase())) {
          candidates.push({
            type,
            id: row.id,
            parentType: "devices",
            parentId: p.id,
          });
        }
      }
    }

    const next = new Set<string>();
    let deleted = 0;
    for (const c of candidates) {
      const key = `${c.type}/${c.id.toString()}`;
      if (!this.suspects.has(key)) {
        next.add(key); // first sighting: wait for the next sweep
        continue;
      }
      // Confirm against the store itself before deleting anything.
      const parent = await this.store.getResource(
        c.parentType,
        cassandra.types.Uuid.fromString(c.parentId),
      );
      if (parent) continue;
      const removed =
        c.type === "devices"
          ? (await cascadeDeleteDevice(this.store, c.id)).length
          : (await this.store.deleteResource(c.type, c.id))
            ? 1
            : 0;
      deleted += removed;
      if (removed > 0) {
        logger.info("Removed orphaned resource", {
          type: c.type,
          id: c.id.toString(),
          missingParent: `${c.parentType}/${c.parentId}`,
        });
      }
    }
    this.suspects = next;
    return { deleted, suspects: next.size };
  }
}

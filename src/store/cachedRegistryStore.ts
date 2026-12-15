/**
 * In-memory read model over a RegistryPort.
 *
 * Listing a resource type from ScyllaDB reads a whole partition, and the Query API, WebSocket
 * snapshots and cascade deletes all list. This wrapper loads every resource once, serves
 * `listResources` and `listChildren` from memory, and keeps itself current from two sources:
 *
 *  - its own writes, applied as soon as they complete (so a write is visible to the next read on
 *    this instance), and
 *  - the change log, via `applyChange`, which the ChangePoller feeds for writes by other instances.
 *
 * Every update re-reads the one resource from the underlying store rather than trusting an event's
 * payload. The database is the source of truth, so events arriving late, duplicated or out of order
 * cannot leave the view older than the database. A periodic reconcile compares the whole view with
 * the store as a safety net (an event can be missed, e.g. if it is delayed beyond the poller's
 * look-back).
 *
 * Point reads (`getResource`) and everything else go straight to the underlying store.
 */
import cassandra from "cassandra-driver";
import logger from "../logger.js";
import { KeyedMutex } from "./keyedMutex.js";
import {
  cascadeDeleteNode,
  childTypesOf,
  parentOf,
  type ChildRef,
  type ParentType,
} from "./relations.js";
import type {
  ChangeEventRow,
  RegistryPort,
  ResourcePlural,
  StoredResource,
} from "./registryPort.js";

const ALL_TYPES: readonly ResourcePlural[] = [
  "nodes",
  "devices",
  "sources",
  "flows",
  "senders",
  "receivers",
];

type Entry = { row: StoredResource; parentKey: string | null };

export class CachedRegistryStore implements RegistryPort {
  private readonly inner: RegistryPort;
  private readonly views = new Map<ResourcePlural, Map<string, Entry>>();
  /** "<parentType>:<parentId>" -> set of "<childType>/<childId>" */
  private readonly children = new Map<string, Set<string>>();
  private readonly locks = new KeyedMutex();
  private readonly pending = new Set<Promise<unknown>>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private reconciling = false;

  constructor(inner: RegistryPort) {
    this.inner = inner;
    for (const t of ALL_TYPES) this.views.set(t, new Map());
  }

  /** Loads every resource from the underlying store. Call before serving reads. */
  async load(): Promise<void> {
    for (const type of ALL_TYPES) {
      const rows = await this.inner.listResources(type);
      for (const row of rows) this.put(type, row);
    }
    logger.info("Read model loaded", { resources: this.size() });
  }

  /** Total resources held. */
  size(): number {
    let n = 0;
    for (const v of this.views.values()) n += v.size;
    return n;
  }

  /** Starts periodic reconciliation against the underlying store. */
  startReconcile(intervalMs: number): void {
    if (this.timer || intervalMs <= 0) return;
    this.timer = setInterval(() => void this.reconcileOnce(), intervalMs);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Resolves when every refresh started by `applyChange` has finished. */
  async idle(): Promise<void> {
    while (this.pending.size > 0) await Promise.allSettled([...this.pending]);
  }

  /**
   * Notes that a resource changed (a change-log event from any instance) and refreshes it from the
   * store in the background.
   */
  applyChange(ev: ChangeEventRow): void {
    const p = this.refresh(ev.resource_type, ev.resource_id.toString())
      .catch((err: unknown) => {
        logger.warn("Read model refresh failed; reconcile will repair it", {
          type: ev.resource_type,
          id: ev.resource_id.toString(),
          error: String(err),
        });
      })
      .finally(() => this.pending.delete(p));
    this.pending.add(p);
  }

  /**
   * Compares the whole view with the store and refreshes every resource that differs. Returns the
   * number of differences found. A non-zero count means events were missed (or a write raced the
   * scan), so it is logged.
   */
  async reconcileOnce(): Promise<number> {
    if (this.reconciling) return 0;
    this.reconciling = true;
    try {
      let diffs = 0;
      for (const type of ALL_TYPES) {
        const view = this.views.get(type)!;
        const rows = await this.inner.listResources(type);
        const seen = new Set<string>();
        const stale: string[] = [];
        for (const row of rows) {
          const id = row.id.toString();
          seen.add(id);
          const cur = view.get(id);
          if (
            !cur ||
            cur.row.updated_tai !== row.updated_tai ||
            cur.row.json !== row.json
          ) {
            stale.push(id);
          }
        }
        for (const id of view.keys()) if (!seen.has(id)) stale.push(id);
        for (const id of stale) await this.refresh(type, id);
        diffs += stale.length;
      }
      if (diffs > 0) {
        logger.warn("Read model reconcile repaired differences", { diffs });
      }
      return diffs;
    } catch (err) {
      logger.error("Read model reconcile failed", { error: String(err) });
      return 0;
    } finally {
      this.reconciling = false;
    }
  }

  // --- view maintenance -------------------------------------------------

  /** Re-reads one resource from the store and makes the view match it. */
  private refresh(type: ResourcePlural, id: string): Promise<void> {
    return this.locks.run(`${type}/${id}`, async () => {
      const uuid = cassandra.types.Uuid.fromString(id);
      const row = await this.inner.getResource(type, uuid);
      if (row) this.put(type, { id: uuid, ...row });
      else this.drop(type, id);
    });
  }

  private put(type: ResourcePlural, row: StoredResource): void {
    const id = row.id.toString();
    this.drop(type, id);
    const parent = parentOf(type, row.json);
    const parentKey = parent ? `${parent.type}:${parent.id}` : null;
    this.views.get(type)!.set(id, { row, parentKey });
    if (parentKey) {
      let set = this.children.get(parentKey);
      if (!set) this.children.set(parentKey, (set = new Set()));
      set.add(`${type}/${id}`);
    }
  }

  private drop(type: ResourcePlural, id: string): void {
    const view = this.views.get(type)!;
    const cur = view.get(id);
    if (!cur) return;
    view.delete(id);
    if (cur.parentKey) {
      const set = this.children.get(cur.parentKey);
      set?.delete(`${type}/${id}`);
      if (set && set.size === 0) this.children.delete(cur.parentKey);
    }
  }

  // --- RegistryPort: served from memory ----------------------------------

  listResources(type: ResourcePlural): Promise<StoredResource[]> {
    return Promise.resolve(
      [...this.views.get(type)!.values()].map((e) => e.row),
    );
  }

  listChildren(parentType: ParentType, parentId: string): Promise<ChildRef[]> {
    const refs = this.children.get(`${parentType}:${parentId}`);
    const out: ChildRef[] = [];
    if (!refs) return Promise.resolve(out);
    // Deletion order: follow childTypesOf, as the other stores do.
    for (const type of childTypesOf(parentType)) {
      for (const ref of refs) {
        if (!ref.startsWith(`${type}/`)) continue;
        const entry = this.views.get(type)!.get(ref.slice(type.length + 1));
        if (entry) out.push({ type, id: entry.row.id });
      }
    }
    return Promise.resolve(out);
  }

  // --- RegistryPort: writes go to the store, then update the view -----------

  async upsertResource(
    type: ResourcePlural,
    id: cassandra.types.Uuid,
    apiVersion: string,
    json: string,
  ): Promise<{ created: boolean; updated_tai: string }> {
    const res = await this.inner.upsertResource(type, id, apiVersion, json);
    await this.refresh(type, id.toString());
    return res;
  }

  async deleteResource(
    type: ResourcePlural,
    id: cassandra.types.Uuid,
  ): Promise<boolean> {
    const res = await this.inner.deleteResource(type, id);
    await this.refresh(type, id.toString());
    return res;
  }

  async deleteResourcesByNode(
    nodeId: cassandra.types.Uuid,
  ): Promise<ResourcePlural[]> {
    // Cascade through this wrapper: children are found in the index, and each deletion updates the
    // view. Only the health record is left for the underlying store.
    const deleted = await cascadeDeleteNode(this, nodeId);
    await this.inner.deleteNodeHealth(nodeId);
    return deleted;
  }

  // --- RegistryPort: straight delegation ------------------------------------

  getResource(type: ResourcePlural, id: cassandra.types.Uuid) {
    return this.inner.getResource(type, id);
  }
  fetchChangesAfter(
    ...args: Parameters<RegistryPort["fetchChangesAfter"]>
  ): ReturnType<RegistryPort["fetchChangesAfter"]> {
    return this.inner.fetchChangesAfter(...args);
  }
  upsertHealth(nodeId: cassandra.types.Uuid, json: string) {
    return this.inner.upsertHealth(nodeId, json);
  }
  deleteNodeHealth(nodeId: cassandra.types.Uuid) {
    return this.inner.deleteNodeHealth(nodeId);
  }
  getHealth(nodeId: cassandra.types.Uuid) {
    return this.inner.getHealth(nodeId);
  }
  savePersistedSubscription(
    ...args: Parameters<RegistryPort["savePersistedSubscription"]>
  ) {
    return this.inner.savePersistedSubscription(...args);
  }
  deletePersistedSubscription(id: cassandra.types.Uuid) {
    return this.inner.deletePersistedSubscription(id);
  }
  getPersistedSubscription(id: cassandra.types.Uuid) {
    return this.inner.getPersistedSubscription(id);
  }
  listPersistedSubscriptions() {
    return this.inner.listPersistedSubscriptions();
  }
  listStaleNodes(cutoffTai: string) {
    return this.inner.listStaleNodes(cutoffTai);
  }
}

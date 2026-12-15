/**
 * ScyllaDB implementation of the RegistryPort interface.
 *
 * This module provides the production persistence layer using ScyllaDB (Cassandra-compatible).
 * It handles all database operations for resources, change log, health records, and subscriptions.
 */
import cassandra from "cassandra-driver";
import { compareTai, taiFromDate, taiNow } from "../tai.js";
import type {
  ChangeEventRow,
  RegistryPort,
  ResourcePlural,
} from "./registryPort.js";
import { KeyedMutex } from "./keyedMutex.js";
import {
  cascadeDeleteNode,
  scanChildren,
  type ChildRef,
  type ParentType,
} from "./relations.js";
import { newChangeKey, timeUuidAtHourStart } from "./timeBuckets.js";
import logger from "../logger.js";

const UPSERT_RESOURCE = `
  INSERT INTO resources (resource_type, id, api_version, json, created_tai, updated_tai)
  VALUES (?, ?, ?, ?, ?, ?)
`;

const SELECT_RESOURCE = `
  SELECT resource_type, id, api_version, json, created_tai, updated_tai
  FROM resources WHERE resource_type = ? AND id = ?
`;

const SELECT_TYPE = `
  SELECT resource_type, id, api_version, json, created_tai, updated_tai
  FROM resources WHERE resource_type = ?
`;

const DELETE_RESOURCE = `
  DELETE FROM resources WHERE resource_type = ? AND id = ?
`;

const INSERT_CHANGE = `
  INSERT INTO change_log (hour_bucket, event_id, resource_type, resource_id, action, pre_json, post_json, resource_api_version)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?)
`;

const SELECT_CHANGES_AFTER = `
  SELECT hour_bucket, event_id, resource_type, resource_id, action, pre_json, post_json, resource_api_version
  FROM change_log WHERE hour_bucket = ? AND event_id > ?
  ORDER BY event_id ASC
  LIMIT ?
`;

const UPSERT_HEALTH = `
  INSERT INTO node_health (node_id, json, updated_tai) VALUES (?, ?, ?)
`;

const SELECT_HEALTH = `SELECT node_id, json, updated_tai FROM node_health WHERE node_id = ?`;

const UPSERT_PERSISTED_SUB = `INSERT INTO persisted_subscriptions (id, json) VALUES (?, ?) USING TTL ?`;
const DELETE_PERSISTED_SUB = `DELETE FROM persisted_subscriptions WHERE id = ?`;
const SELECT_ALL_PERSISTED_SUBS = `SELECT id, json FROM persisted_subscriptions`;
const SELECT_PERSISTED_SUB = `SELECT id, json FROM persisted_subscriptions WHERE id = ?`;

const SELECT_STALE_NODES = `SELECT node_id, updated_tai FROM node_health`;
const DELETE_NODE_HEALTH = `DELETE FROM node_health WHERE node_id = ?`;

/**
 * ScyllaDB-based implementation of the registry store.
 * Uses prepared statements and batch operations for performance.
 */
export class ScyllaRegistryStore implements RegistryPort {
  private readonly client: cassandra.Client;

  /** Serialises writes to the same resource within this process. */
  private readonly writeLocks = new KeyedMutex();

  constructor(client: cassandra.Client) {
    this.client = client;
  }

  /**
   * Reads *every* row a query matches.
   *
   * `client.execute()` on its own returns only the first page (the driver's default `fetchSize` is
   * 5000), silently dropping the rest. Iterating the result set fetches the following pages, so use
   * this for any query that is not bounded by a primary key or LIMIT.
   */
  private async selectAll(
    query: string,
    params: unknown[],
  ): Promise<cassandra.types.Row[]> {
    const res = await this.client.execute(query, params, { prepare: true });
    const rows: cassandra.types.Row[] = [];
    for await (const row of res) rows.push(row);
    return rows;
  }

  /**
   * Retrieves a single resource from ScyllaDB.
   */
  async getResource(
    type: ResourcePlural,
    id: cassandra.types.Uuid,
  ): Promise<{
    api_version: string;
    json: string;
    created_tai: string;
    updated_tai: string;
  } | null> {
    const res = await this.client.execute(SELECT_RESOURCE, [type, id], {
      prepare: true,
    });
    const row = res.first();
    if (!row) return null;
    return {
      api_version: row.get("api_version"),
      json: row.get("json"),
      created_tai: row.get("created_tai"),
      updated_tai: row.get("updated_tai"),
    };
  }

  /**
   * Lists all resources of a given type from ScyllaDB.
   */
  async listResources(type: ResourcePlural) {
    const rows = await this.selectAll(SELECT_TYPE, [type]);
    return rows.map((row) => ({
      id: row.get("id") as cassandra.types.Uuid,
      api_version: row.get("api_version"),
      json: row.get("json"),
      created_tai: row.get("created_tai"),
      updated_tai: row.get("updated_tai"),
    }));
  }

  /**
   * Creates or updates a resource in ScyllaDB.
   *
   * Writes to one resource are serialised within the process, so `created` and the change log's
   * `pre_json` are right even when a Node re-registers while a previous request is in flight. The
   * resource row and its change-log row are written in one batch.
   *
   * Known limit: this is not coordinated between registry instances. Two instances creating the
   * same resource at the same instant both report `created` and both log a "create" event. A
   * lightweight transaction would fix that, but Scylla does not support LWT on tablets keyspaces
   * (the default since 6.x), so it is deliberately not used.
   */
  async upsertResource(
    type: ResourcePlural,
    id: cassandra.types.Uuid,
    apiVersion: string,
    json: string,
  ): Promise<{ created: boolean; updated_tai: string }> {
    return this.writeLocks.run(`${type}/${id.toString()}`, async () => {
      const now = taiNow();
      const prev = await this.getResource(type, id);
      const isCreate = !prev;
      await this.client.batch(
        [
          {
            query: UPSERT_RESOURCE,
            params: [type, id, apiVersion, json, prev?.created_tai ?? now, now],
          },
          this.changeInsert(
            type,
            id,
            isCreate ? "create" : "update",
            prev?.json ?? null,
            json,
            apiVersion,
          ),
        ],
        { prepare: true },
      );
      logger.debug("Resource upserted in Scylla", {
        type,
        id: id.toString(),
        action: isCreate ? "create" : "update",
      });
      return { created: isCreate, updated_tai: now };
    });
  }

  /** Builds a change-log insert whose hour bucket matches its timeuuid. */
  private changeInsert(
    type: ResourcePlural,
    id: cassandra.types.Uuid,
    action: "create" | "update" | "delete",
    preJson: string | null,
    postJson: string | null,
    apiVersion: string,
  ): { query: string; params: unknown[] } {
    const { hourBucket, eventId } = newChangeKey();
    return {
      query: INSERT_CHANGE,
      params: [
        hourBucket,
        eventId,
        type,
        id,
        action,
        preJson,
        postJson,
        apiVersion,
      ],
    };
  }

  /**
   * Deletes a resource from ScyllaDB.
   * Uses a batch operation to delete the resource and append to the change log atomically.
   */
  async deleteResource(
    type: ResourcePlural,
    id: cassandra.types.Uuid,
  ): Promise<boolean> {
    return this.writeLocks.run(`${type}/${id.toString()}`, async () => {
      const prev = await this.getResource(type, id);
      if (!prev) return false;
      await this.client.batch(
        [
          { query: DELETE_RESOURCE, params: [type, id] },
          this.changeInsert(
            type,
            id,
            "delete",
            prev.json,
            null,
            prev.api_version,
          ),
        ],
        { prepare: true },
      );
      logger.debug("Resource deleted from Scylla", { type, id: id.toString() });
      return true;
    });
  }

  /**
   * Fetches change log events from ScyllaDB after a given timestamp.
   * Queries within a specific hour bucket for efficiency.
   */
  async fetchChangesAfter(
    hourBucket: string,
    after: cassandra.types.TimeUuid | undefined,
    limit: number,
  ): Promise<ChangeEventRow[]> {
    const min = after ?? timeUuidAtHourStart(hourBucket);
    const res = await this.client.execute(
      SELECT_CHANGES_AFTER,
      [hourBucket, min, limit],
      {
        prepare: true,
      },
    );
    return res.rows.map((row) => ({
      hour_bucket: row.get("hour_bucket"),
      event_id: row.get("event_id"),
      resource_type: row.get("resource_type"),
      resource_id: row.get("resource_id"),
      action: row.get("action"),
      pre_json: row.get("pre_json"),
      post_json: row.get("post_json"),
      resource_api_version: row.get("resource_api_version") ?? null,
    }));
  }

  /**
   * Updates or creates a node health record in ScyllaDB.
   */
  async upsertHealth(
    nodeId: cassandra.types.Uuid,
    json: string,
  ): Promise<void> {
    await this.client.execute(UPSERT_HEALTH, [nodeId, json, taiFromDate()], {
      prepare: true,
    });
  }

  /**
   * Retrieves a node's health record from ScyllaDB.
   */
  async getHealth(
    nodeId: cassandra.types.Uuid,
  ): Promise<{ json: string; updated_tai: string } | null> {
    const res = await this.client.execute(SELECT_HEALTH, [nodeId], {
      prepare: true,
    });
    const row = res.first();
    if (!row) return null;
    return { json: row.get("json"), updated_tai: row.get("updated_tai") };
  }

  /**
   * Saves a persisted subscription definition to ScyllaDB.
   */
  async savePersistedSubscription(
    id: cassandra.types.Uuid,
    json: string,
    ttlSeconds: number,
  ) {
    await this.client.execute(UPSERT_PERSISTED_SUB, [id, json, ttlSeconds], {
      prepare: true,
    });
  }

  /**
   * Deletes a persisted subscription from ScyllaDB.
   */
  async deletePersistedSubscription(id: cassandra.types.Uuid) {
    await this.client.execute(DELETE_PERSISTED_SUB, [id], { prepare: true });
  }

  /**
   * Fetches a single persisted subscription by ID from ScyllaDB.
   */
  async getPersistedSubscription(
    id: cassandra.types.Uuid,
  ): Promise<{ id: cassandra.types.Uuid; json: string } | null> {
    const res = await this.client.execute(SELECT_PERSISTED_SUB, [id], {
      prepare: true,
    });
    const row = res.first();
    if (!row) return null;
    return { id: row.get("id"), json: row.get("json") };
  }

  /**
   * Lists all persisted subscriptions from ScyllaDB.
   */
  async listPersistedSubscriptions(): Promise<
    Array<{ id: cassandra.types.Uuid; json: string }>
  > {
    const rows = await this.selectAll(SELECT_ALL_PERSISTED_SUBS, []);
    return rows.map((row) => ({
      id: row.get("id"),
      json: row.get("json"),
    }));
  }

  /**
   * Lists nodes whose last heartbeat is at or before the cutoff.
   *
   * Reads only `node_health` (one small row per node). A Node gets a health row when it registers
   * (see the Registration API) and at start-up for nodes registered before that was the case, so
   * there is no need to also scan the resources table. Health rows without a Node are returned
   * too; deleting them is how orphans are cleaned up.
   */
  async listStaleNodes(
    cutoffTai: string,
  ): Promise<Array<{ id: cassandra.types.Uuid; updated_tai: string }>> {
    const rows = await this.selectAll(SELECT_STALE_NODES, []);
    const stale: Array<{ id: cassandra.types.Uuid; updated_tai: string }> = [];
    for (const row of rows) {
      const updatedTai: string = row.get("updated_tai");
      if (compareTai(updatedTai, cutoffTai) <= 0) {
        stale.push({ id: row.get("node_id"), updated_tai: updatedTai });
      }
    }
    return stale;
  }

  async deleteNodeHealth(nodeId: cassandra.types.Uuid): Promise<void> {
    await this.client.execute(DELETE_NODE_HEALTH, [nodeId], { prepare: true });
  }

  /** Direct children of a Node or Device (a scan; use CachedRegistryStore for an index). */
  listChildren(parentType: ParentType, parentId: string): Promise<ChildRef[]> {
    return scanChildren(this, parentType, parentId);
  }

  /**
   * Deletes all resources associated with a node: each device's children, the devices, then the
   * node and its health record.
   */
  async deleteResourcesByNode(
    nodeId: cassandra.types.Uuid,
  ): Promise<ResourcePlural[]> {
    const deletedTypes = await cascadeDeleteNode(this, nodeId);
    // Always drop the health record, even if the node itself was already gone.
    await this.deleteNodeHealth(nodeId);
    logger.info("Deleted resources by node from Scylla", {
      nodeId: nodeId.toString(),
      deletedTypes,
    });
    return deletedTypes;
  }
}

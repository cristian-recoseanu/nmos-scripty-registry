/**
 * Parent/child relationships between IS-04 resources.
 *
 * A Device belongs to a Node (`node_id`); Sources, Flows, Senders and Receivers belong to a Device
 * (`device_id`). Cascade deletes and the in-memory read model use these to find a resource's
 * children without scanning the whole registry.
 */
import type cassandra from "cassandra-driver";
import type { RegistryPort, ResourcePlural } from "./registryPort.js";

export type ParentType = "nodes" | "devices";

/** Child types of a Device, in the order they must be deleted (receivers first). */
export const DEVICE_CHILD_TYPES: readonly ResourcePlural[] = [
  "receivers",
  "senders",
  "flows",
  "sources",
];

export type ChildRef = { type: ResourcePlural; id: cassandra.types.Uuid };

/** The parent a resource points at, from its JSON, or null for Nodes / malformed data. */
export function parentOf(
  type: ResourcePlural,
  json: string,
): { type: ParentType; id: string } | null {
  if (type === "nodes") return null;
  let data: unknown;
  try {
    data = JSON.parse(json);
  } catch {
    return null;
  }
  if (typeof data !== "object" || data === null) return null;
  const rec = data as Record<string, unknown>;
  if (type === "devices") {
    return typeof rec.node_id === "string"
      ? { type: "nodes", id: rec.node_id }
      : null;
  }
  return typeof rec.device_id === "string"
    ? { type: "devices", id: rec.device_id }
    : null;
}

/** Child resource types a parent of `parentType` can have. */
export function childTypesOf(
  parentType: ParentType,
): readonly ResourcePlural[] {
  return parentType === "nodes" ? ["devices"] : DEVICE_CHILD_TYPES;
}

/**
 * Finds children by scanning `store.listResources`. This is the fallback for stores without an
 * index; it costs a read of every resource of the child types.
 */
export async function scanChildren(
  store: Pick<RegistryPort, "listResources">,
  parentType: ParentType,
  parentId: string,
): Promise<ChildRef[]> {
  const out: ChildRef[] = [];
  for (const type of childTypesOf(parentType)) {
    for (const row of await store.listResources(type)) {
      const parent = parentOf(type, row.json);
      if (parent && parent.type === parentType && parent.id === parentId) {
        out.push({ type, id: row.id });
      }
    }
  }
  return out;
}

/**
 * Deletes a Device's children, then the Device. Returns the type of each resource deleted.
 */
export async function cascadeDeleteDevice(
  store: Pick<RegistryPort, "listChildren" | "deleteResource">,
  deviceId: cassandra.types.Uuid,
): Promise<ResourcePlural[]> {
  const deleted: ResourcePlural[] = [];
  for (const child of await store.listChildren(
    "devices",
    deviceId.toString(),
  )) {
    if (await store.deleteResource(child.type, child.id)) {
      deleted.push(child.type);
    }
  }
  if (await store.deleteResource("devices", deviceId)) deleted.push("devices");
  return deleted;
}

/**
 * Deletes everything under a Node (each Device with its children), then the Node itself.
 * Children are found through `listChildren`, so the cost scales with the Node's own resources.
 * Returns the type of each resource deleted.
 */
export async function cascadeDeleteNode(
  store: Pick<RegistryPort, "listChildren" | "deleteResource">,
  nodeId: cassandra.types.Uuid,
): Promise<ResourcePlural[]> {
  const deleted: ResourcePlural[] = [];
  for (const device of await store.listChildren("nodes", nodeId.toString())) {
    deleted.push(...(await cascadeDeleteDevice(store, device.id)));
  }
  if (await store.deleteResource("nodes", nodeId)) deleted.push("nodes");
  return deleted;
}

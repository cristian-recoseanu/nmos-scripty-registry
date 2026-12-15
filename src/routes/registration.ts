/**
 * NMOS Registration API route handlers.
 *
 * This module implements the Registration API endpoints for creating, updating, deleting,
 * and retrieving resources. It also handles node health updates and queries.
 */
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";
import cassandra from "cassandra-driver";
import { sendError } from "../errors.js";
import { parentOf } from "../store/relations.js";
import type { RegistryPort, ResourcePlural } from "../store/registryPort.js";
import type { ResourceValidator } from "../schemas/resourceValidator.js";
import { taiFromDate } from "../tai.js";
import logger from "../logger.js";

/**
 * Request body for resource registration.
 */
type RegBody = {
  type: string;
  data: Record<string, unknown>;
};

/**
 * Maps singular resource types to their plural forms.
 */
const SINGULAR: Record<string, ResourcePlural> = {
  node: "nodes",
  device: "devices",
  source: "sources",
  flow: "flows",
  sender: "senders",
  receiver: "receivers",
};

/**
 * Generates the resource location URL for a registered resource.
 */
function resourceLocation(version: string, plural: ResourcePlural, id: string) {
  return `/x-nmos/registration/${version}/resource/${plural}/${id}`;
}

/**
 * Reads and validates an optional UUID string field from resource payload.
 */
function readUuidField(
  reply: FastifyReply,
  data: Record<string, unknown>,
  field: string,
  opts?: { nullable?: boolean },
): cassandra.types.Uuid | null {
  const value = data[field];
  const nullable = opts?.nullable ?? false;
  if (value === null && nullable) return null;
  if (typeof value !== "string") {
    sendError(reply, 400, `Resource data.${field} must be a string UUID`, null);
    return null;
  }
  try {
    return cassandra.types.Uuid.fromString(value);
  } catch {
    sendError(reply, 400, `Invalid UUID in data.${field}`, null);
    return null;
  }
}

class MutationLock {
  private queue = Promise.resolve();

  async runExclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn);
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }
}

/**
 * Fastify plugin that registers all Registration API routes.
 * Handles resource CRUD operations and health management.
 */
export const registrationRoutes: FastifyPluginAsync<{
  store: RegistryPort;
  apiPathVersion: string;
  /** Schema validator, or null to accept any payload with the required basic fields. */
  validator?: ResourceValidator | null;
}> = async (app, opts) => {
  const { store, apiPathVersion: version, validator } = opts;
  const mutationLock = new MutationLock();

  const deleteChildrenByDevice = async (deviceId: string) => {
    for (const child of await store.listChildren("devices", deviceId)) {
      await store.deleteResource(child.type, child.id);
    }
  };

  const deleteChildrenByNode = async (nodeId: string) => {
    for (const device of await store.listChildren("nodes", nodeId)) {
      await deleteChildrenByDevice(device.id.toString());
      await store.deleteResource("devices", device.id);
    }
  };

  const sleep = async (ms: number) =>
    new Promise<void>((resolve) => {
      setTimeout(resolve, ms);
    });

  const waitForParent = async (
    parentType: ResourcePlural,
    parentId: cassandra.types.Uuid,
  ): Promise<boolean> => {
    const attempts = 5;
    const waitMs = 25;
    for (let i = 0; i < attempts; i += 1) {
      const parent = await store.getResource(parentType, parentId);
      if (parent) return true;
      if (i < attempts - 1) await sleep(waitMs);
    }
    return false;
  };

  app.get("/", async (_req, reply) => {
    return reply.send(["resource/", "health/"]);
  });

  app.options("/resource", async (_req, reply) => reply.code(200).send());
  app.post("/resource", async (req, reply) => {
    return mutationLock.runExclusive(async () => {
      const body = req.body as RegBody | undefined;
      // The body is whatever a client sent, and can be large; log only what identifies the request
      // at info level, and the full body only when debugging.
      logger.info("Resource registration attempt", {
        type: body?.type,
        id: (body?.data as { id?: unknown } | undefined)?.id,
      });
      logger.debug("Resource registration body", { body });
      if (!body?.type || !body.data || typeof body.data !== "object") {
        return sendError(reply, 400, "Invalid registration body", null);
      }
      const plural =
        typeof body.type === "string" && Object.hasOwn(SINGULAR, body.type)
          ? SINGULAR[body.type]
          : undefined;
      if (!plural) {
        return sendError(reply, 400, "Unknown resource type", null);
      }
      if (!Object.hasOwn(body.data, "label")) {
        return sendError(reply, 400, "Resource data.label is required", null);
      }
      const idRaw = body.data.id;
      if (typeof idRaw !== "string") {
        return sendError(
          reply,
          400,
          "Resource data.id must be a string UUID",
          null,
        );
      }
      let id: cassandra.types.Uuid;
      try {
        id = cassandra.types.Uuid.fromString(idRaw);
      } catch {
        return sendError(reply, 400, "Invalid UUID in data.id", null);
      }

      if (validator) {
        const result = validator.validate(version, plural, body.data);
        if (!result.ok) {
          return sendError(
            reply,
            400,
            `Resource data does not conform to the IS-04 ${version} ${body.type} schema`,
            result.errors.join("; "),
          );
        }
      }

      const json = JSON.stringify(body.data);
      const existing = await store.getResource(plural, id);
      if (existing && existing.api_version !== version) {
        void reply.header(
          "Location",
          resourceLocation(existing.api_version, plural, idRaw),
        );
        return sendError(
          reply,
          409,
          "Resource registered under a different API version",
          null,
        );
      }

      // A resource cannot move to another parent: its old parent's cascade delete and the
      // parent/child index both rely on the parent staying put. Re-register under a new id instead.
      if (existing) {
        const before = parentOf(plural, existing.json);
        const after = parentOf(plural, json);
        if (
          before &&
          after &&
          before.id.toLowerCase() !== after.id.toLowerCase()
        ) {
          return sendError(
            reply,
            400,
            `Resource data.${plural === "devices" ? "node_id" : "device_id"} cannot change once registered`,
            `registered under ${before.id}, now ${after.id}`,
          );
        }
      }

      const ensureParentExists = async (
        parentType: ResourcePlural,
        parentId: cassandra.types.Uuid,
        fieldName: string,
      ) => {
        const parentExists = await waitForParent(parentType, parentId);
        if (!parentExists) {
          sendError(
            reply,
            400,
            `Resource data.${fieldName} references unregistered ${parentType.slice(
              0,
              -1,
            )}`,
            null,
          );
          return false;
        }
        return true;
      };

      if (plural === "devices") {
        const nodeId = readUuidField(reply, body.data, "node_id");
        if (!nodeId) return;
        if (!(await ensureParentExists("nodes", nodeId, "node_id"))) return;
      } else if (plural === "receivers") {
        const deviceId = readUuidField(reply, body.data, "device_id");
        if (!deviceId) return;
        if (!(await ensureParentExists("devices", deviceId, "device_id")))
          return;
      } else if (plural === "sources") {
        const deviceId = readUuidField(reply, body.data, "device_id");
        if (!deviceId) return;
        if (!(await ensureParentExists("devices", deviceId, "device_id")))
          return;
      } else if (plural === "flows") {
        const sourceId = readUuidField(reply, body.data, "source_id");
        if (!sourceId) return;
        const deviceId = readUuidField(reply, body.data, "device_id");
        if (!deviceId) return;
        if (!(await ensureParentExists("sources", sourceId, "source_id")))
          return;
        if (!(await ensureParentExists("devices", deviceId, "device_id")))
          return;
      } else if (plural === "senders") {
        const deviceId = readUuidField(reply, body.data, "device_id");
        if (!deviceId) return;
        if (!(await ensureParentExists("devices", deviceId, "device_id")))
          return;
        const flowId = readUuidField(reply, body.data, "flow_id", {
          nullable: true,
        });
        if (flowId === null && body.data.flow_id !== null) return;
      }

      const { created, updated_tai } = await store.upsertResource(
        plural,
        id,
        version,
        json,
      );
      // Registering a Node counts as its first heartbeat. Garbage collection only looks at health
      // records, so every Node needs one from the moment it exists.
      if (plural === "nodes") await store.upsertHealth(id, "{}");
      const loc = resourceLocation(version, plural, idRaw);
      void reply.header("Location", loc);
      void reply.header("X-Paging-Timestamp", updated_tai);
      logger.info("Resource registered", { type: plural, id: idRaw, created });
      if (created) return reply.code(201).send(body.data);
      return reply.code(200).send(body.data);
    });
  });

  const resourcePath = "/resource/:resourceType/:resourceId";

  /**
   * Validates and converts a resource type string to a ResourcePlural.
   */
  async function getResourceType(
    resourceType: string,
  ): Promise<ResourcePlural | null> {
    if (
      resourceType === "nodes" ||
      resourceType === "devices" ||
      resourceType === "sources" ||
      resourceType === "flows" ||
      resourceType === "senders" ||
      resourceType === "receivers"
    ) {
      return resourceType;
    }
    return null;
  }

  /**
   * Handles CORS preflight OPTIONS requests.
   */
  const handleOptions = async (_req: FastifyRequest, reply: FastifyReply) =>
    reply.code(200).send();
  app.options(resourcePath, handleOptions);

  app.delete(resourcePath, async (req, reply) => {
    return mutationLock.runExclusive(async () => {
      const { resourceType, resourceId } = req.params as {
        resourceType: string;
        resourceId: string;
      };
      logger.info("Resource deletion attempt", {
        resourceType,
        resourceId,
        body: req.body,
      });
      const plural = await getResourceType(resourceType);
      if (!plural) return sendError(reply, 404, "Not found", null);
      let id: cassandra.types.Uuid;
      try {
        id = cassandra.types.Uuid.fromString(resourceId);
      } catch {
        return sendError(reply, 404, "Not found", null);
      }
      const existing = await store.getResource(plural, id);
      if (!existing) return sendError(reply, 404, "Not found", null);
      if (plural === "nodes") {
        await deleteChildrenByNode(resourceId);
      } else if (plural === "devices") {
        await deleteChildrenByDevice(resourceId);
      }
      await store.deleteResource(plural, id);
      logger.info("Resource deleted", { resourceType, resourceId });
      return reply.code(204).send();
    });
  });

  app.get(resourcePath, async (req, reply) => {
    const { resourceType, resourceId } = req.params as {
      resourceType: string;
      resourceId: string;
    };
    const plural = await getResourceType(resourceType);
    if (!plural) return sendError(reply, 404, "Not found", null);
    let id: cassandra.types.Uuid;
    try {
      id = cassandra.types.Uuid.fromString(resourceId);
    } catch {
      return sendError(reply, 404, "Not found", null);
    }
    const row = await store.getResource(plural, id);
    if (!row) return sendError(reply, 404, "Not found", null);
    if (row.api_version !== version) {
      void reply.header(
        "Location",
        resourceLocation(row.api_version, plural, resourceId),
      );
      return sendError(
        reply,
        409,
        "Resource registered under a different API version",
        null,
      );
    }
    return reply.send(JSON.parse(row.json));
  });

  const healthPath = "/health/nodes/:nodeId";
  app.options(healthPath, handleOptions);
  app.post(healthPath, async (req, reply) => {
    const { nodeId } = req.params as { nodeId: string };
    logger.debug("Health update received", { nodeId });
    let id: cassandra.types.Uuid;
    try {
      id = cassandra.types.Uuid.fromString(nodeId);
    } catch {
      return sendError(reply, 400, "Invalid node id", null);
    }
    const node = await store.getResource("nodes", id);
    if (!node) return sendError(reply, 404, "Not found", null);
    const payload = (await req.body) as
      Record<string, unknown> | string | undefined;
    const json =
      typeof payload === "string" ? payload : JSON.stringify(payload ?? {});
    await store.upsertHealth(id, json);
    const sec = taiFromDate().split(":")[0] ?? "0";
    return reply.send({ health: sec });
  });

  app.get(healthPath, async (req, reply) => {
    const { nodeId } = req.params as { nodeId: string };
    let id: cassandra.types.Uuid;
    try {
      id = cassandra.types.Uuid.fromString(nodeId);
    } catch {
      return sendError(reply, 404, "Not found", null);
    }
    const row = await store.getHealth(id);
    if (!row) return sendError(reply, 404, "Not found", null);
    return reply.send(JSON.parse(row.json));
  });
};

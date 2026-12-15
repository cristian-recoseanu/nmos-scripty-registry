/**
 * NMOS browse API route handlers.
 *
 * This module provides the site root and hierarchical index routes under /x-nmos for API discovery.
 * Returns arrays of relative path segments for navigation.
 */
import type { FastifyPluginAsync } from "fastify";
import type { RegistryConfig } from "../config.js";
import logger from "../logger.js";

/**
 * Fastify plugin that registers x-nmos browse routes.
 * Provides hierarchical API discovery endpoints.
 */
export const xNmosBrowseRoutes: FastifyPluginAsync<{
  config: RegistryConfig;
}> = async (app, opts) => {
  const versionDirs = opts.config.supportedApiVersions.map((v) => `${v}/`);
  logger.debug("Registered x-nmos browse routes", {
    supportedApiVersions: opts.config.supportedApiVersions,
  });

  // The base of the site. Hosted services are listed as relative paths, like every other index; for
  // now that is only NMOS. Browsers get a landing page for it (see html/pages.ts).
  app.get("/", async (_req, reply) => {
    return reply.send(["x-nmos/"]);
  });

  app.get("/x-nmos", async (_req, reply) => {
    return reply.send(["registration/", "query/"]);
  });

  app.get("/x-nmos/registration", async (_req, reply) => {
    return reply.send([...versionDirs]);
  });

  app.get("/x-nmos/query", async (_req, reply) => {
    return reply.send([...versionDirs]);
  });
};

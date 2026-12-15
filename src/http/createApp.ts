/**
 * Fastify application factory for the NMOS registry HTTP server.
 *
 * This module creates and configures the Fastify application with CORS, WebSocket support,
 * and all NMOS API routes (registration, query, and browse). It does not start the server,
 * allowing the app to be used in tests and production.
 */
import cors from "@fastify/cors";
import websocket from "@fastify/websocket";
import Fastify, { type FastifyBaseLogger } from "fastify";
import type { RegistryConfig } from "../config.js";
import { sendError } from "../errors.js";
import { queryRoutes } from "../routes/query.js";
import { registrationRoutes } from "../routes/registration.js";
import { registerHtmlViews } from "../html/plugin.js";
import { RateLimiter } from "./rateLimiter.js";
import { WebSocketKeepAlive } from "./wsKeepAlive.js";
import { ResourceValidator } from "../schemas/resourceValidator.js";
import { xNmosBrowseRoutes } from "../routes/xNmosBrowse.js";
import type { RegistryPort } from "../store/registryPort.js";
import type { SubscriptionManager } from "../subscriptions/subscriptionManager.js";
import winstonLogger from "../logger.js";

/**
 * Options for creating the Fastify application.
 * Includes configuration, store, subscription manager, and optional logger.
 */
export type CreateAppOptions = {
  config: RegistryConfig;
  store: RegistryPort;
  subs: SubscriptionManager;
  logger?: boolean | FastifyBaseLogger;
  /**
   * Checks that the registry can do useful work (e.g. that the database answers). Rejecting, or
   * taking longer than `READINESS_TIMEOUT_MS`, makes `GET /readyz` answer 503. Without it the
   * registry is always ready.
   */
  readiness?: () => Promise<void>;
};

const READINESS_TIMEOUT_MS = 2000;

/**
 * Creates and configures the Fastify application.
 * Registers plugins, routes, and WebSocket handler. Does not start listening.
 */
export async function createApp(opts: CreateAppOptions) {
  winstonLogger.info("Creating Fastify app", {
    supportedApiVersions: opts.config.supportedApiVersions,
  });
  const { config, store, subs } = opts;
  const logger = opts.logger ?? true;
  const app = Fastify({
    logger,
    routerOptions: { ignoreTrailingSlash: true },
    // Only believe X-Forwarded-* from proxies the operator has said to trust (default: none).
    trustProxy: config.trustProxy ?? false,
  });
  await app.register(cors, {
    origin: true,
    methods: ["GET", "POST", "DELETE", "OPTIONS"],
    optionsSuccessStatus: 200,
  });
  await app.register(websocket);
  winstonLogger.info("Registered CORS and WebSocket plugins");

  // Optional CSRF defence for the Registration API (off by default, since the AMWA conformance
  // suite sends `Origin: null` on its writes). CORS headers, including the advertised POST/DELETE
  // methods, are required by IS-04 and are left untouched; when enabled, a browser performing a
  // cross-origin write on behalf of a web page must come from an explicitly allowed origin.
  // Nodes are not browsers and send no Origin header.
  const allowedWriteOrigins = new Set(config.registrationAllowedOrigins ?? []);
  app.addHook("onRequest", async (req, reply) => {
    if (!config.registrationBlockCrossOriginWrites) return;
    if (
      req.method === "GET" ||
      req.method === "HEAD" ||
      req.method === "OPTIONS"
    )
      return;
    if (!req.url.startsWith("/x-nmos/registration/")) return;
    const origin = req.headers.origin;
    if (origin === undefined) return;
    if (allowedWriteOrigins.has("*") || allowedWriteOrigins.has(origin)) return;
    try {
      if (new URL(origin).host === req.headers.host) return;
    } catch {
      /* malformed Origin: refuse below */
    }
    winstonLogger.warn("Refused cross-origin Registration API write", {
      origin,
      method: req.method,
    });
    return sendError(
      reply,
      403,
      "Cross-origin writes to the Registration API are not permitted",
      null,
    );
  });

  app.addHook("onSend", async (_req, reply, payload) => {
    const contentType = reply.getHeader("content-type");
    if (typeof contentType !== "string") return payload;
    const [mediaType] = contentType.split(";", 1);
    const trimmed = mediaType?.trim().toLowerCase();
    const isJsonType =
      trimmed === "application/json" || trimmed?.endsWith("+json") === true;
    if (!isJsonType || !mediaType) return payload;
    reply.header("Content-Type", mediaType.trim());
    return payload;
  });

  registerHtmlViews(app, {
    supportedApiVersions: config.supportedApiVersions,
  });
  await app.register(xNmosBrowseRoutes, { config });
  winstonLogger.info("Registered x-nmos browse routes");

  const validator =
    config.validateRegistrations === false ? null : new ResourceValidator();
  for (const apiPathVersion of config.supportedApiVersions) {
    await app.register(registrationRoutes, {
      store,
      apiPathVersion,
      validator,
      prefix: `/x-nmos/registration/${apiPathVersion}`,
    });
    await app.register(queryRoutes, {
      store,
      subs,
      apiPathVersion,
      config,
      prefix: `/x-nmos/query/${apiPathVersion}`,
    });
    winstonLogger.info("Registered API routes", { apiPathVersion });
  }

  const keepAlive = new WebSocketKeepAlive(
    (config.wsPingIntervalSeconds ?? 30) * 1000,
  );
  keepAlive.start();
  app.addHook("onClose", async () => keepAlive.stop());
  const maxConnections = config.wsMaxConnections ?? 5000;

  app.get("/ws", { websocket: true }, (socket, req) => {
    // Without a handler an `error` event on the socket would be thrown as an uncaught exception.
    socket.on("error", (err: Error) => {
      winstonLogger.warn("WebSocket error", { error: String(err) });
    });
    const url = new URL(req.url, `http://${req.headers.host ?? "localhost"}`);
    const uid = url.searchParams.get("uid");
    if (!uid) {
      winstonLogger.warn("WebSocket connection without uid", { url: req.url });
      socket.close(1008, "unknown subscription");
      return;
    }
    if (
      maxConnections > 0 &&
      app.websocketServer.clients.size > maxConnections
    ) {
      winstonLogger.warn("WebSocket connection limit reached", {
        limit: maxConnections,
      });
      socket.close(1013, "too many connections");
      return;
    }
    winstonLogger.info("WebSocket connection attempt", { uid });
    keepAlive.track(socket);
    subs
      .attachSocket(uid, socket)
      .then((ok) => {
        if (!ok) {
          winstonLogger.warn("WebSocket attach failed", { uid });
          socket.close(1008, "unknown subscription");
        }
      })
      .catch((err: unknown) => {
        winstonLogger.error("WebSocket attach threw", {
          uid,
          error: String(err),
        });
        socket.close(1011, "internal error");
      });
  });

  // Optional per-client request limit (off by default; see RATE_LIMIT_PER_MINUTE). `req.ip` is the
  // socket address unless TRUST_PROXY says X-Forwarded-For can be believed.
  if ((config.rateLimitPerMinute ?? 0) > 0) {
    const limiter = new RateLimiter(config.rateLimitPerMinute!);
    app.addHook("onRequest", async (req, reply) => {
      // health and readiness checks must never be throttled
      if (req.url === "/healthz" || req.url === "/readyz") return;
      const decision = limiter.check(req.ip);
      if (decision.allowed) return;
      void reply.header("Retry-After", String(decision.retryAfterSeconds));
      // Sent directly, not via sendError: a flood of rejected requests must not also flood the log.
      return reply.code(429).send({
        code: 429,
        error: "Too many requests",
        debug: "rate limit exceeded",
      });
    });
  }

  // Liveness for container and load-balancer health checks. Cheap by design: it says the HTTP
  // server is answering, not that ScyllaDB is reachable.
  app.get("/healthz", async (_req, reply) => reply.send({ status: "ok" }));

  // Readiness for orchestrators and load balancers: 200 only while the registry can serve requests.
  // Keep container *restarts* on /healthz: restarting a registry does not bring a database back.
  app.get("/readyz", async (_req, reply) => {
    if (!opts.readiness) return reply.send({ status: "ready" });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        opts.readiness(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error("readiness check timed out")),
            READINESS_TIMEOUT_MS,
          );
        }),
      ]);
      return reply.send({ status: "ready" });
    } catch (err) {
      // Not via sendError: a probe polling a down database must not flood the log.
      return reply.code(503).send({
        code: 503,
        error: "Not ready",
        debug: err instanceof Error ? err.message : "readiness check failed",
      });
    } finally {
      clearTimeout(timer);
    }
  });

  app.setNotFoundHandler(async (_req, reply) => {
    return sendError(reply, 404, "Not found", null);
  });

  app.setErrorHandler(async (error, _req, reply) => {
    const maybeError = error as { statusCode?: unknown; message?: unknown };
    const statusCode =
      typeof maybeError.statusCode === "number" ? maybeError.statusCode : 500;
    const safeCode = statusCode >= 400 && statusCode <= 599 ? statusCode : 500;
    const rawMessage =
      typeof maybeError.message === "string"
        ? maybeError.message
        : "Internal Server Error";
    const message = safeCode >= 500 ? "Internal Server Error" : rawMessage;
    const debug = safeCode >= 500 ? rawMessage : null;
    return sendError(reply, safeCode, message, debug);
  });

  winstonLogger.info("Fastify app created");
  return app;
}

/**
 * Configuration management for the NMOS registry.
 *
 * This module handles loading and validating configuration from environment variables,
 * including API versions, database connection settings, and polling intervals.
 * It provides type-safe configuration access throughout the application.
 */
import { parseIs04Version } from "./query/downgrade.js";
import logger from "./logger.js";

/**
 * Main configuration type for the NMOS registry.
 * Contains all settings needed to run the registry service.
 */
export type RegistryConfig = {
  host: string;
  port: number;
  /**
   * IS-04 API path versions exposed on both Registration and Query APIs
   * (e.g. `v1.2` and `v1.3`), sorted ascending by major/minor.
   */
  supportedApiVersions: string[];
  /** UUID string identifying this Query API instance (grain source_id). */
  queryApiSourceId: string;
  /** Base URL for advertised HTTP resources (e.g. https://registry.example.com). No trailing slash. */
  publicHttpBase: string;
  /** WebSocket base (e.g. wss://registry.example.com or ws://127.0.0.1:8080). No trailing slash. */
  publicWsBase: string;
  scylla: {
    contactPoints: string[];
    localDataCenter: string;
    keyspace: string;
    replicationFactor: number;
    /** CQL native-transport port (default 9042). */
    port?: number;
    /** Plain-text authentication; both or neither of username/password. */
    username?: string;
    password?: string;
    /** Encrypt the connection. `caFile` is a PEM bundle to trust instead of the system store. */
    tls?: { caFile?: string; rejectUnauthorized: boolean };
  };
  changePollMs: number;
  changeLogTtlSeconds: number;
  /** TTL in seconds for persisted_subscriptions rows (orphan cleanup). Default 24h. */
  persistedSubscriptionTtlSeconds: number;
  /** Heartbeat garbage collection interval in seconds (default 12 per IS-04 spec) */
  heartbeatGcIntervalSeconds: number;
  /**
   * Maximum number of Query API subscriptions held by the registry (all instances).
   * Further `POST /subscriptions` requests are refused with 503. Default 1000.
   */
  maxSubscriptions?: number;
  /**
   * How long a non-persistent subscription may exist without any WebSocket client ever
   * connecting before it is discarded cluster-wide. Default 60 seconds.
   */
  subscriptionIdleTtlSeconds?: number;
  /**
   * How often each instance reconciles persisted subscriptions from the database (ms). Default
   * 2000. Subscriptions created on another instance are also fetched on demand, so this only
   * bounds how quickly deletions and listings converge.
   */
  subscriptionSyncMs?: number;
  /**
   * How often the in-memory read model is compared with the database and repaired (seconds).
   * Default 60; 0 disables.
   */
  readModelReconcileSeconds?: number;
  /**
   * Which proxies' `X-Forwarded-*` headers are believed (Fastify `trustProxy`). Default false:
   * the headers are ignored, so a client cannot choose the protocol the registry thinks it was
   * reached with. Set true behind a reverse proxy you control, or give the proxies' addresses/CIDRs.
   */
  trustProxy?: boolean | string[];
  /** Seconds between WebSocket pings; clients that miss one are dropped. 0 disables. Default 30. */
  wsPingIntervalSeconds?: number;
  /** A WebSocket with more than this many unsent bytes queued is dropped as too slow. Default 8 MiB. */
  wsMaxBufferedBytes?: number;
  /**
   * Resources per message in the initial snapshot sent on connect. Larger registries are split
   * into consecutive sync grains. 0 sends everything in one message. Default 2000.
   */
  wsSnapshotChunkSize?: number;
  /** Live events held for a client that is still receiving its snapshot, before it is dropped. Default 10000. */
  wsMaxPendingEvents?: number;
  /** Open WebSocket connections allowed in total. Default 5000. */
  wsMaxConnections?: number;
  /**
   * Requests allowed per client address per minute (fixed window); more get 429. 0 disables, which
   * is the default: behind a proxy without TRUST_PROXY every client shares one address, so a
   * limit chosen blindly could throttle a busy registry.
   */
  rateLimitPerMinute?: number;
  /** Seconds to wait for a graceful shutdown before exiting anyway. Default 10. */
  shutdownTimeoutSeconds?: number;
  /**
   * Seconds between sweeps that delete resources whose parent Node/Device no longer exists
   * (left behind by an interrupted cascade delete). Default 300; 0 turns the sweep off.
   */
  orphanSweepSeconds?: number;
  /**
   * Validate registered resources against the AMWA IS-04 JSON schemas for the API version they are
   * registered under (400 on failure). Default true; set false to accept non-conformant Nodes.
   * API versions without vendored schemas are never validated.
   */
  validateRegistrations?: boolean;
  /**
   * When true, mutating Registration API requests carrying an `Origin` header (i.e. made by a
   * browser on behalf of a web page) are refused with 403 unless the origin is the registry itself
   * or is listed in `registrationAllowedOrigins`. Requests without `Origin` (Nodes) are always
   * allowed. Default false: all origins may write, as the AMWA nmos-testing suite requires
   * (it sends `Origin: null`).
   */
  registrationBlockCrossOriginWrites?: boolean;
  /**
   * Origins (e.g. `https://controller.example.com`, or `*`) still allowed to write when
   * `registrationBlockCrossOriginWrites` is enabled. Default: none.
   */
  registrationAllowedOrigins?: string[];
};

/**
 * Helper function to read an environment variable with a fallback value.
 * Returns the environment variable if set and non-empty, otherwise returns the fallback.
 */
function envOptional(name: string, fallback: string): string {
  const v = process.env[name];
  return v !== undefined && v !== "" ? v : fallback;
}

/**
 * Normalizes API version strings to RAML-style format (e.g., "v1.3").
 * Accepts various formats like "1.3", "v1.3", or "V1.3" and standardizes them.
 */
export function normalizeApiPathVersion(raw: string): string {
  const t = raw.trim();
  const core = t.match(/^v(.+)$/i)?.[1] ?? t;
  return `v${core}`;
}

/**
 * Parses a comma-separated string of API versions into a sorted, deduplicated array.
 * Versions are sorted by semantic versioning (major, then minor).
 */
export function parseSupportedApiVersions(raw: string): string[] {
  const parts = raw
    .split(",")
    .map((s) => normalizeApiPathVersion(s.trim()))
    .filter(Boolean);
  const seen = new Set<string>();
  const uniq: string[] = [];
  for (const p of parts) {
    if (!seen.has(p)) {
      seen.add(p);
      uniq.push(p);
    }
  }
  return uniq.sort((a, b) => {
    const pa = parseIs04Version(a);
    const pb = parseIs04Version(b);
    if (!pa || !pb) return a.localeCompare(b);
    return pa.major - pb.major || pa.minor - pb.minor;
  });
}

/** Reads a non-negative integer setting, failing clearly on anything else. */
function envNonNegInt(name: string, fallback: number): number {
  const raw = envOptional(name, String(fallback)).trim();
  const n = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(n)) {
    throw new Error(`${name} must be a non-negative integer (got "${raw}")`);
  }
  return n;
}

/** Parses TRUST_PROXY: true/false, or a comma-separated list of proxy addresses/CIDRs. */
export function parseTrustProxy(raw: string): boolean | string[] {
  const v = raw.trim();
  if (v === "" || v.toLowerCase() === "false") return false;
  if (v.toLowerCase() === "true") return true;
  if (/^\d+$/.test(v)) {
    throw new Error(
      "TRUST_PROXY hop counts are not supported; use true or a list of proxy addresses",
    );
  }
  return v
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean);
}

/**
 * Rejects Scylla settings that would produce broken or unsafe CQL. The keyspace and datacenter
 * names are interpolated into DDL (CQL cannot bind them), so they are restricted to the characters
 * Cassandra itself allows in unquoted names.
 */
export function validateScyllaSettings(s: {
  keyspace: string;
  localDataCenter: string;
  replicationFactor: number;
  port: number;
  username?: string;
  password?: string;
}): void {
  if (!/^[A-Za-z][A-Za-z0-9_]{0,47}$/.test(s.keyspace)) {
    throw new Error(
      `SCYLLA_KEYSPACE "${s.keyspace}" is invalid: use letters, digits and underscores, starting with a letter (max 48)`,
    );
  }
  if (!/^[A-Za-z0-9_.-]{1,64}$/.test(s.localDataCenter)) {
    throw new Error(
      `SCYLLA_LOCAL_DC "${s.localDataCenter}" is invalid: use letters, digits, '_', '-' and '.'`,
    );
  }
  if (!Number.isInteger(s.replicationFactor) || s.replicationFactor < 1) {
    throw new Error("SCYLLA_REPLICATION_FACTOR must be a positive integer");
  }
  if (!Number.isInteger(s.port) || s.port < 1 || s.port > 65535) {
    throw new Error("SCYLLA_PORT must be an integer between 1 and 65535");
  }
  if (Boolean(s.username) !== Boolean(s.password)) {
    throw new Error("SCYLLA_USERNAME and SCYLLA_PASSWORD must be set together");
  }
}

/**
 * Checks a fully built configuration and throws one error listing *every* problem, so an operator
 * fixes them in one go instead of one restart per mistake.
 */
export function validateConfig(c: RegistryConfig): void {
  const errors: string[] = [];
  const int = (
    name: string,
    v: number,
    min: number,
    max = Number.MAX_SAFE_INTEGER,
  ) => {
    if (!Number.isInteger(v) || v < min || v > max) {
      errors.push(
        `${name} must be an integer between ${min} and ${max} (got ${String(v)})`,
      );
    }
  };
  int("PORT", c.port, 0, 65535);
  int("CHANGE_POLL_MS", c.changePollMs, 10);
  int("CHANGE_LOG_TTL_SECONDS", c.changeLogTtlSeconds, 60);
  int(
    "PERSISTED_SUBSCRIPTION_TTL_SECONDS",
    c.persistedSubscriptionTtlSeconds,
    60,
  );
  // The IS-04 conformance suite expects collection near the 12 s default; below 1 s is meaningless.
  int("HEARTBEAT_GC_INTERVAL_SECONDS", c.heartbeatGcIntervalSeconds, 1);
  int("MAX_SUBSCRIPTIONS", c.maxSubscriptions ?? 0, 0);
  const sweep = c.orphanSweepSeconds ?? 0;
  if (sweep !== 0) int("ORPHAN_SWEEP_SECONDS", sweep, 10);
  int("SUBSCRIPTION_IDLE_TTL_SECONDS", c.subscriptionIdleTtlSeconds ?? 60, 1);

  if (c.supportedApiVersions.length === 0) {
    errors.push("NMOS_API_VERSIONS must name at least one version, e.g. v1.3");
  }
  if (!UUID_RE.test(c.queryApiSourceId)) {
    errors.push(
      `QUERY_API_SOURCE_ID must be a UUID (got "${c.queryApiSourceId}")`,
    );
  }
  if (c.scylla.contactPoints.length === 0) {
    errors.push("SCYLLA_CONTACT_POINTS must name at least one host");
  }
  const url = (name: string, v: string, protocols: string[]) => {
    try {
      const u = new URL(v);
      if (!protocols.includes(u.protocol)) throw new Error("protocol");
    } catch {
      errors.push(
        `${name} must be a ${protocols.join(" or ")} URL (got "${v}")`,
      );
    }
  };
  url("PUBLIC_HTTP_BASE", c.publicHttpBase, ["http:", "https:"]);
  url("PUBLIC_WS_BASE", c.publicWsBase, ["ws:", "wss:"]);

  if (errors.length > 0) {
    throw new Error(`Invalid configuration:\n  - ${errors.join("\n  - ")}`);
  }
}

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * Loads the application configuration from environment variables.
 * Reads all required and optional settings, applies defaults, and validates the configuration.
 * Returns a fully populated RegistryConfig object.
 */
export function loadConfig(): RegistryConfig {
  logger.info("Loading configuration");
  const port = Number(envOptional("PORT", "8080"));
  const host = envOptional("HOST", "0.0.0.0");
  const supportedApiVersions = parseSupportedApiVersions(
    envOptional("NMOS_API_VERSIONS", "v1.2,v1.3"),
  );
  const queryApiSourceId = envOptional(
    "QUERY_API_SOURCE_ID",
    "00000000-0000-4000-8000-000000000001",
  );
  const publicHttpBase = envOptional(
    "PUBLIC_HTTP_BASE",
    `http://127.0.0.1:${port}`,
  );
  const publicWsBase = envOptional("PUBLIC_WS_BASE", `ws://127.0.0.1:${port}`);
  const contactPoints = envOptional("SCYLLA_CONTACT_POINTS", "127.0.0.1")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const localDataCenter = envOptional("SCYLLA_LOCAL_DC", "datacenter1");
  const keyspace = envOptional("SCYLLA_KEYSPACE", "nmos_registry");
  const replicationFactor = Number(
    envOptional("SCYLLA_REPLICATION_FACTOR", "1"),
  );
  const scyllaPort = Number(envOptional("SCYLLA_PORT", "9042"));
  const username = envOptional("SCYLLA_USERNAME", "") || undefined;
  const password = envOptional("SCYLLA_PASSWORD", "") || undefined;
  const tlsOn =
    envOptional("SCYLLA_TLS", "false").trim().toLowerCase() === "true";
  const tls = tlsOn
    ? {
        caFile: envOptional("SCYLLA_TLS_CA_FILE", "") || undefined,
        rejectUnauthorized:
          envOptional("SCYLLA_TLS_REJECT_UNAUTHORIZED", "true")
            .trim()
            .toLowerCase() !== "false",
      }
    : undefined;
  validateScyllaSettings({
    keyspace,
    localDataCenter,
    replicationFactor,
    port: scyllaPort,
    username,
    password,
  });
  const changePollMs = Number(envOptional("CHANGE_POLL_MS", "100"));
  const changeLogTtlSeconds = Number(
    envOptional("CHANGE_LOG_TTL_SECONDS", String(7 * 24 * 3600)),
  );
  const persistedSubscriptionTtlSeconds = Number(
    envOptional("PERSISTED_SUBSCRIPTION_TTL_SECONDS", String(24 * 3600)),
  );
  const heartbeatGcIntervalSeconds = Number(
    envOptional("HEARTBEAT_GC_INTERVAL_SECONDS", "12"),
  );

  const maxSubscriptions = Number(envOptional("MAX_SUBSCRIPTIONS", "1000"));
  const subscriptionSyncMs = Number(
    envOptional("SUBSCRIPTION_SYNC_MS", "2000"),
  );
  if (!Number.isFinite(subscriptionSyncMs) || subscriptionSyncMs < 100) {
    throw new Error("SUBSCRIPTION_SYNC_MS must be a number >= 100");
  }
  const trustProxy = parseTrustProxy(envOptional("TRUST_PROXY", "false"));
  const wsPingIntervalSeconds = envNonNegInt("WS_PING_INTERVAL_SECONDS", 30);
  const wsMaxBufferedBytes = envNonNegInt(
    "WS_MAX_BUFFERED_BYTES",
    8 * 1024 * 1024,
  );
  const wsSnapshotChunkSize = envNonNegInt("WS_SNAPSHOT_CHUNK_SIZE", 2000);
  const wsMaxPendingEvents = envNonNegInt("WS_MAX_PENDING_EVENTS", 10_000);
  const wsMaxConnections = envNonNegInt("WS_MAX_CONNECTIONS", 5000);
  const rateLimitPerMinute = envNonNegInt("RATE_LIMIT_PER_MINUTE", 0);
  const shutdownTimeoutSeconds = envNonNegInt("SHUTDOWN_TIMEOUT_SECONDS", 10);
  const orphanSweepSeconds = envNonNegInt("ORPHAN_SWEEP_SECONDS", 300);
  const readModelReconcileSeconds = Number(
    envOptional("READ_MODEL_RECONCILE_SECONDS", "60"),
  );
  if (
    !Number.isFinite(readModelReconcileSeconds) ||
    (readModelReconcileSeconds !== 0 && readModelReconcileSeconds < 5)
  ) {
    throw new Error("READ_MODEL_RECONCILE_SECONDS must be 0 or >= 5");
  }
  const subscriptionIdleTtlSeconds = Number(
    envOptional("SUBSCRIPTION_IDLE_TTL_SECONDS", "60"),
  );
  const validateRegistrations =
    envOptional("VALIDATE_REGISTRATIONS", "true").trim().toLowerCase() !==
    "false";
  const registrationBlockCrossOriginWrites =
    envOptional("REGISTRATION_BLOCK_CROSS_ORIGIN_WRITES", "false")
      .trim()
      .toLowerCase() === "true";
  const registrationAllowedOrigins = envOptional(
    "REGISTRATION_ALLOWED_ORIGINS",
    "",
  )
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  const config = {
    host,
    port,
    supportedApiVersions,
    queryApiSourceId,
    publicHttpBase: publicHttpBase.replace(/\/$/, ""),
    publicWsBase: publicWsBase.replace(/\/$/, ""),
    scylla: {
      contactPoints,
      localDataCenter,
      keyspace,
      replicationFactor,
      port: scyllaPort,
      username,
      password,
      tls,
    },
    changePollMs,
    changeLogTtlSeconds,
    persistedSubscriptionTtlSeconds,
    heartbeatGcIntervalSeconds,
    maxSubscriptions,
    subscriptionIdleTtlSeconds,
    subscriptionSyncMs,
    readModelReconcileSeconds,
    trustProxy,
    wsPingIntervalSeconds,
    wsMaxBufferedBytes,
    wsSnapshotChunkSize,
    wsMaxPendingEvents,
    wsMaxConnections,
    rateLimitPerMinute,
    shutdownTimeoutSeconds,
    orphanSweepSeconds,
    validateRegistrations,
    registrationBlockCrossOriginWrites,
    registrationAllowedOrigins,
  };
  validateConfig(config);
  logger.info("Configuration loaded", {
    host,
    port,
    supportedApiVersions,
    queryApiSourceId,
    publicHttpBase,
    publicWsBase,
    scylla: {
      contactPoints,
      localDataCenter,
      keyspace,
      replicationFactor,
    },
    changePollMs,
    changeLogTtlSeconds,
    persistedSubscriptionTtlSeconds,
    heartbeatGcIntervalSeconds,
    maxSubscriptions,
    subscriptionIdleTtlSeconds,
    subscriptionSyncMs,
    readModelReconcileSeconds,
    trustProxy,
    wsPingIntervalSeconds,
    wsMaxBufferedBytes,
    wsSnapshotChunkSize,
    wsMaxPendingEvents,
    wsMaxConnections,
    rateLimitPerMinute,
    shutdownTimeoutSeconds,
    orphanSweepSeconds,
    validateRegistrations,
    registrationBlockCrossOriginWrites,
    registrationAllowedOrigins,
  });
  return config;
}

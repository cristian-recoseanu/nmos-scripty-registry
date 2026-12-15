/**
 * ScyllaDB database connection and schema management.
 *
 * This module handles establishing connections to ScyllaDB, creating the keyspace,
 * and defining the database schema for the NMOS registry (resources, change log, health, subscriptions).
 */
import { readFileSync } from "node:fs";
import cassandra from "cassandra-driver";
import type { RegistryConfig } from "../config.js";
import logger from "../logger.js";

/**
 * ScyllaDB connection wrapper.
 * Provides the Cassandra client and a shutdown method for graceful cleanup.
 */
export type Scylla = {
  client: cassandra.Client;
  shutdown(): Promise<void>;
};

/** Builds the driver options from the registry configuration (port, credentials, TLS). */
export function buildClientOptions(
  config: RegistryConfig,
): cassandra.ClientOptions {
  const sc = config.scylla;
  return {
    contactPoints: sc.contactPoints,
    localDataCenter: sc.localDataCenter,
    protocolOptions: { port: sc.port ?? 9042 },
    ...(sc.username && sc.password
      ? {
          authProvider: new cassandra.auth.PlainTextAuthProvider(
            sc.username,
            sc.password,
          ),
        }
      : {}),
    ...(sc.tls
      ? {
          sslOptions: {
            rejectUnauthorized: sc.tls.rejectUnauthorized,
            ...(sc.tls.caFile ? { ca: [readFileSync(sc.tls.caFile)] } : {}),
          },
        }
      : {}),
    socketOptions: { connectTimeout: 10_000 },
    pooling: {
      coreConnectionsPerHost: {
        [cassandra.types.distance.local]: 8,
        [cassandra.types.distance.remote]: 2,
      },
      maxRequestsPerConnection: 2048,
    },
    policies: {
      reconnection:
        new cassandra.policies.reconnection.ExponentialReconnectionPolicy(
          1000,
          60_000,
        ),
    },
  };
}

/**
 * Establishes a connection to ScyllaDB and initializes the database schema.
 * Creates the keyspace, tables, and applies any necessary schema migrations.
 * Returns a Scylla wrapper with the client and shutdown handler.
 */
export async function connectScylla(config: RegistryConfig): Promise<Scylla> {
  logger.info("Connecting to ScyllaDB", {
    contactPoints: config.scylla.contactPoints,
    localDataCenter: config.scylla.localDataCenter,
    port: config.scylla.port ?? 9042,
    tls: Boolean(config.scylla.tls),
    authenticated: Boolean(config.scylla.username),
  });
  const client = new cassandra.Client(buildClientOptions(config));

  await client.connect();
  logger.info("Connected to ScyllaDB");

  const ks = config.scylla.keyspace;
  const dc = config.scylla.localDataCenter.replace(/'/g, "");
  const rf = config.scylla.replicationFactor;
  logger.info("Creating keyspace if not exists", {
    keyspace: ks,
    dataCenter: dc,
    replicationFactor: rf,
  });
  await client.execute(
    `CREATE KEYSPACE IF NOT EXISTS ${ks} WITH replication = ` +
      `{'class': 'NetworkTopologyStrategy', '${dc}': ${rf}} AND durable_writes = true`,
  );

  await client.execute(`USE ${ks}`);
  logger.info("Using keyspace", { keyspace: ks });

  logger.info("Creating resources table");
  await client.execute(`
    CREATE TABLE IF NOT EXISTS resources (
      resource_type text,
      id uuid,
      api_version text,
      json text,
      created_tai text,
      updated_tai text,
      PRIMARY KEY ((resource_type), id)
    )
  `);

  logger.info("Creating node_health table");
  await client.execute(`
    CREATE TABLE IF NOT EXISTS node_health (
      node_id uuid PRIMARY KEY,
      json text,
      updated_tai text
    )
  `);

  logger.info("Creating change_log table");
  await client.execute(`
    CREATE TABLE IF NOT EXISTS change_log (
      hour_bucket text,
      event_id timeuuid,
      resource_type text,
      resource_id uuid,
      action text,
      pre_json text,
      post_json text,
      resource_api_version text,
      PRIMARY KEY ((hour_bucket), event_id)
    ) WITH CLUSTERING ORDER BY (event_id ASC)
  `);

  // Older deployments created change_log without this column. Check the schema rather than
  // swallowing whatever error ALTER raises: a failure for any other reason (permissions, timeout,
  // schema disagreement) must stop start-up instead of leaving a table the code cannot write to.
  const cols = await client.execute(
    "SELECT column_name FROM system_schema.columns WHERE keyspace_name = ? AND table_name = 'change_log'",
    [ks],
    { prepare: true },
  );
  if (!cols.rows.some((r) => r.get("column_name") === "resource_api_version")) {
    await client.execute(
      `ALTER TABLE change_log ADD resource_api_version text`,
    );
    logger.info("Added resource_api_version column to change_log");
  }

  logger.info("Creating persisted_subscriptions table");
  await client.execute(`
    CREATE TABLE IF NOT EXISTS persisted_subscriptions (
      id uuid PRIMARY KEY,
      json text
    )
  `);

  // Idempotent: re-applying the same TTL is a no-op, so any error here is real.
  await client.execute(
    `ALTER TABLE change_log WITH default_time_to_live = ${config.changeLogTtlSeconds}`,
  );
  logger.info("Set change_log TTL", { ttl: config.changeLogTtlSeconds });

  return {
    client,
    async shutdown() {
      logger.info("Shutting down ScyllaDB client");
      await client.shutdown();
      logger.info("ScyllaDB client shut down");
    },
  };
}

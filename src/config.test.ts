/**
 * Tests for configuration module.
 *
 * Tests API version normalization and parsing functions.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  loadConfig,
  normalizeApiPathVersion,
  parseSupportedApiVersions,
  parseTrustProxy,
  validateConfig,
  validateScyllaSettings,
} from "./config.js";

describe("config version helpers", () => {
  /**
   * Tests that API version strings are normalized to RAML-style format.
   */
  it("normalizeApiPathVersion", () => {
    expect(normalizeApiPathVersion("v1.3")).toBe("v1.3");
    expect(normalizeApiPathVersion("1.3")).toBe("v1.3");
    expect(normalizeApiPathVersion("V1.2")).toBe("v1.2");
  });

  /**
   * Tests that API version strings are deduplicated and sorted by semver.
   */
  it("parseSupportedApiVersions dedupes and sorts", () => {
    expect(parseSupportedApiVersions("v1.3,v1.2")).toEqual(["v1.2", "v1.3"]);
    expect(parseSupportedApiVersions("1.3, v1.2, v1.3")).toEqual([
      "v1.2",
      "v1.3",
    ]);
  });
});

describe("validateScyllaSettings", () => {
  const ok = {
    keyspace: "nmos_registry",
    localDataCenter: "datacenter1",
    replicationFactor: 3,
    port: 9042,
  };

  it("accepts sane settings, with or without credentials", () => {
    expect(() => validateScyllaSettings(ok)).not.toThrow();
    expect(() =>
      validateScyllaSettings({ ...ok, username: "u", password: "p" }),
    ).not.toThrow();
  });

  it("rejects keyspace/DC names that could inject CQL", () => {
    expect(() =>
      validateScyllaSettings({ ...ok, keyspace: "x; DROP KEYSPACE y" }),
    ).toThrow(/SCYLLA_KEYSPACE/);
    expect(() => validateScyllaSettings({ ...ok, keyspace: "1abc" })).toThrow(
      /SCYLLA_KEYSPACE/,
    );
    expect(() =>
      validateScyllaSettings({ ...ok, localDataCenter: "dc1', 'x': 1" }),
    ).toThrow(/SCYLLA_LOCAL_DC/);
  });

  it("rejects bad replication factor, port and half-set credentials", () => {
    expect(() =>
      validateScyllaSettings({ ...ok, replicationFactor: Number.NaN }),
    ).toThrow(/REPLICATION_FACTOR/);
    expect(() =>
      validateScyllaSettings({ ...ok, replicationFactor: 0 }),
    ).toThrow();
    expect(() => validateScyllaSettings({ ...ok, port: 0 })).toThrow(
      /SCYLLA_PORT/,
    );
    expect(() => validateScyllaSettings({ ...ok, port: Number.NaN })).toThrow(
      /SCYLLA_PORT/,
    );
    expect(() => validateScyllaSettings({ ...ok, username: "u" })).toThrow(
      /together/,
    );
    expect(() => validateScyllaSettings({ ...ok, password: "p" })).toThrow(
      /together/,
    );
  });
});

describe("parseTrustProxy", () => {
  it("defaults to not trusting anything", () => {
    expect(parseTrustProxy("")).toBe(false);
    expect(parseTrustProxy("false")).toBe(false);
    expect(parseTrustProxy("FALSE")).toBe(false);
  });
  it("accepts true and address lists", () => {
    expect(parseTrustProxy("true")).toBe(true);
    expect(parseTrustProxy("10.0.0.1, 192.168.0.0/16")).toEqual([
      "10.0.0.1",
      "192.168.0.0/16",
    ]);
  });
  it("rejects hop counts rather than silently treating them as an address", () => {
    expect(() => parseTrustProxy("2")).toThrow(/hop counts/);
  });
});

describe("WebSocket settings", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("have safe defaults", () => {
    const c = loadConfig();
    expect(c.trustProxy).toBe(false);
    expect(c.wsPingIntervalSeconds).toBe(30);
    expect(c.wsMaxBufferedBytes).toBe(8 * 1024 * 1024);
    expect(c.wsSnapshotChunkSize).toBe(2000);
    expect(c.wsMaxPendingEvents).toBe(10_000);
    expect(c.wsMaxConnections).toBe(5000);
  });

  it("are read from the environment and validated", () => {
    vi.stubEnv("WS_PING_INTERVAL_SECONDS", "5");
    vi.stubEnv("WS_SNAPSHOT_CHUNK_SIZE", "0");
    vi.stubEnv("TRUST_PROXY", "true");
    const c = loadConfig();
    expect(c.wsPingIntervalSeconds).toBe(5);
    expect(c.wsSnapshotChunkSize).toBe(0);
    expect(c.trustProxy).toBe(true);

    for (const bad of ["abc", "-1", "1.5", ""]) {
      vi.stubEnv("WS_MAX_CONNECTIONS", bad);
      // an empty value falls back to the default; everything else is rejected
      if (bad === "") expect(() => loadConfig()).not.toThrow();
      else expect(() => loadConfig(), bad).toThrow(/WS_MAX_CONNECTIONS/);
    }
  });
});

describe("validateConfig", () => {
  const good = () => {
    vi.stubEnv("PORT", "8080");
    return loadConfig();
  };
  afterEach(() => vi.unstubAllEnvs());

  it("accepts the defaults", () => {
    expect(() => validateConfig(good())).not.toThrow();
  });

  it("defaults the orphan sweep to 5 minutes, allows turning it off, and rejects a tiny interval", () => {
    expect(good().orphanSweepSeconds).toBe(300);
    vi.stubEnv("ORPHAN_SWEEP_SECONDS", "0");
    expect(loadConfig().orphanSweepSeconds).toBe(0);
    vi.stubEnv("ORPHAN_SWEEP_SECONDS", "3");
    expect(() => loadConfig()).toThrow(/ORPHAN_SWEEP_SECONDS/);
  });

  it("reports every problem at once, naming each setting", () => {
    const c = good();
    const bad = {
      ...c,
      port: 70000,
      changePollMs: 1,
      changeLogTtlSeconds: Number.NaN,
      heartbeatGcIntervalSeconds: 0,
      queryApiSourceId: "not-a-uuid",
      publicHttpBase: "ftp://x",
      publicWsBase: "http://x",
      supportedApiVersions: [],
    };
    let message = "";
    try {
      validateConfig(bad);
    } catch (e) {
      message = (e as Error).message;
    }
    for (const name of [
      "PORT",
      "CHANGE_POLL_MS",
      "CHANGE_LOG_TTL_SECONDS",
      "HEARTBEAT_GC_INTERVAL_SECONDS",
      "QUERY_API_SOURCE_ID",
      "PUBLIC_HTTP_BASE",
      "PUBLIC_WS_BASE",
      "NMOS_API_VERSIONS",
    ]) {
      expect(message, name).toContain(name);
    }
  });

  it("is applied when loading from the environment", () => {
    vi.stubEnv("CHANGE_LOG_TTL_SECONDS", "soon");
    expect(() => loadConfig()).toThrow(/CHANGE_LOG_TTL_SECONDS/);
    vi.unstubAllEnvs();
    vi.stubEnv("PUBLIC_HTTP_BASE", "not a url");
    expect(() => loadConfig()).toThrow(/PUBLIC_HTTP_BASE/);
  });

  it("reads the new settings", () => {
    vi.stubEnv("RATE_LIMIT_PER_MINUTE", "600");
    vi.stubEnv("SHUTDOWN_TIMEOUT_SECONDS", "3");
    const c = loadConfig();
    expect(c.rateLimitPerMinute).toBe(600);
    expect(c.shutdownTimeoutSeconds).toBe(3);
    vi.unstubAllEnvs();
    const d = loadConfig();
    expect(d.rateLimitPerMinute).toBe(0);
    expect(d.shutdownTimeoutSeconds).toBe(10);
  });
});

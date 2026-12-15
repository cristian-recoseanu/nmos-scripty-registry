/**
 * Tests for configuration module.
 *
 * Tests API version normalization and parsing functions.
 */
import { describe, expect, it } from "vitest";
import {
  normalizeApiPathVersion,
  parseSupportedApiVersions,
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

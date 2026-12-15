/**
 * Tests for the ScyllaDB client options built from configuration.
 */
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { RegistryConfig } from "../config.js";
import { buildClientOptions } from "./scylla.js";

const cfg = (scylla: Partial<RegistryConfig["scylla"]> = {}) =>
  ({
    scylla: {
      contactPoints: ["db1", "db2"],
      localDataCenter: "dc1",
      keyspace: "ks",
      replicationFactor: 1,
      ...scylla,
    },
  }) as RegistryConfig;

describe("buildClientOptions", () => {
  it("defaults to port 9042, no auth and no TLS", () => {
    const o = buildClientOptions(cfg());
    expect(o.protocolOptions?.port).toBe(9042);
    expect(o.authProvider).toBeUndefined();
    expect(o.sslOptions).toBeUndefined();
  });

  it("honours a custom port", () => {
    expect(buildClientOptions(cfg({ port: 19042 })).protocolOptions?.port).toBe(
      19042,
    );
  });

  it("adds plain-text auth when credentials are configured", () => {
    const o = buildClientOptions(cfg({ username: "u", password: "p" }));
    expect(o.authProvider).toBeDefined();
  });

  it("enables TLS with certificate verification, and an optional CA bundle", () => {
    expect(
      buildClientOptions(cfg({ tls: { rejectUnauthorized: true } })).sslOptions,
    ).toEqual({ rejectUnauthorized: true });

    const dir = mkdtempSync(join(tmpdir(), "ca-"));
    const caFile = join(dir, "ca.pem");
    writeFileSync(caFile, "PEM");
    const o = buildClientOptions(
      cfg({ tls: { rejectUnauthorized: false, caFile } }),
    );
    expect(o.sslOptions?.rejectUnauthorized).toBe(false);
    expect(String(o.sslOptions?.ca?.[0])).toBe("PEM");
  });
});

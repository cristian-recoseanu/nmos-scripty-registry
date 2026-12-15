/**
 * Unit tests for the B6/B7 fixes: per-key write serialisation, TAI uniqueness, and change-log keys
 * whose hour bucket agrees with their timeuuid.
 */
import cassandra from "cassandra-driver";
import { describe, expect, it, vi } from "vitest";
import { KeyedMutex } from "./keyedMutex.js";
import { newChangeKey, utcHourBucket } from "./timeBuckets.js";
import { compareTai, taiNow } from "../tai.js";

describe("KeyedMutex", () => {
  it("runs tasks for one key strictly one at a time, in order", async () => {
    const m = new KeyedMutex();
    const log: string[] = [];
    const task = (name: string, ms: number) => () =>
      (async () => {
        log.push(`start ${name}`);
        await new Promise((r) => setTimeout(r, ms));
        log.push(`end ${name}`);
        return name;
      })();
    const results = await Promise.all([
      m.run("k", task("a", 20)),
      m.run("k", task("b", 1)),
      m.run("k", task("c", 1)),
    ]);
    expect(results).toEqual(["a", "b", "c"]);
    expect(log).toEqual([
      "start a",
      "end a",
      "start b",
      "end b",
      "start c",
      "end c",
    ]);
  });

  it("does not block different keys, survives failures, and cleans up", async () => {
    const m = new KeyedMutex();
    let release!: () => void;
    const slow = m.run("x", () => new Promise<void>((r) => (release = r)));
    await expect(m.run("y", async () => "fast")).resolves.toBe("fast");
    release();
    await slow;
    await expect(
      m.run("z", async () => Promise.reject(new Error("boom"))),
    ).rejects.toThrow("boom");
    await expect(m.run("z", async () => "after")).resolves.toBe("after");
    expect((m as unknown as { tails: Map<string, unknown> }).tails.size).toBe(
      0,
    );
  });
});

describe("newChangeKey", () => {
  it("derives the hour bucket from the uuid's own timestamp", () => {
    for (let i = 0; i < 50; i++) {
      const { hourBucket, eventId } = newChangeKey();
      expect(hourBucket).toBe(utcHourBucket(eventId.getDate()));
    }
  });

  it("stays consistent across an hour boundary (the old two-clock-read bug)", () => {
    vi.useFakeTimers();
    try {
      // 12:59:59.9995 -> the uuid read happens just before 13:00:00.000
      vi.setSystemTime(new Date(Date.UTC(2026, 0, 1, 12, 59, 59, 999)));
      const before = newChangeKey();
      vi.setSystemTime(new Date(Date.UTC(2026, 0, 1, 13, 0, 0, 1)));
      const after = newChangeKey();
      expect(before.hourBucket).toBe("2026010112");
      expect(after.hourBucket).toBe("2026010113");
      expect(
        cassandra.types.TimeUuid.fromDate(new Date(Date.UTC(2026, 0, 1, 13)))
          .getDate()
          .getTime(),
      ).toBeGreaterThan(before.eventId.getDate().getTime());
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("taiNow", () => {
  it("is strictly increasing and well-formed even under heavy same-millisecond use", () => {
    let prev = taiNow();
    for (let i = 0; i < 20000; i++) {
      const next = taiNow();
      expect(compareTai(next, prev)).toBeGreaterThan(0);
      const [, ns] = next.split(":").map(Number);
      expect(ns).toBeGreaterThanOrEqual(0);
      expect(ns).toBeLessThan(1_000_000_000);
      prev = next;
    }
  });

  it("carries into the seconds instead of emitting >= 1e9 nanoseconds", () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date(Date.UTC(2040, 0, 1, 0, 0, 0, 999)));
      let last = taiNow();
      // Hammer one frozen millisecond far past the 1e6 ns it provides plus the offset headroom.
      for (let i = 0; i < 1_100_000; i++) last = taiNow();
      const [, ns] = last.split(":").map(Number);
      expect(ns).toBeLessThan(1_000_000_000);
    } finally {
      vi.useRealTimers();
    }
    // 1.1 million calls take 3-6 s depending on the machine, right at the 5 s default: give it room
    // rather than lower the count, which is what makes the test meaningful.
  }, 60_000);
});

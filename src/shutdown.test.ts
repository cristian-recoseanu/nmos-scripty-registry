/**
 * Tests for the ordered, time-limited shutdown sequence.
 */
import { describe, expect, it } from "vitest";
import { runShutdown } from "./shutdown.js";

describe("runShutdown", () => {
  it("runs the steps in order, waiting for each", async () => {
    const log: string[] = [];
    const step = (name: string, ms: number) => ({
      name,
      run: async () => {
        log.push(`start ${name}`);
        await new Promise((r) => setTimeout(r, ms));
        log.push(`end ${name}`);
      },
    });
    expect(await runShutdown([step("a", 20), step("b", 1)], 1000)).toBe(true);
    expect(log).toEqual(["start a", "end a", "start b", "end b"]);
  });

  it("keeps going after a failing step, but reports the shutdown as unclean", async () => {
    const ran: string[] = [];
    const clean = await runShutdown(
      [
        {
          name: "boom",
          run: () => {
            throw new Error("x");
          },
        },
        {
          name: "async boom",
          run: async () => {
            throw new Error("y");
          },
        },
        { name: "after", run: () => void ran.push("after") },
      ],
      1000,
    );
    expect(clean).toBe(false);
    expect(ran).toEqual(["after"]);
  });

  it("gives up waiting after the timeout", async () => {
    const started = Date.now();
    const clean = await runShutdown(
      [{ name: "stuck", run: () => new Promise<void>(() => {}) }],
      100,
    );
    expect(clean).toBe(false);
    expect(Date.now() - started).toBeLessThan(1000);
  });
});

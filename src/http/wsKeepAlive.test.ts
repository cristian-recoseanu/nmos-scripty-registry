/**
 * Tests for WebSocket liveness checking.
 */
import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import type { WebSocket } from "ws";
import { WebSocketKeepAlive } from "./wsKeepAlive.js";

class FakeSocket extends EventEmitter {
  pings = 0;
  terminated = false;
  pingThrows = false;
  ping() {
    if (this.pingThrows) throw new Error("not open");
    this.pings += 1;
  }
  terminate() {
    this.terminated = true;
    this.emit("close");
  }
}
const sock = () => new FakeSocket();
const asWs = (s: FakeSocket) => s as unknown as WebSocket;

describe("WebSocketKeepAlive", () => {
  it("pings a healthy socket every round and keeps it while it answers", () => {
    const ka = new WebSocketKeepAlive(1000);
    const s = sock();
    ka.track(asWs(s));
    for (let i = 0; i < 5; i++) {
      ka.sweep();
      s.emit("pong");
    }
    expect(s.pings).toBe(5);
    expect(s.terminated).toBe(false);
  });

  it("terminates a socket that did not answer the previous ping", () => {
    const ka = new WebSocketKeepAlive(1000);
    const dead = sock();
    const live = sock();
    ka.track(asWs(dead));
    ka.track(asWs(live));
    ka.sweep(); // both pinged
    live.emit("pong");
    ka.sweep(); // dead missed its pong
    expect(dead.terminated).toBe(true);
    expect(live.terminated).toBe(false);
    expect(ka.size).toBe(1);
  });

  it("stops watching a socket that closes, and terminates one whose ping throws", () => {
    const ka = new WebSocketKeepAlive(1000);
    const closed = sock();
    const broken = sock();
    broken.pingThrows = true;
    ka.track(asWs(closed));
    ka.track(asWs(broken));
    closed.emit("close");
    expect(ka.size).toBe(1);
    ka.sweep();
    expect(broken.terminated).toBe(true);
    expect(ka.size).toBe(0);
  });

  it("sweeps on a timer, and not at all when the interval is 0", () => {
    vi.useFakeTimers();
    try {
      const on = new WebSocketKeepAlive(1000);
      const off = new WebSocketKeepAlive(0);
      const a = sock();
      const b = sock();
      on.track(asWs(a));
      off.track(asWs(b));
      on.start();
      off.start();
      vi.advanceTimersByTime(3500);
      expect(a.pings).toBe(1); // pinged once, never answered, then terminated on the next round
      expect(a.terminated).toBe(true);
      expect(b.pings).toBe(0);
      on.stop();
      off.stop();
    } finally {
      vi.useRealTimers();
    }
  });
});

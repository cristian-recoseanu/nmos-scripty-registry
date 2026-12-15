/**
 * WebSocket liveness checking.
 *
 * A client that vanishes without closing (cable pulled, NAT entry expired, process frozen) leaves a
 * half-open TCP connection: the server sees no `close` event and keeps the socket, and everything
 * queued for it, forever. This pings every tracked socket on a timer and terminates any that did
 * not answer the previous ping with a pong.
 */
import type { WebSocket } from "ws";
import logger from "../logger.js";

export class WebSocketKeepAlive {
  private readonly alive = new Map<WebSocket, boolean>();
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly intervalMs: number) {}

  /** Starts sweeping. A zero interval disables liveness checking. */
  start(): void {
    if (this.timer || this.intervalMs <= 0) return;
    this.timer = setInterval(() => this.sweep(), this.intervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.alive.clear();
  }

  /** Number of sockets being watched. */
  get size(): number {
    return this.alive.size;
  }

  /** Begins watching a socket; it is forgotten when it closes. */
  track(ws: WebSocket): void {
    this.alive.set(ws, true);
    ws.on("pong", () => {
      if (this.alive.has(ws)) this.alive.set(ws, true);
    });
    ws.on("close", () => this.alive.delete(ws));
  }

  /** One liveness round: drop sockets that missed the last ping, ping the rest. */
  sweep(): void {
    for (const [ws, answered] of this.alive) {
      if (!answered) {
        logger.warn("Terminating unresponsive WebSocket (no pong)");
        this.alive.delete(ws);
        ws.terminate();
        continue;
      }
      this.alive.set(ws, false);
      try {
        ws.ping();
      } catch (err) {
        logger.debug("WebSocket ping failed", { error: String(err) });
        this.alive.delete(ws);
        ws.terminate();
      }
    }
  }
}

/**
 * WebSocket subscription manager for NMOS Query API.
 *
 * This module manages WebSocket subscriptions, handles client connections,
 * dispatches change events as grain messages, and persists subscriptions
 * for multi-instance consistency.
 */
import type { WebSocket } from "ws";
import cassandra from "cassandra-driver";
import type { RegistryConfig } from "../config.js";
import { buildGrainMessage, type GrainChange } from "../grain.js";
import {
  parseIs04Version,
  parseQueryDowngrade,
  shouldIncludeStoredResource,
} from "../query/downgrade.js";
import { parseResourceObject } from "../query/resourceQuery.js";
import { buildMatcher, type ResourceMatcher } from "../query/matcher.js";
import { projectResourceForQuery } from "../query/versionProjection.js";
import type {
  ChangeEventRow,
  RegistryPort,
  ResourcePlural,
} from "../store/registryPort.js";
import type { SubscriptionEventSink } from "./subscriptionEventSink.js";
import logger from "../logger.js";

/**
 * Definition of a WebSocket subscription.
 * Contains all parameters needed to create and manage a subscription.
 */
export type SubscriptionDef = {
  id: string;
  ws_href: string;
  max_update_rate_ms: number;
  persist: boolean;
  secure: boolean;
  authorization: boolean;
  resource_path: string;
  params: Record<string, unknown>;
  /** Query API URL version used when creating this subscription (e.g. `v1.3`). */
  queryApiPathVersion: string;
};

/**
 * Maps resource paths to their plural resource types.
 */
const PATH_TO_PLURAL: Record<string, ResourcePlural> = {
  "/nodes": "nodes",
  "/devices": "devices",
  "/sources": "sources",
  "/flows": "flows",
  "/senders": "senders",
  "/receivers": "receivers",
};

/**
 * Subscription parameters that should be skipped when matching filters.
 */
const PARAMS_SKIP = new Set(["query.downgrade", "query.rql"]);

const DEFAULT_IDLE_TTL_SECONDS = 60;

/**
 * Internal subscription state with WebSocket connections and buffering.
 */
const DEFAULT_WS_MAX_BUFFERED_BYTES = 8 * 1024 * 1024;
const DEFAULT_WS_SNAPSHOT_CHUNK_SIZE = 2000;
const DEFAULT_WS_MAX_PENDING_EVENTS = 10_000;

type Internal = {
  def: SubscriptionDef;
  /**
   * Whether this in-memory entry is backed by a row in `persisted_subscriptions`.
   * Used to avoid sync/deletion races while a locally-created subscription is still being written.
   */
  syncedFromStore: boolean;
  /**
   * Timestamp (Date.now()) when syncedFromStore was last set to true.
   * Used to skip premature deletion when a DB snapshot predates the subscription write.
   */
  syncedAt: number;
  /** When the persisted row's TTL was last re-written (Date.now()); undefined = never by us. */
  ttlRefreshedAt?: number;
  sockets: Set<WebSocket>;
  socketStates: Map<
    WebSocket,
    {
      syncing: boolean;
      buffered: ChangeEventRow[];
      /**
       * Events this socket gets from `buffered` once its snapshot is done. They are also in the
       * shared batch queue, so the batch must not send them to this socket a second time.
       */
      viaBuffer: Set<ChangeEventRow>;
    }
  >;
  lastSendAt: number;
  queued: ChangeEventRow[];
  flushTimer: ReturnType<typeof setTimeout> | null;
};

/**
 * Manages WebSocket subscriptions for the Query API.
 * Handles subscription lifecycle, WebSocket connections, and change event dispatch.
 */
export class SubscriptionManager implements SubscriptionEventSink {
  private readonly config: RegistryConfig;
  private readonly store: RegistryPort;
  private readonly subs = new Map<string, Internal>();

  /**
   * Creates a new subscription manager.
   */
  constructor(config: RegistryConfig, store: RegistryPort) {
    this.config = config;
    this.store = store;
  }

  private async sleep(ms: number): Promise<void> {
    await new Promise<void>((resolve) => {
      setTimeout(resolve, ms);
    });
  }

  /**
   * Builds the WebSocket href URL for a subscription.
   * Uses the configured public WebSocket base and adjusts protocol based on secure flag.
   */
  private buildWsHref(id: string, secure: boolean): string {
    // `publicWsBase` is expected to be something like `ws://host:port`.
    // We override the protocol to match `secure` so `ws_href` is reachable by clients.
    const base = this.config.publicWsBase.replace(/\/$/, "");
    const u = new URL(base);
    u.protocol = secure ? "wss:" : "ws:";
    return `${u.origin}/ws/?uid=${id}`;
  }

  /**
   * Converts a resource path to its plural resource type.
   */
  pathToPlural(path: string): ResourcePlural | null {
    return PATH_TO_PLURAL[path] ?? null;
  }

  /**
   * Converts subscription parameters to filter-compatible format.
   * Skips special parameters like query.downgrade.
   */
  private subscriptionMatchParams(
    params: Record<string, unknown>,
  ): Record<string, string> {
    const o: Record<string, string> = {};
    for (const [k, v] of Object.entries(params)) {
      if (PARAMS_SKIP.has(k)) continue;
      if (
        typeof v === "string" ||
        typeof v === "number" ||
        typeof v === "boolean"
      ) {
        o[k] = String(v);
      } else {
        o[k] = JSON.stringify(v);
      }
    }
    return o;
  }

  private matcherCache = new WeakMap<
    Record<string, unknown>,
    ResourceMatcher | null
  >();

  /**
   * Returns the (cached) predicate for a subscription's basic filters and RQL query,
   * or null when the subscription does not filter.
   */
  private matcherFor(params: Record<string, unknown>): ResourceMatcher | null {
    if (this.matcherCache.has(params)) return this.matcherCache.get(params)!;
    const rql = params["query.rql"];
    let m: ResourceMatcher | null;
    try {
      m = buildMatcher(
        this.subscriptionMatchParams(params),
        typeof rql === "string" ? rql : undefined,
      );
    } catch (err) {
      // Validated at creation; a stored invalid query matches nothing.
      logger.warn("Invalid stored subscription query", { err: String(err) });
      m = () => false;
    }
    this.matcherCache.set(params, m);
    return m;
  }

  /**
   * Builds grain changes for the initial snapshot sent to new WebSocket clients.
   * Applies version projection and filtering based on subscription parameters.
   */
  private buildSnapshotChanges(
    internal: Internal,
    rows: Awaited<ReturnType<RegistryPort["listResources"]>>,
  ): GrainChange[] {
    const plural = this.pathToPlural(internal.def.resource_path);
    if (!plural) return [];

    const pathVp = parseIs04Version(internal.def.queryApiPathVersion);
    if (!pathVp) return [];

    const downRaw =
      typeof internal.def.params["query.downgrade"] === "string"
        ? internal.def.params["query.downgrade"]
        : undefined;
    const dg = parseQueryDowngrade(internal.def.queryApiPathVersion, downRaw);
    const downgrade = dg.ok ? dg.downgrade : null;
    const matcher = this.matcherFor(internal.def.params);

    const changes: GrainChange[] = [];
    for (const row of rows) {
      if (!shouldIncludeStoredResource(pathVp, row.api_version, downgrade))
        continue;
      const obj = parseResourceObject(row.json);
      if (matcher && !matcher(obj)) continue;
      const projected = projectResourceForQuery(
        plural,
        obj,
        pathVp,
        row.api_version,
      );
      changes.push({
        path: row.id.toString(),
        pre: projected,
        post: projected,
      });
    }
    return changes;
  }

  /**
   * Sends `msg` unless the socket is closed or too far behind.
   *
   * `ws.send()` never blocks: bytes the client has not read pile up in this process's memory. A
   * client that stops reading would therefore grow the heap without limit, so a socket holding
   * more than `wsMaxBufferedBytes` unsent is dropped instead. (A close frame would queue behind the
   * backlog and never arrive, so the connection is terminated outright.)
   * Returns true if the message was handed to the socket.
   */
  private safeSend(ws: WebSocket, msg: string): boolean {
    if (ws.readyState !== ws.OPEN) return false;
    const max = this.config.wsMaxBufferedBytes ?? DEFAULT_WS_MAX_BUFFERED_BYTES;
    const buffered = ws.bufferedAmount ?? 0;
    if (max > 0 && buffered > max) {
      logger.warn("Dropping WebSocket: client is not keeping up", {
        bufferedBytes: buffered,
        limit: max,
      });
      ws.terminate();
      return false;
    }
    ws.send(msg);
    return true;
  }

  /**
   * Sends the initial resource snapshot to a newly connected WebSocket client.
   *
   * The snapshot is built and sent in slices of `wsSnapshotChunkSize` resources (default 2000),
   * yielding to the event loop between slices, so a large registry neither blocks other requests
   * nor produces one enormous message. A registry smaller than one slice is sent as a single grain,
   * exactly as before; larger ones arrive as consecutive sync grains. Size 0 disables splitting.
   */
  private async sendInitialState(
    internal: Internal,
    ws: WebSocket,
  ): Promise<void> {
    const plural = this.pathToPlural(internal.def.resource_path);
    if (!plural || ws.readyState !== ws.OPEN) return;

    const rows = await this.store.listResources(plural);
    const configured =
      this.config.wsSnapshotChunkSize ?? DEFAULT_WS_SNAPSHOT_CHUNK_SIZE;
    const size = configured > 0 ? configured : Math.max(rows.length, 1);
    let sent = 0;
    for (let start = 0; ; start += size) {
      const last = start + size >= rows.length;
      const changes = this.buildSnapshotChanges(
        internal,
        rows.slice(start, start + size),
      );
      if (ws.readyState !== ws.OPEN) return;
      // Always send at least one grain, even when nothing matches: clients expect the sync message.
      if (changes.length > 0 || (last && sent === 0)) {
        const msg = buildGrainMessage({
          config: this.config,
          subscriptionId: internal.def.id,
          topicPlural: plural,
          changes,
        });
        if (!this.safeSend(ws, msg)) return;
        sent += 1;
      }
      if (last) break;
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    internal.lastSendAt = Date.now();
  }

  /**
   * Restores persisted subscriptions from the store on startup.
   * Removes non-persisted subscriptions and rebuilds WebSocket hrefs.
   */
  async restorePersisted() {
    const rows = await this.store.listPersistedSubscriptions();
    const fallbackVersion =
      this.config.supportedApiVersions[
        this.config.supportedApiVersions.length - 1
      ] ?? "v1.3";
    logger.info("Restoring persisted subscriptions", { count: rows.length });
    for (const row of rows) {
      const def = JSON.parse(row.json) as SubscriptionDef;
      if (!def.queryApiPathVersion) {
        def.queryApiPathVersion = fallbackVersion;
      }
      def.ws_href = this.buildWsHref(def.id, def.secure);
      // Persist=false subscriptions should not survive a process restart on this instance:
      // there are no connected WebSocket clients after restart. Skip restoring them into
      // memory, but do NOT delete the DB row — other instances in the cluster may still
      // be serving live WebSocket clients for these subscriptions. The DB TTL handles
      // orphan cleanup once no instance writes a refresh.
      if (!def.persist) {
        continue;
      }
      this.subs.set(def.id, {
        def,
        syncedFromStore: true,
        syncedAt: Date.now(),
        sockets: new Set(),
        socketStates: new Map(),
        lastSendAt: 0,
        queued: [],
        flushTimer: null,
      });
    }
    logger.info("Persisted subscriptions restored", { count: this.subs.size });
  }

  /**
   * Creates a new subscription and persists it to the store.
   */
  async createSubscription(
    partial: Omit<SubscriptionDef, "id" | "ws_href">,
  ): Promise<SubscriptionDef> {
    const id = cassandra.types.Uuid.random().toString();
    const def: SubscriptionDef = {
      id,
      max_update_rate_ms: partial.max_update_rate_ms,
      persist: partial.persist,
      secure: partial.secure,
      authorization: partial.authorization,
      resource_path: partial.resource_path,
      params: partial.params,
      queryApiPathVersion: partial.queryApiPathVersion,
      ws_href: this.buildWsHref(id, partial.secure),
    };
    this.subs.set(id, {
      def,
      syncedFromStore: false,
      syncedAt: 0,
      sockets: new Set(),
      socketStates: new Map(),
      lastSendAt: 0,
      queued: [],
      flushTimer: null,
    });
    // Persisted storage is required for multi-instance Query API consistency (`GET /subscriptions`).
    // The `persist` flag only controls deletion after the last WS client disconnects.
    // A non-persistent subscription is first stored with a short TTL: if no client ever attaches
    // a WebSocket (on any instance) the row expires and every instance discards it. Attaching a
    // socket re-saves the row with the full TTL (see attachSocket / refreshPersistedTtls).
    const ttl = def.persist
      ? this.config.persistedSubscriptionTtlSeconds
      : Math.min(
          this.config.subscriptionIdleTtlSeconds ?? DEFAULT_IDLE_TTL_SECONDS,
          this.config.persistedSubscriptionTtlSeconds,
        );
    try {
      await this.store.savePersistedSubscription(
        cassandra.types.Uuid.fromString(def.id),
        JSON.stringify(def),
        ttl,
      );
    } catch (err) {
      // Do not leave a subscription that was never stored (and so is not visible cluster-wide).
      this.subs.delete(id);
      throw err;
    }
    const entry = this.subs.get(id)!;
    entry.syncedFromStore = true;
    entry.syncedAt = Date.now();
    logger.info("Subscription created in manager", {
      id,
      resource_path: def.resource_path,
      persist: def.persist,
    });
    return def;
  }

  /**
   * Retrieves a subscription definition by ID.
   * Falls back to the store on a cache miss so that GET /subscriptions/:id
   * succeeds even when the POST landed on a different instance and the sync
   * poller has not yet run on this one.
   */
  async get(defId: string): Promise<SubscriptionDef | null> {
    const cached = this.subs.get(defId);
    if (cached) return cached.def;

    const fallbackVersion =
      this.config.supportedApiVersions[
        this.config.supportedApiVersions.length - 1
      ] ?? "v1.3";

    let row: { id: cassandra.types.Uuid; json: string } | null;
    try {
      row = await this.store.getPersistedSubscription(
        cassandra.types.Uuid.fromString(defId),
      );
    } catch {
      return null;
    }
    if (!row) return null;

    const def = JSON.parse(row.json) as SubscriptionDef;
    if (!def.queryApiPathVersion) def.queryApiPathVersion = fallbackVersion;
    def.ws_href = this.buildWsHref(def.id, def.secure);

    this.subs.set(defId, {
      def,
      syncedFromStore: true,
      syncedAt: Date.now(),
      sockets: new Set(),
      socketStates: new Map(),
      lastSendAt: 0,
      queued: [],
      flushTimer: null,
    });
    return def;
  }

  /**
   * Lists all subscription definitions.
   */
  list(): SubscriptionDef[] {
    return [...this.subs.values()].map((s) => s.def);
  }

  /**
   * Deletes a subscription and closes all connected WebSockets.
   */
  async delete(defId: string): Promise<boolean> {
    const s = this.subs.get(defId);
    if (!s) {
      // The subscription may have been created on another instance and not yet synced here.
      let id: cassandra.types.Uuid;
      try {
        id = cassandra.types.Uuid.fromString(defId);
      } catch {
        return false;
      }
      const row = await this.store.getPersistedSubscription(id);
      if (!row) return false;
      await this.store.deletePersistedSubscription(id);
      logger.info("Subscription deleted from store", { defId });
      return true;
    }
    for (const sock of s.sockets) {
      try {
        sock.close();
      } catch {
        /* ignore */
      }
    }
    if (s.flushTimer) clearTimeout(s.flushTimer);
    this.subs.delete(defId);
    await this.store.deletePersistedSubscription(
      cassandra.types.Uuid.fromString(defId),
    );
    logger.info("Subscription deleted from manager", { defId });
    return true;
  }

  /** Number of subscriptions currently known to this instance. */
  count(): number {
    return this.subs.size;
  }

  /**
   * Re-writes persisted_subscriptions rows for any subscription that currently has
   * active WebSocket sockets, resetting the per-row TTL clock. Call this on the
   * same cadence as syncPersistedFromStore() so rows never expire while a client
   * is still connected.
   */
  async refreshPersistedTtls(): Promise<void> {
    // Re-writing every connected subscription's row on every sync tick would be a write storm.
    // Refreshing at a quarter of the TTL keeps rows alive with a wide safety margin.
    const refreshAfterMs =
      (this.config.persistedSubscriptionTtlSeconds * 1000) / 4;
    const now = Date.now();
    for (const [id, internal] of this.subs.entries()) {
      if (internal.sockets.size === 0) continue;
      if (
        internal.ttlRefreshedAt !== undefined &&
        now - internal.ttlRefreshedAt < refreshAfterMs
      ) {
        continue;
      }
      await this.store.savePersistedSubscription(
        cassandra.types.Uuid.fromString(id),
        JSON.stringify(internal.def),
        this.config.persistedSubscriptionTtlSeconds,
      );
      internal.ttlRefreshedAt = now;
    }
  }

  /**
   * Reconciles persisted subscriptions from the store with local in-memory state.
   * Adds new subscriptions, updates existing ones, and removes deleted ones.
   */
  async syncPersistedFromStore(): Promise<void> {
    // Taken before the read: a subscription whose write completed after this instant may be
    // missing from the rows below purely because the read started earlier.
    const snapshotAt = Date.now();
    const rows = await this.store.listPersistedSubscriptions();
    const fallbackVersion =
      this.config.supportedApiVersions[
        this.config.supportedApiVersions.length - 1
      ] ?? "v1.3";

    const remoteById = new Map<string, SubscriptionDef>();
    for (const row of rows) {
      const def = JSON.parse(row.json) as SubscriptionDef;
      if (!def.queryApiPathVersion) def.queryApiPathVersion = fallbackVersion;
      // Recompute href for *this instance* so it's reachable from where clients are connecting.
      def.ws_href = this.buildWsHref(def.id, def.secure);
      remoteById.set(def.id, def);
    }

    // Remove any locally-known persisted subscriptions that disappeared from the DB.
    // Skip entries whose syncedAt is newer than the snapshot time: the DB query was
    // issued before savePersistedSubscription completed, so the absence is a stale read.
    const toDelete: string[] = [];
    for (const [id, internal] of this.subs.entries()) {
      if (!internal.syncedFromStore) continue;
      if (internal.syncedAt > snapshotAt) continue;
      if (!remoteById.has(id)) toDelete.push(id);
    }
    for (const id of toDelete) {
      await this.delete(id);
    }

    // Add missing persisted subscriptions and refresh definitions for existing ones.
    for (const [id, remoteDef] of remoteById.entries()) {
      const internal = this.subs.get(id);
      if (internal) {
        internal.def = remoteDef;
        internal.syncedFromStore = true;
        internal.syncedAt = Date.now();
        continue;
      }
      this.subs.set(id, {
        def: remoteDef,
        syncedFromStore: true,
        syncedAt: Date.now(),
        sockets: new Set(),
        socketStates: new Map(),
        lastSendAt: 0,
        queued: [],
        flushTimer: null,
      });
    }
  }

  /**
   * Builds a grain message from a batch of change events.
   * Applies version projection and filtering based on subscription parameters.
   */
  private buildBatchMessage(
    internal: Internal,
    batch: ChangeEventRow[],
  ): string | null {
    if (batch.length === 0) return null;
    const topicPlural = this.pathToPlural(internal.def.resource_path);
    if (!topicPlural) return null;
    const pathVp = parseIs04Version(internal.def.queryApiPathVersion);
    if (!pathVp) return null;

    const changes: GrainChange[] = [];
    for (const ev of batch) {
      const idStr = ev.resource_id.toString();
      const ch: GrainChange = { path: idStr };
      const storedVer = ev.resource_api_version ?? "";
      if (ev.pre_json) {
        ch.pre = storedVer
          ? projectResourceForQuery(
              topicPlural,
              parseResourceObject(ev.pre_json),
              pathVp,
              storedVer,
            )
          : parseResourceObject(ev.pre_json);
      }
      if (ev.post_json) {
        ch.post = storedVer
          ? projectResourceForQuery(
              topicPlural,
              parseResourceObject(ev.post_json),
              pathVp,
              storedVer,
            )
          : parseResourceObject(ev.post_json);
      }
      changes.push(ch);
    }

    return buildGrainMessage({
      config: this.config,
      subscriptionId: internal.def.id,
      topicPlural,
      changes,
    });
  }

  /**
   * Attaches a WebSocket connection to a subscription.
   * Sends initial state and handles connection lifecycle.
   */
  async attachSocket(defId: string, ws: WebSocket): Promise<boolean> {
    let s = this.subs.get(defId);
    if (!s) {
      // In multi-instance deployments, POST /subscriptions and GET /ws may hit
      // different instances. Try a short sync window before failing attach.
      const attempts = 3;
      for (let i = 0; i < attempts && !s; i += 1) {
        await this.syncPersistedFromStore();
        s = this.subs.get(defId);
        if (!s && i < attempts - 1) {
          await this.sleep(20);
        }
      }
    }
    if (!s) return false;
    logger.info("Attaching WebSocket to subscription", { defId });
    s.sockets.add(ws);
    s.socketStates.set(ws, {
      syncing: true,
      buffered: [],
      viaBuffer: new Set(),
    });
    // A client has connected: extend the (possibly short, idle) row TTL straight away rather
    // than waiting for the next refresh tick.
    void this.store
      .savePersistedSubscription(
        cassandra.types.Uuid.fromString(defId),
        JSON.stringify(s.def),
        this.config.persistedSubscriptionTtlSeconds,
      )
      .then(() => {
        s.ttlRefreshedAt = Date.now();
      })
      .catch((err: unknown) => {
        logger.warn("Failed to refresh subscription TTL on attach", {
          defId,
          error: String(err),
        });
      });
    ws.on("close", () => {
      const cur = this.subs.get(defId);
      if (!cur) return;
      cur.sockets.delete(ws);
      cur.socketStates.delete(ws);
      logger.debug("WebSocket closed", {
        defId,
        remainingSockets: cur.sockets.size,
      });
      if (!cur.def.persist && cur.sockets.size === 0) {
        this.delete(defId).catch((err: unknown) => {
          logger.warn("Failed to delete subscription after last disconnect", {
            defId,
            error: String(err),
          });
        });
      }
    });
    await this.sendInitialState(s, ws);
    const state = s.socketStates.get(ws);
    if (!state || ws.readyState !== ws.OPEN) return true;
    state.syncing = false;
    if (state.buffered.length > 0) {
      const msg = this.buildBatchMessage(
        s,
        state.buffered.splice(0, state.buffered.length),
      );
      if (msg && this.safeSend(ws, msg)) {
        s.lastSendAt = Date.now();
      }
    }
    logger.info("WebSocket attached successfully", { defId });
    return true;
  }

  /**
   * Cancels pending flush timers so the process can exit. Sockets are closed by the server.
   */
  shutdown(): void {
    for (const internal of this.subs.values()) {
      if (internal.flushTimer) clearTimeout(internal.flushTimer);
      internal.flushTimer = null;
      internal.queued.length = 0;
    }
  }

  /**
   * Dispatches a change event to all matching subscriptions.
   * Filters by resource type, version, and subscription parameters.
   */
  dispatchEvent(ev: ChangeEventRow) {
    for (const internal of this.subs.values()) {
      const plural = this.pathToPlural(internal.def.resource_path);
      if (!plural || plural !== ev.resource_type) continue;

      const pathVp = parseIs04Version(internal.def.queryApiPathVersion);
      if (!pathVp || !ev.resource_api_version) continue;

      const downRaw =
        typeof internal.def.params["query.downgrade"] === "string"
          ? internal.def.params["query.downgrade"]
          : undefined;
      const dg = parseQueryDowngrade(internal.def.queryApiPathVersion, downRaw);
      const downgrade = dg.ok ? dg.downgrade : null;
      if (
        !shouldIncludeStoredResource(pathVp, ev.resource_api_version, downgrade)
      )
        continue;

      const preObj = ev.pre_json ? parseResourceObject(ev.pre_json) : null;
      const postObj = ev.post_json ? parseResourceObject(ev.post_json) : null;
      const matcher = this.matcherFor(internal.def.params);
      const preMatches = preObj !== null && (!matcher || matcher(preObj));
      const postMatches = postObj !== null && (!matcher || matcher(postObj));
      if (!preMatches && !postMatches) continue;
      const evToDispatch: ChangeEventRow =
        preMatches && !postMatches
          ? { ...ev, post_json: null }
          : !preMatches && postMatches
            ? { ...ev, pre_json: null }
            : ev;
      const maxPending =
        this.config.wsMaxPendingEvents ?? DEFAULT_WS_MAX_PENDING_EVENTS;
      for (const [sock, state] of internal.socketStates) {
        if (!state.syncing) continue;
        if (maxPending > 0 && state.buffered.length >= maxPending) {
          // Still receiving its snapshot and already this far behind: it will not catch up.
          logger.warn(
            "Dropping WebSocket: too many events queued during snapshot",
            {
              limit: maxPending,
            },
          );
          sock.terminate();
          continue;
        }
        state.buffered.push(evToDispatch);
        state.viaBuffer.add(evToDispatch);
      }
      this.enqueue(internal, evToDispatch);
    }
  }

  /**
   * Enqueues a change event for rate-limited batched sending.
   */
  private enqueue(internal: Internal, ev: ChangeEventRow) {
    internal.queued.push(ev);
    if (internal.flushTimer) return;
    const schedule = () => {
      internal.flushTimer = null;
      if (internal.queued.length === 0) return;
      const batch = internal.queued.splice(0, internal.queued.length);
      this.flushBatch(internal, batch);
      if (internal.queued.length > 0) {
        const waitNext = Math.max(
          0,
          internal.def.max_update_rate_ms - (Date.now() - internal.lastSendAt),
        );
        internal.flushTimer = setTimeout(schedule, waitNext);
      }
    };
    const wait = Math.max(
      0,
      internal.def.max_update_rate_ms - (Date.now() - internal.lastSendAt),
    );
    internal.flushTimer = setTimeout(schedule, wait);
  }

  /**
   * Flushes a batch of change events to all connected WebSocket clients.
   */
  private flushBatch(internal: Internal, batch: ChangeEventRow[]) {
    if (batch.length === 0 || internal.sockets.size === 0) return;
    const msg = this.buildBatchMessage(internal, batch);
    if (!msg) return;
    internal.lastSendAt = Date.now();
    for (const sock of internal.sockets) {
      const state = internal.socketStates.get(sock);
      if (state?.syncing) {
        // Its buffer will deliver these after the snapshot; nothing to remember once they have
        // passed through the batch.
        for (const ev of batch) state.viaBuffer.delete(ev);
        continue;
      }
      if (state && state.viaBuffer.size > 0) {
        // The snapshot finished before this batch was flushed: events already sent from the buffer
        // must not go out again.
        const fresh = batch.filter((ev) => !state.viaBuffer.delete(ev));
        if (fresh.length === 0) continue;
        if (fresh.length < batch.length) {
          const own = this.buildBatchMessage(internal, fresh);
          if (own) this.safeSend(sock, own);
          continue;
        }
      }
      this.safeSend(sock, msg);
    }
  }
}

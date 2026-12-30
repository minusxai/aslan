import http from "node:http";
import { WebSocketServer, type WebSocket } from "ws";
import { generateUserCode, randomToken, verifyEd25519Challenge } from "./crypto.js";
import { InMemoryBridgeRouter } from "./router.js";
import { MemoryConsumerStore, type AslanConsumerStore } from "./store.js";
import type {
  AslanConnectionRecord,
  AslanPendingPairing,
  AslanPendingPairingSummary,
  AslanProviderInfo,
  AslanPublicToolSpec,
  AslanThreadRecord,
  AslanToolDefinition,
  AslanTurnEvent,
  AslanWellKnown,
  BridgeRouter,
  IsolationTier,
  RedactedWireFrame,
} from "./types.js";

export interface AslanConsumerOptions {
  appId: string;
  appName: string;
  origin: string;
  maxIsolationTier?: IsolationTier;
  tools?: AslanToolDefinition[];
  store?: AslanConsumerStore;
  router?: BridgeRouter;
  pairingTtlMs?: number;
  connectionTtlMs?: number;
  toolTimeoutMs?: number;
  staleHeartbeatMs?: number;
  onEvent?: (event: ConsumerBroadcastEvent) => void;
}

export type ConsumerBroadcastEvent =
  | { type: "pairing.updated"; pairings: AslanPendingPairingSummary[] }
  | { type: "connections.updated"; connections: AslanConnectionRecord[] }
  | { type: "thread.updated"; thread: AslanThreadRecord }
  | { type: "turn.event"; event: AslanTurnEvent }
  | { type: "wire.frame"; frame: RedactedWireFrame };

interface PendingRpc {
  connectionId: string;
  generation: number | undefined;
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

interface ActiveBridgeSocket {
  ws: WebSocket;
  generation: number;
  lastActivityAt: number;
}

type ToolCallOutcome = { ok: boolean; result?: unknown; error?: string };

const MAX_WIRE_LOG = 150;
const MAX_TOOL_CACHE_ENTRIES = 500;
const MAX_TRACKED_THREADS = 2_000;
const MAX_BUFFERED_GAP_EVENTS_PER_THREAD = 200;
const DEFAULT_STALE_HEARTBEAT_MS = 90_000;

function readJsonBody(req: http.IncomingMessage, maxBytes = 256 * 1024): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error("payload_too_large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        const text = Buffer.concat(chunks).toString("utf8").trim();
        resolve(text ? (JSON.parse(text) as Record<string, unknown>) : {});
      } catch {
        reject(new Error("invalid_json"));
      }
    });
    req.on("error", reject);
  });
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Length": Buffer.byteLength(data),
  });
  res.end(data);
}

/**
 * Returns accepted challenge origins. For non-loopback origins this is strictly `[origin]`.
 * For loopback dev origins (`127.0.0.1` / `localhost` / `[::1]`), also accepts the equivalent
 * loopback host aliases on the exact same scheme and port.
 */
function loopbackOriginAliases(canonicalOrigin: string): string[] {
  try {
    const parsed = new URL(canonicalOrigin);
    const loopbackHosts = ["127.0.0.1", "localhost", "[::1]"];
    if (!loopbackHosts.includes(parsed.hostname)) {
      return [canonicalOrigin];
    }
    const portPart = parsed.port ? `:${parsed.port}` : "";
    const out = new Set<string>([canonicalOrigin]);
    for (const host of loopbackHosts) {
      out.add(`${parsed.protocol}//${host}${portPart}`);
    }
    return Array.from(out);
  } catch {
    return [canonicalOrigin];
  }
}

export class AslanConsumer {
  readonly appId: string;
  readonly appName: string;
  readonly origin: string;
  readonly maxIsolationTier: IsolationTier;
  readonly connectionTtlMs?: number;
  readonly store: AslanConsumerStore;
  readonly router: BridgeRouter;

  private readonly tools = new Map<string, AslanToolDefinition>();
  private readonly pairingsByDevice = new Map<string, AslanPendingPairing>();
  private readonly pairingsByUserCode = new Map<string, AslanPendingPairing>();
  private readonly pendingRpcs = new Map<string, PendingRpc>();
  private readonly activeGenerations = new Map<string, number>();
  private readonly activeSockets = new Map<string, ActiveBridgeSocket>();
  private readonly inFlightToolCalls = new Map<string, Promise<ToolCallOutcome>>();
  private readonly completedToolCalls = new Map<string, ToolCallOutcome>();
  private readonly lastSeqByThread = new Map<string, number>();
  private readonly gapRecoveryInFlight = new Set<string>();
  private readonly bufferedEventsByThread = new Map<string, AslanTurnEvent[]>();
  private readonly wireLog: RedactedWireFrame[] = [];
  private readonly listeners = new Set<(event: ConsumerBroadcastEvent) => void>();
  private readonly pairingTtlMs: number;
  private readonly toolTimeoutMs: number;
  private readonly staleHeartbeatMs: number;
  private expirySweepTimer: NodeJS.Timeout | undefined;
  private nextRpcId = 1;
  private wss: WebSocketServer | undefined;

  constructor(options: AslanConsumerOptions) {
    this.appId = options.appId;
    this.appName = options.appName;
    this.origin = options.origin.replace(/\/+$/u, "");
    this.maxIsolationTier = options.maxIsolationTier ?? "tools_only";
    this.connectionTtlMs =
      typeof options.connectionTtlMs === "number" && Number.isFinite(options.connectionTtlMs) && options.connectionTtlMs > 0
        ? options.connectionTtlMs
        : undefined;
    this.store = options.store ?? new MemoryConsumerStore();
    this.router = options.router ?? new InMemoryBridgeRouter();
    this.pairingTtlMs = options.pairingTtlMs ?? 5 * 60_000;
    this.toolTimeoutMs = options.toolTimeoutMs ?? 30_000;
    this.staleHeartbeatMs =
      typeof options.staleHeartbeatMs === "number" &&
      Number.isFinite(options.staleHeartbeatMs) &&
      options.staleHeartbeatMs > 0
        ? options.staleHeartbeatMs
        : DEFAULT_STALE_HEARTBEAT_MS;
    if (options.onEvent) this.listeners.add(options.onEvent);
    for (const tool of options.tools ?? []) {
      this.tools.set(tool.name, tool);
    }

    // Expire any already-past-TTL connections loaded from a persistent store,
    // and schedule a lightweight unref'd sweep timer for connection TTLs, stale heartbeats & expired pairings.
    this.sweepExpiredConnections();
    const sweepCandidates = [Math.floor(this.pairingTtlMs / 2), Math.floor(this.staleHeartbeatMs / 4)];
    if (this.connectionTtlMs !== undefined) {
      sweepCandidates.push(Math.floor(this.connectionTtlMs / 4));
    }
    const sweepIntervalMs = Math.max(20, Math.min(30_000, Math.min(...sweepCandidates)));
    this.expirySweepTimer = setInterval(() => {
      this.sweepExpiredConnections();
    }, sweepIntervalMs);
    this.expirySweepTimer.unref();
  }

  publicToolSpecs(): AslanPublicToolSpec[] {
    return [...this.tools.values()].map((t) => ({
      name: t.name,
      description: t.description,
      access: t.access,
      inputSchema: t.inputSchema,
    }));
  }

  wellKnown(): AslanWellKnown {
    const doc: AslanWellKnown = {
      protocolVersion: "0.1",
      app: {
        id: this.appId,
        name: this.appName,
        origin: this.origin,
      },
      endpoints: {
        pairStart: "/aslan/pair/start",
        pairPoll: "/aslan/pair/poll",
        verificationUri: "/pair",
        ws: "/aslan/ws",
      },
      requestedCapabilities: {
        maxIsolationTier: this.maxIsolationTier,
        tools: this.publicToolSpecs(),
      },
    };
    if (this.connectionTtlMs !== undefined && this.connectionTtlMs > 0) {
      doc.maxSessionTtlSeconds = Math.floor(this.connectionTtlMs / 1000);
    }
    return doc;
  }

  subscribe(listener: (event: ConsumerBroadcastEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(event: ConsumerBroadcastEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // Ignore subscriber errors.
      }
    }
  }

  private recordWire(
    direction: "bridge->consumer" | "consumer->bridge",
    method: string | undefined,
    summary: Record<string, unknown>,
    connectionId?: string,
  ): void {
    const frame: RedactedWireFrame = {
      id: randomToken(6),
      ts: Date.now(),
      direction,
      connectionId,
      method,
      summary,
    };
    this.wireLog.push(frame);
    if (this.wireLog.length > MAX_WIRE_LOG) {
      this.wireLog.splice(0, this.wireLog.length - MAX_WIRE_LOG);
    }
    this.emit({ type: "wire.frame", frame });
  }

  getWireLog(): RedactedWireFrame[] {
    return [...this.wireLog];
  }

  listPendingPairings(): AslanPendingPairingSummary[] {
    const now = Date.now();
    const out: AslanPendingPairingSummary[] = [];
    for (const p of this.pairingsByDevice.values()) {
      if (p.status === "pending" && p.expiresAt <= now) {
        p.status = "expired";
      }
      if (p.status === "pending") {
        out.push({
          bridgeName: p.bridgeName,
          platform: p.platform,
          proposedProviders: p.proposedProviders,
          createdAt: p.createdAt,
          expiresAt: p.expiresAt,
        });
      }
    }
    return out.sort((a, b) => b.createdAt - a.createdAt);
  }

  approvePairing(userCodeInput: string, accountSubject: string): { ok: true; connection: AslanConnectionRecord } | { ok: false; error: string } {
    const normalized = userCodeInput.trim().toUpperCase();
    const pairing = this.pairingsByUserCode.get(normalized);
    if (!pairing) return { ok: false, error: "Invalid pairing code." };
    if (pairing.expiresAt <= Date.now()) {
      pairing.status = "expired";
      return { ok: false, error: "Pairing code expired. Re-run `aslan add`." };
    }
    if (pairing.status !== "pending") {
      return { ok: false, error: `Pairing code is already ${pairing.status}.` };
    }
    const connectionId = `conn_${randomToken(10)}`;
    const now = Date.now();
    const expiresAt = this.connectionTtlMs !== undefined ? now + this.connectionTtlMs : undefined;
    const connection: AslanConnectionRecord = {
      connectionId,
      bridgeName: pairing.bridgeName,
      platform: pairing.platform,
      accountSubject,
      publicKey: pairing.publicKey,
      status: "active",
      createdAt: now,
      lastSeenAt: now,
      ...(expiresAt !== undefined ? { expiresAt } : {}),
      online: false,
      bridgeState: "offline",
      activeTurns: 0,
      providers: pairing.proposedProviders,
    };
    this.store.saveConnection(connection);
    pairing.status = "approved";
    pairing.connectionId = connectionId;
    pairing.accountSubject = accountSubject;
    this.emit({ type: "pairing.updated", pairings: this.listPendingPairings() });
    this.emit({ type: "connections.updated", connections: this.listConnections() });
    return { ok: true, connection };
  }

  denyPairing(userCodeInput: string): boolean {
    const normalized = userCodeInput.trim().toUpperCase();
    const pairing = this.pairingsByUserCode.get(normalized);
    if (!pairing || pairing.status !== "pending") return false;
    pairing.status = "denied";
    this.emit({ type: "pairing.updated", pairings: this.listPendingPairings() });
    return true;
  }

  listConnections(): AslanConnectionRecord[] {
    return this.store.listConnections().map((c) => ({
      ...c,
      online: c.status === "active" && this.router.isConnected(c.connectionId),
      bridgeState:
        c.status === "active" && this.router.isConnected(c.connectionId) ? c.bridgeState : "offline",
    }));
  }

  revokeConnection(connectionId: string, reason = "connection_revoked"): boolean {
    const conn = this.store.getConnection(connectionId);
    if (!conn) return false;
    const effectiveReason = reason.trim() || "connection_revoked";
    if (typeof this.store.revokeConnection === "function") {
      this.store.revokeConnection(connectionId, effectiveReason);
    } else {
      conn.status = "revoked";
      conn.revokedReason = effectiveReason;
      conn.online = false;
      conn.bridgeState = "offline";
      conn.activeTurns = 0;
      this.store.saveConnection(conn);
    }
    this.rejectPendingRpcsForSocket(connectionId, undefined, effectiveReason);
    this.activeSockets.delete(connectionId);
    this.router.disconnect(connectionId, 4003, effectiveReason.slice(0, 120));
    this.recordWire("consumer->bridge", "connection.revoked", { reason: effectiveReason }, connectionId);
    this.emit({ type: "connections.updated", connections: this.listConnections() });
    return true;
  }

  sweepExpiredConnections(now = Date.now()): string[] {
    const expired: string[] = [];
    for (const conn of this.store.listConnections()) {
      if (conn.status === "active" && typeof conn.expiresAt === "number" && now >= conn.expiresAt) {
        this.revokeConnection(conn.connectionId, "connection_expired");
        expired.push(conn.connectionId);
      }
    }

    for (const [connectionId, entry] of this.activeSockets) {
      if (now - entry.lastActivityAt > this.staleHeartbeatMs) {
        this.activeSockets.delete(connectionId);
        this.rejectPendingRpcsForSocket(connectionId, entry.generation, "heartbeat_timeout");
        this.router.unregister(connectionId, entry.generation);
        if (this.activeGenerations.get(connectionId) === entry.generation) {
          this.activeGenerations.delete(connectionId);
        }
        const conn = this.store.getConnection(connectionId);
        if (conn && !this.router.isConnected(connectionId)) {
          conn.online = false;
          conn.bridgeState = "offline";
          conn.activeTurns = 0;
          this.store.saveConnection(conn);
          this.emit({ type: "connections.updated", connections: this.listConnections() });
        }
        this.recordWire(
          "consumer->bridge",
          "ws.heartbeat_timeout",
          { generation: entry.generation, silentMs: now - entry.lastActivityAt },
          connectionId,
        );
        try {
          entry.ws.close(4008, "heartbeat_timeout");
        } catch {
          // Ignore close error.
        }
      }
    }

    let pairingsPruned = false;
    for (const [deviceCode, pairing] of this.pairingsByDevice) {
      if (pairing.expiresAt <= now || pairing.status === "expired" || pairing.status === "redeemed") {
        this.pairingsByDevice.delete(deviceCode);
        if (this.pairingsByUserCode.get(pairing.userCode) === pairing) {
          this.pairingsByUserCode.delete(pairing.userCode);
        }
        pairingsPruned = true;
      }
    }
    for (const [userCode, pairing] of this.pairingsByUserCode) {
      if (pairing.expiresAt <= now || pairing.status === "expired" || pairing.status === "redeemed") {
        this.pairingsByUserCode.delete(userCode);
        pairingsPruned = true;
      }
    }
    if (pairingsPruned) {
      this.emit({ type: "pairing.updated", pairings: this.listPendingPairings() });
    }

    return expired;
  }

  listThreads(connectionId?: string): AslanThreadRecord[] {
    return this.store.listThreads(connectionId);
  }

  getThread(threadId: string): AslanThreadRecord | undefined {
    return this.store.getThread(threadId);
  }

  /** Handles Aslan protocol HTTP routes; returns true if the request was handled. */
  async handleHttp(req: http.IncomingMessage, res: http.ServerResponse): Promise<boolean> {
    const url = new URL(req.url || "/", this.origin);
    if (url.pathname.includes("%")) {
      sendJson(res, 404, { error: "not_found" });
      return true;
    }

    if (req.method === "GET" && url.pathname === "/.well-known/aslan.json") {
      this.recordWire("bridge->consumer", "well_known.get", { path: url.pathname });
      sendJson(res, 200, this.wellKnown());
      return true;
    }

    if (req.method === "POST" && url.pathname === "/aslan/pair/start") {
      try {
        const body = await readJsonBody(req);
        const bridgeName = typeof body.bridgeName === "string" && body.bridgeName.trim() ? body.bridgeName.trim().slice(0, 64) : "Local Bridge";
        const platform = typeof body.platform === "string" ? body.platform.slice(0, 32) : "unknown";
        const publicKey = typeof body.publicKey === "string" ? body.publicKey.trim() : "";
        if (!publicKey) {
          sendJson(res, 400, { error: "invalid_request", error_description: "publicKey is required" });
          return true;
        }
        const proposedManifest =
          body.proposedManifest && typeof body.proposedManifest === "object"
            ? (body.proposedManifest as Record<string, unknown>)
            : undefined;
        const proposedProviders = Array.isArray(proposedManifest?.providers)
          ? (proposedManifest.providers as AslanProviderInfo[])
          : Array.isArray(body.providers)
            ? (body.providers as AslanProviderInfo[])
            : [];
        const deviceCode = randomToken(20);
        const userCode = generateUserCode();
        const now = Date.now();
        const pairing: AslanPendingPairing = {
          deviceCode,
          userCode,
          bridgeName,
          platform,
          publicKey,
          proposedProviders,
          status: "pending",
          createdAt: now,
          expiresAt: now + this.pairingTtlMs,
        };
        this.pairingsByDevice.set(deviceCode, pairing);
        this.pairingsByUserCode.set(userCode, pairing);
        this.recordWire("bridge->consumer", "pair.start", {
          bridgeName,
          platform,
          userCodeRedacted: true,
          providerCount: proposedProviders.length,
        });
        this.emit({ type: "pairing.updated", pairings: this.listPendingPairings() });
        sendJson(res, 200, {
          deviceCode,
          userCode,
          verificationUri: `${this.origin}/pair`,
          expiresIn: Math.floor(this.pairingTtlMs / 1000),
          interval: 2,
        });
      } catch (err) {
        sendJson(res, 400, { error: "invalid_request", error_description: (err as Error).message });
      }
      return true;
    }

    if (req.method === "POST" && url.pathname === "/aslan/pair/poll") {
      try {
        const body = await readJsonBody(req);
        const deviceCode = typeof body.deviceCode === "string" ? body.deviceCode : "";
        const pairing = this.pairingsByDevice.get(deviceCode);
        if (!pairing) {
          sendJson(res, 400, { error: "invalid_grant", error_description: "Unknown device code" });
          return true;
        }
        if (pairing.expiresAt <= Date.now() && pairing.status === "pending") {
          pairing.status = "expired";
        }
        if (pairing.status === "pending") {
          sendJson(res, 200, { status: "authorization_pending" });
          return true;
        }
        if (pairing.status === "denied") {
          sendJson(res, 200, { status: "access_denied" });
          return true;
        }
        if (pairing.status === "expired") {
          sendJson(res, 200, { status: "expired_token" });
          return true;
        }
        if (pairing.status === "redeemed") {
          sendJson(res, 400, { error: "invalid_grant", error_description: "Device code already redeemed" });
          return true;
        }
        // Atomic single-use redemption.
        pairing.status = "redeemed";
        this.pairingsByDevice.delete(deviceCode);
        this.pairingsByUserCode.delete(pairing.userCode);
        const conn = pairing.connectionId ? this.store.getConnection(pairing.connectionId) : undefined;
        this.recordWire("consumer->bridge", "pair.approved", {
          connectionId: pairing.connectionId,
          accountSubject: pairing.accountSubject,
          ...(conn?.expiresAt !== undefined ? { expiresAt: conn.expiresAt } : {}),
        }, pairing.connectionId);
        sendJson(res, 200, {
          status: "approved",
          connectionId: pairing.connectionId,
          accountSubject: pairing.accountSubject,
          origin: this.origin,
          ...(conn?.expiresAt !== undefined ? { expiresAt: conn.expiresAt } : {}),
        });
      } catch (err) {
        sendJson(res, 400, { error: "invalid_request", error_description: (err as Error).message });
      }
      return true;
    }

    return false;
  }

  attachWebSocketServer(server: http.Server, wsPath = "/aslan/ws"): WebSocketServer {
    const wss = new WebSocketServer({ noServer: true, maxPayload: 4 * 1024 * 1024 });
    this.wss = wss;

    server.on("upgrade", (req, socket, head) => {
      const url = new URL(req.url || "/", this.origin);
      if (url.pathname !== wsPath) return;
      wss.handleUpgrade(req, socket, head, (ws) => {
        this.handleSocket(ws);
      });
    });
    return wss;
  }

  close(): void {
    if (this.expirySweepTimer) {
      clearInterval(this.expirySweepTimer);
      this.expirySweepTimer = undefined;
    }
    this.wss?.close();
    for (const p of this.pendingRpcs.values()) {
      clearTimeout(p.timer);
      p.reject(new Error("consumer_closed"));
    }
    this.pendingRpcs.clear();
    this.activeGenerations.clear();
    this.activeSockets.clear();
    this.inFlightToolCalls.clear();
    this.completedToolCalls.clear();
    this.gapRecoveryInFlight.clear();
    this.bufferedEventsByThread.clear();
    this.store.flush?.();
  }

  private rejectPendingRpcsForSocket(connectionId: string, generation: number | undefined, reason: string): void {
    for (const [id, pending] of this.pendingRpcs) {
      if (
        pending.connectionId === connectionId &&
        (generation === undefined || pending.generation === generation)
      ) {
        clearTimeout(pending.timer);
        this.pendingRpcs.delete(id);
        pending.reject(new Error(reason));
      }
    }
  }

  private rejectSupersededRpcs(connectionId: string, newGeneration: number, reason = "superseded"): void {
    for (const [id, pending] of this.pendingRpcs) {
      if (
        pending.connectionId === connectionId &&
        pending.generation !== undefined &&
        pending.generation < newGeneration
      ) {
        clearTimeout(pending.timer);
        this.pendingRpcs.delete(id);
        pending.reject(new Error(reason));
      }
    }
  }

  private handleSocket(ws: WebSocket): void {
    const nonce = randomToken(24);
    let authedConnectionId: string | undefined;
    let authedGeneration = 0;

    const sendRaw = (msg: unknown) => {
      if (ws.readyState === ws.OPEN) {
        ws.send(JSON.stringify(msg));
      }
    };

    // Step 1: Send Ed25519 challenge immediately on connect.
    sendRaw({
      jsonrpc: "2.0",
      method: "auth.challenge",
      params: { nonce, protocolVersion: "0.1", origin: this.origin },
    });

    const authTimer = setTimeout(() => {
      if (!authedConnectionId) ws.close(4001, "auth_timeout");
    }, 10_000);
    authTimer.unref();

    const touchActivity = () => {
      if (!authedConnectionId) return;
      const active = this.activeSockets.get(authedConnectionId);
      if (active && active.ws === ws) {
        active.lastActivityAt = Date.now();
      }
    };

    ws.on("pong", touchActivity);
    ws.on("ping", touchActivity);

    ws.on("message", async (raw) => {
      touchActivity();
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
      } catch {
        return;
      }

      // Handle JSON-RPC response to a Consumer -> Bridge RPC.
      // Only responses arriving on the SAME authenticated (connectionId, generation) socket may resolve a pending call.
      if (!("method" in msg) && ("id" in msg)) {
        if (!authedConnectionId) {
          return;
        }
        const key = String(msg.id);
        const pending = this.pendingRpcs.get(key);
        if (
          pending &&
          pending.connectionId === authedConnectionId &&
          (pending.generation === undefined || pending.generation === authedGeneration)
        ) {
          clearTimeout(pending.timer);
          this.pendingRpcs.delete(key);
          if (msg.error) {
            const errObj = msg.error as { message?: string };
            pending.reject(new Error(errObj.message || "rpc_error"));
          } else {
            pending.resolve(msg.result);
          }
        }
        return;
      }

      const method = typeof msg.method === "string" ? msg.method : "";
      const params = (msg.params && typeof msg.params === "object" ? msg.params : {}) as Record<string, unknown>;

      if (!authedConnectionId) {
        if (method !== "auth.verify") {
          ws.close(4002, "unauthenticated");
          return;
        }
        clearTimeout(authTimer);
        const connectionId = typeof params.connectionId === "string" ? params.connectionId : "";
        const signature = typeof params.signature === "string" ? params.signature : "";
        const generation = typeof params.generation === "number" ? params.generation : 1;
        const conn = this.store.getConnection(connectionId);
        if (!conn) {
          sendRaw({ jsonrpc: "2.0", id: msg.id, error: { code: -32001, message: "connection_revoked" } });
          ws.close(4003, "connection_revoked");
          return;
        }
        if (conn.status !== "active") {
          const errMessage = conn.revokedReason === "connection_expired" ? "connection_expired" : "connection_revoked";
          sendRaw({ jsonrpc: "2.0", id: msg.id, error: { code: -32001, message: errMessage } });
          ws.close(4003, errMessage);
          return;
        }
        if (typeof conn.expiresAt === "number" && Date.now() >= conn.expiresAt) {
          this.revokeConnection(connectionId, "connection_expired");
          sendRaw({ jsonrpc: "2.0", id: msg.id, error: { code: -32001, message: "connection_expired" } });
          ws.close(4003, "connection_expired");
          return;
        }
        const acceptedOrigins = loopbackOriginAliases(this.origin);
        const ok = acceptedOrigins.some((candidateOrigin) =>
          verifyEd25519Challenge({
            publicKeyBase64: conn.publicKey,
            origin: candidateOrigin,
            connectionId,
            nonce,
            signatureBase64: signature,
          }),
        );
        if (!ok) {
          sendRaw({ jsonrpc: "2.0", id: msg.id, error: { code: -32001, message: "invalid_signature" } });
          ws.close(4003, "invalid_signature");
          return;
        }

        const registered = this.router.register(
          connectionId,
          generation,
          sendRaw,
          (code = 4009, closeReason = "superseded") => {
            this.rejectPendingRpcsForSocket(connectionId, generation, closeReason);
            ws.close(code, closeReason);
          },
        );
        if (!registered) {
          sendRaw({ jsonrpc: "2.0", id: msg.id, error: { code: -32006, message: "stale_generation" } });
          ws.close(4009, "stale_generation");
          return;
        }

        this.rejectSupersededRpcs(connectionId, generation, "superseded");
        this.activeGenerations.set(connectionId, generation);
        authedConnectionId = connectionId;
        authedGeneration = generation;
        this.activeSockets.set(connectionId, { ws, generation, lastActivityAt: Date.now() });
        const hello = (params.hello && typeof params.hello === "object" ? params.hello : {}) as Record<string, unknown>;
        if (typeof hello.bridgeName === "string" && hello.bridgeName.trim()) {
          conn.bridgeName = hello.bridgeName.trim().slice(0, 64);
        }
        if (Array.isArray(hello.providers)) {
          conn.providers = hello.providers as AslanProviderInfo[];
        }
        conn.online = true;
        conn.bridgeState = "online";
        conn.lastSeenAt = Date.now();
        this.store.saveConnection(conn);

        this.recordWire("bridge->consumer", "auth.verify + bridge.hello", {
          bridgeName: conn.bridgeName,
          generation,
          providers: conn.providers.map((p) => ({ id: p.id, models: p.models.map((m) => m.id), tier: p.isolationTier })),
        }, connectionId);

        sendRaw({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            ok: true,
            connectionId,
            tools: this.publicToolSpecs(),
            ...(conn.expiresAt !== undefined ? { expiresAt: conn.expiresAt } : {}),
          },
        });
        this.emit({ type: "connections.updated", connections: this.listConnections() });
        return;
      }

      // Authenticated messages from the bridge:
      if (method === "bridge.status") {
        const conn = this.store.getConnection(authedConnectionId);
        if (conn) {
          conn.lastSeenAt = Date.now();
          conn.bridgeState = params.state === "paused" ? "paused" : "online";
          conn.activeTurns = typeof params.activeTurns === "number" ? params.activeTurns : 0;
          if (Array.isArray(params.providers)) {
            conn.providers = params.providers as AslanProviderInfo[];
          }
          this.store.saveConnection(conn);
          this.emit({ type: "connections.updated", connections: this.listConnections() });
        }
        return;
      }

      if (method === "turn.event") {
        const event: AslanTurnEvent = {
          threadId: String(params.threadId ?? ""),
          turnId: String(params.turnId ?? ""),
          seq: Number(params.seq ?? 0),
          type: String(params.type ?? "text.delta") as AslanTurnEvent["type"],
          ts: typeof params.ts === "number" ? params.ts : Date.now(),
          payload: (params.payload && typeof params.payload === "object" ? params.payload : {}) as Record<string, unknown>,
        };
        this.applyTurnEvent(authedConnectionId, event);
        return;
      }

      if (method === "consumer.tool.call") {
        const callId = String(params.callId ?? randomToken(8));
        const toolName = String(params.tool ?? "");
        const threadId = String(params.threadId ?? "");
        const turnId = String(params.turnId ?? "");
        const args = (params.arguments && typeof params.arguments === "object" ? params.arguments : {}) as Record<string, unknown>;

        this.recordWire("bridge->consumer", "consumer.tool.call", {
          callId,
          tool: toolName,
          threadId,
          argumentKeys: Object.keys(args),
        }, authedConnectionId);

        const dedupKey = `${authedConnectionId}:${callId}`;
        if (this.completedToolCalls.has(dedupKey)) {
          const cached = this.completedToolCalls.get(dedupKey)!;
          this.completedToolCalls.delete(dedupKey);
          this.completedToolCalls.set(dedupKey, cached);
          sendRaw({ jsonrpc: "2.0", id: msg.id, result: cached });
          return;
        }
        const existingInFlight = this.inFlightToolCalls.get(dedupKey);
        if (existingInFlight) {
          const cached = await existingInFlight;
          sendRaw({ jsonrpc: "2.0", id: msg.id, result: cached });
          return;
        }

        const tool = this.tools.get(toolName);
        if (!tool) {
          const out: ToolCallOutcome = { ok: false, error: `Unknown consumer tool: ${toolName}` };
          sendRaw({ jsonrpc: "2.0", id: msg.id, result: out });
          return;
        }

        const connId = authedConnectionId;
        let settled = false;
        const outcomePromise = (async (): Promise<ToolCallOutcome> => {
          let toolTimer: NodeJS.Timeout | undefined;
          let out: ToolCallOutcome = { ok: false, error: "tool_error" };
          try {
            const result = await Promise.race([
              Promise.resolve(tool.handler(args, { connectionId: connId, threadId, turnId, callId })),
              new Promise<never>((_, reject) => {
                toolTimer = setTimeout(() => reject(new Error("tool_timeout")), this.toolTimeoutMs);
                toolTimer.unref();
              }),
            ]);
            out = { ok: true, result };
            this.recordWire("consumer->bridge", "consumer.tool.result", { callId, tool: toolName, ok: true }, connId);
          } catch (err) {
            out = { ok: false, error: (err as Error).message || "tool_error" };
            this.recordWire("consumer->bridge", "consumer.tool.result", { callId, tool: toolName, ok: false, error: out.error }, connId);
          } finally {
            if (toolTimer) clearTimeout(toolTimer);
            settled = true;
            this.completedToolCalls.delete(dedupKey);
            this.completedToolCalls.set(dedupKey, out);
            while (this.completedToolCalls.size > MAX_TOOL_CACHE_ENTRIES) {
              const oldestKey = this.completedToolCalls.keys().next().value;
              if (oldestKey === undefined) break;
              this.completedToolCalls.delete(oldestKey);
            }
            this.inFlightToolCalls.delete(dedupKey);
          }
          return out;
        })();

        if (!settled) {
          this.inFlightToolCalls.set(dedupKey, outcomePromise);
        }

        const out = await outcomePromise;
        sendRaw({ jsonrpc: "2.0", id: msg.id, result: out });
      }
    });

    ws.on("close", () => {
      clearTimeout(authTimer);
      if (authedConnectionId) {
        const active = this.activeSockets.get(authedConnectionId);
        if (active && active.ws === ws) {
          this.activeSockets.delete(authedConnectionId);
        }
        this.rejectPendingRpcsForSocket(authedConnectionId, authedGeneration, "bridge_disconnected");
        this.router.unregister(authedConnectionId, authedGeneration);
        if (this.activeGenerations.get(authedConnectionId) === authedGeneration) {
          this.activeGenerations.delete(authedConnectionId);
        }
        const conn = this.store.getConnection(authedConnectionId);
        if (
          conn &&
          !this.router.isConnected(authedConnectionId) &&
          (conn.online || conn.bridgeState !== "offline" || conn.activeTurns !== 0)
        ) {
          conn.online = false;
          conn.bridgeState = "offline";
          conn.activeTurns = 0;
          this.store.saveConnection(conn);
          this.recordWire("bridge->consumer", "ws.disconnected", { generation: authedGeneration }, authedConnectionId);
          this.emit({ type: "connections.updated", connections: this.listConnections() });
        }
      }
    });
  }

  private setLastSeq(threadId: string, seq: number): void {
    this.lastSeqByThread.delete(threadId);
    this.lastSeqByThread.set(threadId, seq);
    while (this.lastSeqByThread.size > MAX_TRACKED_THREADS) {
      const oldestKey = this.lastSeqByThread.keys().next().value;
      if (oldestKey === undefined) break;
      this.lastSeqByThread.delete(oldestKey);
    }
  }

  private bufferGapEvent(threadId: string, event: AslanTurnEvent): void {
    let buffered = this.bufferedEventsByThread.get(threadId);
    if (buffered) {
      this.bufferedEventsByThread.delete(threadId);
      this.bufferedEventsByThread.set(threadId, buffered);
    } else {
      buffered = [];
      this.bufferedEventsByThread.set(threadId, buffered);
      while (this.bufferedEventsByThread.size > MAX_TRACKED_THREADS) {
        const oldestKey = this.bufferedEventsByThread.keys().next().value;
        if (oldestKey === undefined) break;
        this.bufferedEventsByThread.delete(oldestKey);
      }
    }
    if (buffered.length < MAX_BUFFERED_GAP_EVENTS_PER_THREAD && !buffered.some((e) => e.seq === event.seq)) {
      buffered.push(event);
    }
  }

  private drainContiguousBufferedEvents(connectionId: string, threadId: string): void {
    const buffered = this.bufferedEventsByThread.get(threadId);
    if (!buffered || buffered.length === 0) return;

    buffered.sort((a, b) => a.seq - b.seq);
    const remaining: AslanTurnEvent[] = [];
    for (const ev of buffered) {
      const thread = this.store.getThread(threadId);
      if (!thread || thread.connectionId !== connectionId) {
        this.bufferedEventsByThread.delete(threadId);
        return;
      }
      const currentSeq = this.lastSeqByThread.get(threadId) ?? (thread.lastSeq > 0 ? thread.lastSeq : 0);
      if (ev.seq <= currentSeq) {
        continue;
      }
      if (ev.seq === currentSeq + 1) {
        this.applyTurnEvent(connectionId, ev, { fromReplay: true, skipDrain: true });
      } else {
        remaining.push(ev);
      }
    }
    if (remaining.length > 0) {
      this.bufferedEventsByThread.set(threadId, remaining);
    } else {
      this.bufferedEventsByThread.delete(threadId);
    }
  }

  private recoverThreadGap(connectionId: string, threadId: string, afterSeq: number): void {
    if (this.gapRecoveryInFlight.has(threadId)) return;
    this.gapRecoveryInFlight.add(threadId);
    void this.callBridge<{ events?: AslanTurnEvent[] }>(connectionId, "thread.subscribe", {
      threadId,
      afterSeq,
    })
      .then((res) => {
        const replayed = [...(res.events ?? [])].sort((a, b) => a.seq - b.seq);
        for (const ev of replayed) {
          this.applyTurnEvent(connectionId, ev, { fromReplay: true, skipDrain: true });
        }
        this.drainContiguousBufferedEvents(connectionId, threadId);
      })
      .catch(() => {
        // Replay failed; do NOT advance lastSeqByThread past the missing sequence so a later delivery or replay can recover it.
      })
      .finally(() => {
        this.gapRecoveryInFlight.delete(threadId);
      });
  }

  private applyTurnEvent(
    connectionId: string,
    event: AslanTurnEvent,
    options?: { fromReplay?: boolean; skipDrain?: boolean },
  ): void {
    const thread = this.store.getThread(event.threadId);
    if (!thread || thread.connectionId !== connectionId) return;

    const seq = event.seq;
    if (typeof seq === "number" && Number.isFinite(seq)) {
      const prev = this.lastSeqByThread.get(event.threadId) ?? (thread.lastSeq > 0 ? thread.lastSeq : undefined);
      if (prev !== undefined && seq <= prev) {
        return; // Deduplicate on replay and enforce monotonic cursor.
      }
      const hasGap = (prev === undefined && seq > 1) || (prev !== undefined && seq > prev + 1);
      if (!options?.fromReplay && hasGap) {
        const expectedSeq = (prev ?? 0) + 1;
        const gapMsg = `Detected turn.event sequence gap on thread ${event.threadId}: expected ${expectedSeq}, received ${seq}`;
        console.warn(gapMsg);
        this.recordWire(
          "bridge->consumer",
          "turn.event.gap",
          { threadId: event.threadId, expectedSeq, receivedSeq: seq },
          connectionId,
        );
        this.bufferGapEvent(event.threadId, event);
        this.recoverThreadGap(connectionId, event.threadId, prev ?? 0);
        return;
      }
      this.setLastSeq(event.threadId, seq);
      if (seq > thread.lastSeq) {
        thread.lastSeq = seq;
      }
    } else if (event.seq <= thread.lastSeq) {
      return;
    }

    thread.updatedAt = event.ts;
    thread.events.push(event);

    let assistant = [...thread.messages].reverse().find((m) => m.role === "assistant" && m.turnId === event.turnId);
    if (!assistant) {
      assistant = {
        id: `msg_${event.turnId}`,
        role: "assistant",
        content: "",
        turnId: event.turnId,
        status: "running",
        toolCalls: [],
        createdAt: event.ts,
      };
      thread.messages.push(assistant);
    }

    if (event.type === "text.delta" && typeof event.payload.delta === "string") {
      assistant.content += event.payload.delta;
    } else if (event.type === "tool.start") {
      assistant.toolCalls = assistant.toolCalls ?? [];
      assistant.toolCalls.push({
        callId: String(event.payload.callId ?? randomToken(4)),
        tool: String(event.payload.tool ?? "tool"),
        arguments: (event.payload.arguments && typeof event.payload.arguments === "object"
          ? event.payload.arguments
          : {}) as Record<string, unknown>,
        status: "running",
      });
    } else if (event.type === "tool.end") {
      const callId = String(event.payload.callId ?? "");
      const tc = (assistant.toolCalls ?? []).find((t) => t.callId === callId) ?? assistant.toolCalls?.at(-1);
      if (tc) {
        tc.status = event.payload.ok === false ? "error" : "done";
        tc.result = event.payload.result;
        if (typeof event.payload.error === "string") tc.error = event.payload.error;
      }
    } else if (event.type === "turn.completed") {
      assistant.status = "completed";
      if (typeof event.payload.text === "string" && !assistant.content) {
        assistant.content = event.payload.text;
      }
    } else if (event.type === "turn.failed") {
      assistant.status = "failed";
      if (typeof event.payload.error === "string" && !assistant.content) {
        assistant.content = `Error: ${event.payload.error}`;
      }
    } else if (event.type === "turn.cancelled") {
      assistant.status = "cancelled";
    } else if (event.type === "turn.interrupted") {
      assistant.status = "interrupted";
    }

    this.store.saveThread(thread);
    if (event.type !== "text.delta") {
      this.recordWire("bridge->consumer", `turn.event (${event.type})`, {
        threadId: event.threadId,
        turnId: event.turnId,
        seq: event.seq,
      }, connectionId);
    }
    this.emit({ type: "turn.event", event });
    this.emit({ type: "thread.updated", thread });
    if (!options?.skipDrain) {
      this.drainContiguousBufferedEvents(connectionId, event.threadId);
    }
  }

  private callBridge<T>(connectionId: string, method: string, params: Record<string, unknown>, timeoutMs = 20_000): Promise<T> {
    const conn = this.store.getConnection(connectionId);
    if (conn && conn.status === "active" && typeof conn.expiresAt === "number" && Date.now() >= conn.expiresAt) {
      this.revokeConnection(connectionId, "connection_expired");
      return Promise.reject(new Error("connection_expired"));
    }
    const id = `rpc_${this.nextRpcId++}`;
    const generation = this.router.getGeneration?.(connectionId) ?? this.activeGenerations.get(connectionId);
    this.recordWire("consumer->bridge", method, { ...params, content: typeof params.content === "string" ? `[${params.content.length} chars]` : undefined }, connectionId);
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRpcs.delete(id);
        reject(new Error(`Timed out waiting for bridge RPC ${method}`));
      }, timeoutMs);
      this.pendingRpcs.set(id, {
        connectionId,
        generation,
        resolve: resolve as (v: unknown) => void,
        reject,
        timer,
      });
      const sent = this.router.send(connectionId, { jsonrpc: "2.0", id, method, params });
      if (!sent) {
        clearTimeout(timer);
        this.pendingRpcs.delete(id);
        reject(new Error("Bridge is offline."));
      }
    });
  }

  async createThread(input: {
    connectionId: string;
    providerId: string;
    model: string;
    title?: string;
    clientRequestId?: string;
  }): Promise<AslanThreadRecord> {
    const clientRequestId = input.clientRequestId ?? `req_${randomToken(8)}`;
    const res = await this.callBridge<{ threadId: string; providerId: string; model: string }>(
      input.connectionId,
      "thread.create",
      {
        clientRequestId,
        providerId: input.providerId,
        model: input.model,
        title: input.title ?? `${input.providerId}/${input.model}`,
      },
    );
    const now = Date.now();
    const existing = this.store.getThread(res.threadId);
    if (existing) {
      if (existing.connectionId !== input.connectionId) {
        throw new Error(`Thread ${res.threadId} belongs to a different connection`);
      }
      return existing;
    }
    const thread: AslanThreadRecord = {
      threadId: res.threadId,
      connectionId: input.connectionId,
      providerId: res.providerId,
      model: res.model,
      title: input.title ?? `${input.providerId}/${input.model}`,
      createdAt: now,
      updatedAt: now,
      lastSeq: 0,
      messages: [],
      events: [],
    };
    this.store.saveThread(thread);
    this.emit({ type: "thread.updated", thread });
    return thread;
  }

  async sendTurn(input: {
    connectionId: string;
    threadId: string;
    content: string;
    clientRequestId?: string;
  }): Promise<{ turnId: string; thread: AslanThreadRecord }> {
    const thread = this.store.getThread(input.threadId);
    if (!thread || thread.connectionId !== input.connectionId) {
      throw new Error("Thread not found for connection.");
    }
    const clientRequestId = input.clientRequestId ?? `req_${randomToken(8)}`;
    const userMsg = {
      id: `user_${clientRequestId}`,
      role: "user" as const,
      content: input.content,
      createdAt: Date.now(),
    };
    thread.messages.push(userMsg);
    thread.updatedAt = Date.now();
    this.store.saveThread(thread);
    this.emit({ type: "thread.updated", thread });

    const res = await this.callBridge<{ turnId: string }>(input.connectionId, "turn.start", {
      threadId: input.threadId,
      clientRequestId,
      content: input.content,
    });
    return { turnId: res.turnId, thread };
  }

  async cancelTurn(connectionId: string, threadId: string, turnId: string): Promise<void> {
    const thread = this.store.getThread(threadId);
    if (!thread || thread.connectionId !== connectionId) {
      throw new Error("Thread not found for connection.");
    }
    await this.callBridge(connectionId, "turn.cancel", { threadId, turnId });
  }

  async syncThread(connectionId: string, threadId: string): Promise<AslanThreadRecord> {
    const thread = this.store.getThread(threadId);
    if (!thread || thread.connectionId !== connectionId) {
      throw new Error("Thread not found for connection.");
    }
    const afterSeq = this.lastSeqByThread.get(threadId) ?? thread.lastSeq;
    const res = await this.callBridge<{ events: AslanTurnEvent[] }>(connectionId, "thread.subscribe", {
      threadId,
      afterSeq,
    });
    const sorted = [...(res.events ?? [])].sort((a, b) => a.seq - b.seq);
    for (const ev of sorted) {
      this.applyTurnEvent(connectionId, ev, { fromReplay: true, skipDrain: true });
    }
    this.drainContiguousBufferedEvents(connectionId, threadId);
    return this.store.getThread(threadId)!;
  }
}

export function createAslanConsumer(options: AslanConsumerOptions): AslanConsumer {
  return new AslanConsumer(options);
}

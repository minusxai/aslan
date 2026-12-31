/**
 * Standard Aslan JSON-RPC 2.0 WebSocket client (`ws://127.0.0.1:<port>/aslan/ws`).
 *
 * Pure ES module usable both in Chrome MV3 service workers and in Node unit tests
 * via an injectable `WebSocketImpl`. Handles `auth.verify` (with optional consumer
 * tool registration) immediately on socket open, incoming `consumer.tool.call`
 * JSON-RPC requests, request/response correlation with timeouts, server-pushed
 * notifications (`turn.event`, `bridge.status`), silent HTTP reachability probing
 * before opening a WebSocket, and exponential-backoff reconnect.
 */

import { DEFAULT_BASE_URL, normalizeBaseUrl } from "./shim.js";

const DEFAULT_TIMEOUT_MS = 15000;
const DEFAULT_PROBE_TIMEOUT_MS = 5000;
const DEFAULT_RECONNECT_BASE_MS = 500;
const DEFAULT_RECONNECT_MAX_MS = 15000;
const MAX_TOOL_RESULT_CACHE = 200;
export const RPC_ERR_UNAUTHORIZED = -32001;
const WS_CLOSE_UNAUTHORIZED_CODES = new Set([4001, 4003]);
const WS_CLOSE_REVOKED_RE = /\b(revoked|unauthorized|expired)\b/i;

// A new client after a grant edit or service worker restart must advance
// beyond the connection generation already accepted by the local daemon.
let connectionGeneration = 0;
function nextGeneration() {
  connectionGeneration = Math.max(connectionGeneration + 1, Date.now());
  return connectionGeneration;
}

export class AslanRpcError extends Error {
  /**
   * @param {string} message
   * @param {number} [code]
   * @param {unknown} [data]
   */
  constructor(message, code, data) {
    super(message || "Aslan RPC error");
    this.name = "AslanRpcError";
    this.code = typeof code === "number" ? code : -32000;
    if (data !== undefined) {
      this.data = data;
    }
  }
}

/**
 * Convert an Aslan HTTP(S) base URL into its standard `/aslan/ws` WebSocket URL.
 *
 * @param {string} baseUrl
 * @returns {string}
 */
export function toAslanWsUrl(baseUrl) {
  const normalized = normalizeBaseUrl(baseUrl || DEFAULT_BASE_URL);
  return `${normalized.replace(/^http/i, "ws")}/aslan/ws`;
}

function attachWsHandler(ws, eventName, handler) {
  if (typeof ws.addEventListener === "function") {
    ws.addEventListener(eventName, handler);
  } else {
    ws[`on${eventName}`] = handler;
  }
}

function unrefTimer(timer) {
  if (timer && typeof timer.unref === "function") {
    timer.unref();
  }
}

export class AslanRpcClient {
  /**
   * @param {{
   *   baseUrl: string,
   *   token: string,
   *   tools?: Array<{ name: string, description: string, access?: string, inputSchema: Record<string, unknown> }>,
   *   onToolCall?: (name: string, args: Record<string, unknown>, context: {turnId?: string}) => Promise<any> | any,
   *   onAuthError?: (err: AslanRpcError) => void,
   *   fetchImpl?: typeof fetch,
   *   probeBeforeConnect?: boolean,
   *   WebSocketImpl?: typeof WebSocket,
   *   reconnect?: boolean,
   *   reconnectBaseMs?: number,
   *   reconnectMaxMs?: number,
   *   defaultTimeoutMs?: number,
   * }} options
   */
  constructor(options = {}) {
    this._baseUrl = normalizeBaseUrl(options.baseUrl || DEFAULT_BASE_URL);
    this._wsUrl = toAslanWsUrl(this._baseUrl);
    this._token = String(options.token || "");
    this._tools = Array.isArray(options.tools) ? options.tools.slice() : [];
    this._onToolCall = typeof options.onToolCall === "function" ? options.onToolCall : null;
    this._onAuthError = typeof options.onAuthError === "function" ? options.onAuthError : null;
    this._authErrorNotified = false;

    const hasCustomWs = typeof options.WebSocketImpl === "function";
    const hasCustomFetch = typeof options.fetchImpl === "function";
    this._WebSocket = hasCustomWs ? options.WebSocketImpl : globalThis.WebSocket;
    this._fetch = hasCustomFetch
      ? options.fetchImpl
      : typeof globalThis.fetch === "function"
        ? globalThis.fetch.bind(globalThis)
        : null;
    if (typeof options.probeBeforeConnect === "boolean") {
      this._probeBeforeConnect = options.probeBeforeConnect;
    } else {
      // Probe `/api/overview` by default when fetch + baseUrl are available,
      // skipping automatically when a unit test injects a mock WebSocketImpl without fetchImpl.
      this._probeBeforeConnect =
        Boolean(this._baseUrl && typeof this._fetch === "function") &&
        (!hasCustomWs || hasCustomFetch);
    }

    this._reconnect = options.reconnect !== false;
    this._reconnectBaseMs = Math.max(50, Number(options.reconnectBaseMs) || DEFAULT_RECONNECT_BASE_MS);
    this._reconnectMaxMs = Math.max(this._reconnectBaseMs, Number(options.reconnectMaxMs) || DEFAULT_RECONNECT_MAX_MS);
    this._defaultTimeoutMs = Math.max(500, Number(options.defaultTimeoutMs) || DEFAULT_TIMEOUT_MS);

    this._ws = null;
    this._authed = false;
    this._authInfo = null;
    this._closed = false;
    this._connectPromise = null;
    this._reconnectTimer = null;
    this._reconnectAttempts = 0;
    this._authSeq = 0;
    this._rpcSeq = 0;

    /** @type {Map<string, { resolve: Function, reject: Function, timer: any }>} */
    this._pending = new Map();
    /** @type {Map<string, any>} */
    this._toolResultCache = new Map();
    /** @type {Set<(notification: { method: string, params: any }) => void>} */
    this._notificationListeners = new Set();
    /** @type {Set<(state: { connected: boolean, authInfo: any }) => void>} */
    this._stateListeners = new Set();
  }

  get wsUrl() {
    return this._wsUrl;
  }

  _openState() {
    return typeof this._WebSocket?.OPEN === "number" ? this._WebSocket.OPEN : 1;
  }

  isConnected() {
    return Boolean(this._ws && this._ws.readyState === this._openState() && this._authed);
  }

  getAuthInfo() {
    return this._authInfo;
  }

  /**
   * Subscribe to server-pushed JSON-RPC notifications (e.g. `turn.event`, `bridge.status`).
   *
   * @param {(notification: { method: string, params: any }) => void} fn
   * @returns {() => void} unsubscribe
   */
  onNotification(fn) {
    if (typeof fn !== "function") return () => {};
    this._notificationListeners.add(fn);
    return () => {
      this._notificationListeners.delete(fn);
    };
  }

  /**
   * Subscribe to connection state changes.
   *
   * @param {(state: { connected: boolean, authInfo: any }) => void} fn
   * @returns {() => void} unsubscribe
   */
  onStateChange(fn) {
    if (typeof fn !== "function") return () => {};
    this._stateListeners.add(fn);
    return () => {
      this._stateListeners.delete(fn);
    };
  }

  _emitState() {
    const snapshot = { connected: this.isConnected(), authInfo: this._authInfo };
    for (const fn of Array.from(this._stateListeners)) {
      try {
        fn(snapshot);
      } catch {}
    }
  }

  _notifyAuthError(err) {
    if (this._authErrorNotified) return;
    this._authErrorNotified = true;
    this._clearReconnectTimer();
    if (this._onAuthError) {
      try {
        this._onAuthError(err);
      } catch {}
    }
  }

  _clearReconnectTimer() {
    if (this._reconnectTimer !== null) {
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer = null;
    }
  }

  _rejectAllPending(err) {
    for (const [id, entry] of Array.from(this._pending.entries())) {
      this._pending.delete(id);
      clearTimeout(entry.timer);
      entry.reject(err);
    }
  }

  _scheduleReconnect() {
    if (this._closed || !this._reconnect || this._reconnectTimer !== null) {
      return;
    }
    const delay = Math.min(
      this._reconnectBaseMs * Math.pow(2, this._reconnectAttempts),
      this._reconnectMaxMs,
    );
    this._reconnectAttempts += 1;
    this._reconnectTimer = setTimeout(() => {
      this._reconnectTimer = null;
      if (!this._closed) {
        this.connect().catch(() => {});
      }
    }, delay);
    unrefTimer(this._reconnectTimer);
  }

  /**
   * Open the WebSocket connection and complete the `auth.verify` handshake.
   *
   * @returns {Promise<any>}
   */
  connect() {
    this._closed = false;
    if (this.isConnected()) {
      return Promise.resolve(this._authInfo);
    }
    if (this._connectPromise) {
      return this._connectPromise;
    }
    this._clearReconnectTimer();

    this._connectPromise = this._openAndAuthenticate().finally(() => {
      this._connectPromise = null;
    });
    return this._connectPromise;
  }

  /**
   * Silent HTTP reachability probe against `/api/overview` before opening a
   * WebSocket, preventing Chrome from logging noisy `net::ERR_CONNECTION_REFUSED`
   * extension error badges while the local daemon is temporarily offline/restarting.
   *
   * @returns {Promise<boolean>}
   */
  async probeReachable() {
    if (!this._probeBeforeConnect || !this._baseUrl || typeof this._fetch !== "function") {
      return true;
    }

    const headers = this._token ? { "X-Aslan-Token": this._token } : {};
    /** @type {RequestInit} */
    const init = { method: "GET", headers, redirect: "error" };
    let timer = null;
    if (typeof AbortController === "function") {
      const controller = new AbortController();
      init.signal = controller.signal;
      timer = setTimeout(() => {
        try {
          controller.abort();
        } catch {}
      }, Math.min(this._defaultTimeoutMs, DEFAULT_PROBE_TIMEOUT_MS));
      unrefTimer(timer);
    }

    try {
      const res = await this._fetch(`${this._baseUrl}/api/overview`, init);
      if (res && (res.redirected || res.type === "opaqueredirect" || (res.status >= 300 && res.status < 400))) {
        return false;
      }
      if (res && (res.status === 401 || res.status === 403)) {
        throw new AslanRpcError(
          "Unauthorized: Chrome connection expired or was revoked.",
          RPC_ERR_UNAUTHORIZED,
        );
      }
      return true;
    } catch (err) {
      if (err instanceof AslanRpcError && err.code === RPC_ERR_UNAUTHORIZED) {
        throw err;
      }
      return false;
    } finally {
      if (timer !== null) {
        clearTimeout(timer);
      }
    }
  }

  /**
   * Handle an incoming `consumer.tool.call` JSON-RPC 2.0 request from the local
   * Aslan bridge and reply with `{ jsonrpc: "2.0", id, result }`.
   *
   * @param {any} ws
   * @param {string | number} rpcId
   * @param {any} rawParams
   */
  async _handleConsumerToolCall(ws, rpcId, rawParams) {
    const params = rawParams && typeof rawParams === "object" ? rawParams : {};
    const name =
      typeof params.tool === "string" && params.tool
        ? params.tool
        : typeof params.name === "string"
          ? params.name
          : "";
    const args =
      params.arguments && typeof params.arguments === "object" ? params.arguments : {};
    const callId = typeof params.callId === "string" && params.callId ? params.callId : "";

    let result;
    if (callId && this._toolResultCache.has(callId)) {
      result = await this._toolResultCache.get(callId);
    } else if (!this._onToolCall) {
      result = { ok: false, error: "consumer_tools_not_configured" };
    } else if (!name) {
      result = { ok: false, error: "missing_tool_name" };
    } else {
      const runPromise = (async () => {
        try {
          const out = await this._onToolCall(name, args, {turnId: params.turnId});
          return out !== undefined ? out : { ok: true };
        } catch (err) {
          return { ok: false, error: String(err?.message || err) };
        }
      })();
      if (callId) {
        this._toolResultCache.set(callId, runPromise);
        if (this._toolResultCache.size > MAX_TOOL_RESULT_CACHE) {
          const oldest = this._toolResultCache.keys().next().value;
          this._toolResultCache.delete(oldest);
        }
      }
      result = await runPromise;
    }

    if (this._ws === ws && ws.readyState === this._openState()) {
      try {
        ws.send(
          JSON.stringify({
            jsonrpc: "2.0",
            id: rpcId,
            result,
          }),
        );
      } catch {}
    }
  }

  async _openAndAuthenticate() {
    if (typeof this._WebSocket !== "function") {
      throw new Error("WebSocket implementation is unavailable.");
    }

    if (this._probeBeforeConnect) {
      let reachable;
      try {
        reachable = await this.probeReachable();
      } catch (err) {
        if (err instanceof AslanRpcError && err.code === RPC_ERR_UNAUTHORIZED) {
          this._notifyAuthError(err);
          throw err;
        }
        reachable = false;
      }
      if (this._closed) {
        throw new Error("AslanRpcClient is closed.");
      }
      if (!reachable) {
        if (this._reconnect) {
          this._scheduleReconnect();
        }
        throw new Error(`Aslan daemon is unreachable at ${this._baseUrl}`);
      }
    }

    return new Promise((resolve, reject) => {
      let ws;
      try {
        ws = new this._WebSocket(this._wsUrl);
      } catch (err) {
        if (!this._closed && this._reconnect) {
          this._scheduleReconnect();
        }
        reject(err);
        return;
      }

      this._ws = ws;
      this._authed = false;
      this._authInfo = null;

      let settled = false;
      let authRejected = false;
      const authId = `auth_${++this._authSeq}`;

      const failConnect = (err) => {
        if (!settled) {
          settled = true;
          clearTimeout(connectTimer);
          reject(err);
        }
      };

      const connectTimer = setTimeout(() => {
        failConnect(new Error(`Timed out connecting to ${this._wsUrl}`));
        try {
          ws.close(1000, "connect_timeout");
        } catch {}
      }, this._defaultTimeoutMs);
      unrefTimer(connectTimer);

      attachWsHandler(ws, "open", () => {
        if (this._ws !== ws || this._closed) {
          try {
            ws.close(1000, "stale_socket");
          } catch {}
          return;
        }
        try {
          const authParams = {
            token: this._token,
            generation: nextGeneration(),
          };
          if (this._tools.length > 0) {
            authParams.tools = this._tools;
          }
          ws.send(
            JSON.stringify({
              jsonrpc: "2.0",
              id: authId,
              method: "auth.verify",
              params: authParams,
            }),
          );
        } catch (err) {
          failConnect(err);
          try {
            ws.close(1000, "auth_send_failed");
          } catch {}
        }
      });

      attachWsHandler(ws, "message", (ev) => {
        if (this._ws !== ws) return;
        const raw = typeof ev === "string" ? ev : ev?.data;
        if (typeof raw !== "string") return;

        let msg;
        try {
          msg = JSON.parse(raw);
        } catch {
          return;
        }
        if (!msg || typeof msg !== "object") return;

        const hasId = msg.id !== undefined && msg.id !== null;
        if (hasId && typeof msg.method !== "string") {
          const idKey = String(msg.id);
          if (idKey === authId && !settled) {
            settled = true;
            clearTimeout(connectTimer);
            if (msg.error) {
              const rpcErr = new AslanRpcError(
                msg.error.message || "Authentication failed",
                msg.error.code,
                msg.error.data,
              );
              if (rpcErr.code === RPC_ERR_UNAUTHORIZED) {
                authRejected = true;
                this._notifyAuthError(rpcErr);
              }
              this._authed = false;
              this._authInfo = null;
              try {
                ws.close(1000, "auth_failed");
              } catch {}
              reject(rpcErr);
              return;
            }
            this._authed = true;
            this._authInfo = msg.result ?? { ok: true };
            this._authErrorNotified = false;
            this._reconnectAttempts = 0;
            this._emitState();
            resolve(this._authInfo);
            return;
          }

          const pending = this._pending.get(idKey);
          if (pending) {
            this._pending.delete(idKey);
            clearTimeout(pending.timer);
            if (msg.error) {
              const rpcErr = new AslanRpcError(
                msg.error.message || "RPC error",
                msg.error.code,
                msg.error.data,
              );
              if (rpcErr.code === RPC_ERR_UNAUTHORIZED) {
                authRejected = true;
                this._notifyAuthError(rpcErr);
                try {
                  ws.close(1000, "unauthorized");
                } catch {}
              }
              pending.reject(rpcErr);
            } else {
              pending.resolve(msg.result);
            }
          }
          return;
        }

        if (msg.method === "consumer.tool.call" && hasId) {
          this._handleConsumerToolCall(ws, msg.id, msg.params).catch(() => {});
          return;
        }

        if (typeof msg.method === "string") {
          const notification = { method: msg.method, params: msg.params ?? {} };
          for (const fn of Array.from(this._notificationListeners)) {
            try {
              fn(notification);
            } catch {}
          }
        }
      });

      attachWsHandler(ws, "error", () => {
        if (this._ws !== ws) return;
        failConnect(new Error(`WebSocket connection error (${this._wsUrl})`));
      });

      attachWsHandler(ws, "close", (ev) => {
        if (this._ws !== ws) return;
        const wasAuthed = this._authed;
        this._ws = null;
        this._authed = false;
        this._authInfo = null;

        const code = ev && typeof ev.code === "number" ? ev.code : 1006;
        const rawReason = ev && ev.reason ? String(ev.reason) : "";
        const reason = rawReason ? `: ${rawReason}` : "";
        const closeErr = new Error(`Aslan WebSocket closed (${code}${reason})`);
        this._rejectAllPending(closeErr);
        failConnect(closeErr);

        if (
          !this._closed &&
          !authRejected &&
          (WS_CLOSE_UNAUTHORIZED_CODES.has(code) || WS_CLOSE_REVOKED_RE.test(rawReason))
        ) {
          authRejected = true;
          this._notifyAuthError(
            new AslanRpcError(
              "Chrome connection expired or was revoked.",
              RPC_ERR_UNAUTHORIZED,
            ),
          );
        }

        if (wasAuthed) {
          this._emitState();
        }
        if (!this._closed && this._reconnect && !authRejected) {
          this._scheduleReconnect();
        }
      });
    });
  }

  /**
   * Send a standard JSON-RPC 2.0 request over the authenticated WebSocket.
   *
   * @param {string} method
   * @param {Record<string, unknown>} [params]
   * @param {number} [timeoutMs]
   * @returns {Promise<any>}
   */
  async call(method, params = {}, timeoutMs = this._defaultTimeoutMs) {
    if (this._closed) {
      throw new Error("AslanRpcClient is closed.");
    }
    if (!this.isConnected()) {
      await this.connect();
    }
    if (!this._ws || this._ws.readyState !== this._openState()) {
      throw new Error("Aslan WebSocket is not open.");
    }

    const id = `rpc_${++this._rpcSeq}`;
    const timeout = Math.max(500, Number(timeoutMs) || this._defaultTimeoutMs);

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this._pending.delete(id)) {
          reject(new Error(`RPC call "${method}" timed out after ${timeout}ms`));
        }
      }, timeout);
      unrefTimer(timer);

      this._pending.set(id, { resolve, reject, timer });

      try {
        this._ws.send(
          JSON.stringify({
            jsonrpc: "2.0",
            id,
            method,
            params: params ?? {},
          }),
        );
      } catch (err) {
        this._pending.delete(id);
        clearTimeout(timer);
        reject(err);
      }
    });
  }

  /**
   * Cleanly close the WebSocket connection and stop automatic reconnection.
   */
  close() {
    this._closed = true;
    this._clearReconnectTimer();
    this._rejectAllPending(new Error("AslanRpcClient closed"));
    this._toolResultCache.clear();

    const ws = this._ws;
    const wasAuthed = this._authed;
    this._ws = null;
    this._authed = false;
    this._authInfo = null;

    if (ws) {
      try {
        ws.close(1000, "client_closed");
      } catch {}
    }
    if (wasAuthed) {
      this._emitState();
    }
  }
}

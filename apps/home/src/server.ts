/**
 * Aslan Home & Live Playground server.
 *
 * IMPORTANT: `apps/home` is a **single-user local loopback demo** with no
 * multi-user account authentication. It binds only to loopback addresses
 * (`127.0.0.1`, `localhost`, `::1`) unless explicitly opted in via
 * `ASLAN_ALLOW_PUBLIC_DEMO=1`.
 */

import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  createAslanConsumer,
  FileConsumerStore,
  type AslanConsumer,
  type ConsumerBroadcastEvent,
} from "@aslan/consumer";
import { PageStateManager, type PageState } from "./page-state.ts";

const SRC_DIR = path.dirname(fileURLToPath(import.meta.url));
const APP_DIR = path.resolve(SRC_DIR, "..");
const PUBLIC_DIR = path.join(APP_DIR, "public");
const DEFAULT_DEMO_TTL_MS = 60 * 60 * 1000;
const DEFAULT_DEMO_ACCOUNT_SUBJECT = "local-demo@aslan";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

export function isLoopbackHost(host: string): boolean {
  return LOOPBACK_HOSTS.has(host.trim().toLowerCase());
}

export function isAllowedApiOrigin(requestOrigin: string, serverOrigin: string): boolean {
  let reqUrl: URL;
  let srvUrl: URL;
  try {
    reqUrl = new URL(requestOrigin);
    srvUrl = new URL(serverOrigin);
  } catch {
    return false;
  }
  if (reqUrl.origin === srvUrl.origin) {
    return true;
  }
  // Allow loopback hostname aliases on the exact same protocol and port
  // (e.g. http://localhost:4310 <-> http://127.0.0.1:4310).
  if (
    isLoopbackHost(reqUrl.hostname) &&
    isLoopbackHost(srvUrl.hostname) &&
    reqUrl.protocol === srvUrl.protocol &&
    reqUrl.port === srvUrl.port
  ) {
    return true;
  }
  return false;
}

function resolveDemoTtlMs(optionTtlMs?: number): number {
  if (typeof optionTtlMs === "number" && Number.isFinite(optionTtlMs) && optionTtlMs > 0) {
    return optionTtlMs;
  }
  const envRaw = process.env.ASLAN_DEMO_TTL_MS;
  if (typeof envRaw === "string" && envRaw.trim() !== "") {
    const parsed = Number(envRaw);
    if (Number.isFinite(parsed) && parsed > 0) {
      return parsed;
    }
  }
  return DEFAULT_DEMO_TTL_MS;
}

export interface StartHomeServerOptions {
  port?: number;
  host?: string;
  stateFile?: string;
  origin?: string;
  connectionTtlMs?: number;
}

export interface HomeServerHandle {
  server: http.Server;
  consumer: AslanConsumer;
  pageState: PageStateManager;
  origin: string;
  port: number;
  host: string;
  close: () => Promise<void>;
}

type HomeSseEvent = ConsumerBroadcastEvent | { type: "page.updated"; page: PageState };

const STATIC_MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".woff2": "font/woff2",
  ".ico": "image/x-icon",
};

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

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
        if (!text) {
          resolve({});
          return;
        }
        const parsed = JSON.parse(text);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          reject(new Error("invalid_json_object"));
          return;
        }
        resolve(parsed as Record<string, unknown>);
      } catch {
        reject(new Error("invalid_json"));
      }
    });
    req.on("error", reject);
  });
}

function serveStaticFile(res: http.ServerResponse, filePath: string): void {
  const resolved = path.resolve(filePath);
  if (resolved !== PUBLIC_DIR && !resolved.startsWith(`${PUBLIC_DIR}${path.sep}`)) {
    sendJson(res, 403, { error: "forbidden" });
    return;
  }
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
    sendJson(res, 404, { error: "not_found" });
    return;
  }
  const ext = path.extname(resolved).toLowerCase();
  const contentType = STATIC_MIME_TYPES[ext] ?? "application/octet-stream";
  const data = fs.readFileSync(resolved);
  res.writeHead(200, {
    "Content-Type": contentType,
    "Cache-Control": "no-store",
    "Content-Length": data.length,
    "X-Content-Type-Options": "nosniff",
  });
  res.end(data);
}

export async function startHomeServer(options: StartHomeServerOptions = {}): Promise<HomeServerHandle> {
  const host = options.host ?? process.env.HOST ?? "127.0.0.1";
  if (!isLoopbackHost(host) && process.env.ASLAN_ALLOW_PUBLIC_DEMO !== "1") {
    throw new Error(
      `Refusing to bind Aslan Home demo to non-loopback host "${host}". ` +
        `apps/home is a single-user local loopback demo without multi-user account authentication. ` +
        `Use 127.0.0.1, localhost, or ::1 — or set ASLAN_ALLOW_PUBLIC_DEMO=1 only if you intentionally want a public demo.`,
    );
  }

  const requestedPort = options.port ?? Number(process.env.PORT ?? 4310);
  const stateFile =
    options.stateFile ??
    process.env.ASLAN_HOME_STATE_FILE ??
    path.join(APP_DIR, ".aslan-demo-state.json");

  const sseClients = new Set<http.ServerResponse>();

  const broadcast = (event: HomeSseEvent): void => {
    const line = `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
    for (const client of sseClients) {
      if (client.writableEnded || client.destroyed) {
        sseClients.delete(client);
        continue;
      }
      try {
        client.write(line);
      } catch {
        sseClients.delete(client);
      }
    }
  };

  const server = http.createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(requestedPort, host, () => {
      server.off("error", reject);
      resolve();
    });
  });

  const addr = server.address() as AddressInfo;
  const boundPort = addr.port;
  const originHost = host === "0.0.0.0" ? "localhost" : host;
  const origin = (options.origin ?? process.env.ASLAN_ORIGIN ?? `http://${originHost}:${boundPort}`).replace(
    /\/+$/u,
    "",
  );

  const pageState = new PageStateManager((page) => {
    broadcast({ type: "page.updated", page });
  });

  const connectionTtlMs = resolveDemoTtlMs(options.connectionTtlMs);

  const consumer = createAslanConsumer({
    appId: "aslan-home",
    appName: "Aslan Playground",
    origin,
    maxIsolationTier: "controls_host",
    connectionTtlMs,
    store: new FileConsumerStore(stateFile),
    tools: pageState.createConsumerTools(),
    onEvent: (event) => broadcast(event),
  });

  consumer.attachWebSocketServer(server, "/aslan/ws");

  const sseHeartbeat = setInterval(() => {
    for (const client of sseClients) {
      if (client.writableEnded || client.destroyed) {
        sseClients.delete(client);
        continue;
      }
      try {
        client.write(": ping\n\n");
      } catch {
        sseClients.delete(client);
      }
    }
  }, 25_000);
  sseHeartbeat.unref();

  server.on("request", async (req, res) => {
    try {
      // 1. Delegate Aslan protocol endpoints first.
      const handled = await consumer.handleHttp(req, res);
      if (handled) return;

      const method = req.method ?? "GET";
      const url = new URL(req.url || "/", origin);
      const pathname = url.pathname;

      // Pairing and chat share one live playground.
      if (method === "GET" && ["/", "/demo", "/pair"].includes(pathname)) {
        serveStaticFile(res, path.join(PUBLIC_DIR, "demo.html"));
        return;
      }
      if (method === "GET" && ["/protocol", "/protocol.html"].includes(pathname)) {
        res.writeHead(302, { Location: "https://minusxai.github.io/aslan/#how-it-works" });
        res.end();
        return;
      }

      // 3. Home API endpoints.
      // Same-origin CSRF guard on mutating /api/* requests.
      if (method !== "GET" && method !== "HEAD" && pathname.startsWith("/api/")) {
        const originHeader = req.headers.origin;
        if (typeof originHeader === "string" && originHeader.length > 0 && !isAllowedApiOrigin(originHeader, origin)) {
          sendJson(res, 403, { ok: false, error: "forbidden_origin" });
          return;
        }
      }

      if (method === "GET" && pathname === "/api/state") {
        const wk = consumer.wellKnown();
        sendJson(res, 200, {
          origin,
          connectionTtlMs: consumer.connectionTtlMs ?? null,
          maxSessionTtlSeconds: wk.maxSessionTtlSeconds ?? null,
          page: pageState.getState(),
          connections: consumer.listConnections(),
          pendingPairings: consumer.listPendingPairings(),
          threads: consumer.listThreads(),
          wireLog: consumer.getWireLog(),
          tools: consumer.publicToolSpecs(),
        });
        return;
      }

      if (method === "GET" && pathname === "/api/events") {
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache, no-transform",
          Connection: "keep-alive",
          "X-Accel-Buffering": "no",
        });
        res.write(": connected\n\n");
        sseClients.add(res);
        req.on("close", () => {
          sseClients.delete(res);
        });
        return;
      }

      if (method === "POST" && pathname === "/api/pair/approve") {
        const body = await readJsonBody(req);
        const userCode = typeof body.userCode === "string" ? body.userCode : "";
        const accountSubject =
          typeof body.accountSubject === "string" && body.accountSubject.trim()
            ? body.accountSubject.trim().slice(0, 120)
            : DEFAULT_DEMO_ACCOUNT_SUBJECT;
        if (!userCode.trim()) {
          sendJson(res, 400, { ok: false, error: "userCode is required." });
          return;
        }
        const result = consumer.approvePairing(userCode, accountSubject);
        if (!result.ok) {
          sendJson(res, 400, result);
          return;
        }
        sendJson(res, 200, result);
        return;
      }

      if (method === "POST" && pathname === "/api/pair/deny") {
        const body = await readJsonBody(req);
        const userCode = typeof body.userCode === "string" ? body.userCode : "";
        if (!userCode.trim()) {
          sendJson(res, 400, { ok: false, error: "userCode is required." });
          return;
        }
        const ok = consumer.denyPairing(userCode);
        if (!ok) {
          sendJson(res, 404, { ok: false, error: "Pending pairing code not found." });
          return;
        }
        sendJson(res, 200, { ok: true });
        return;
      }

      if (method === "POST" && pathname === "/api/connections/revoke") {
        const body = await readJsonBody(req);
        const connectionId = typeof body.connectionId === "string" ? body.connectionId.trim() : "";
        const reason =
          typeof body.reason === "string" && body.reason.trim()
            ? body.reason.trim().slice(0, 64)
            : "connection_revoked";
        if (!connectionId) {
          sendJson(res, 400, { ok: false, error: "connectionId is required." });
          return;
        }
        const ok = consumer.revokeConnection(connectionId, reason);
        if (!ok) {
          sendJson(res, 404, { ok: false, error: "Connection not found." });
          return;
        }
        sendJson(res, 200, { ok: true, connectionId, reason });
        return;
      }

      const revokeMatch = pathname.match(/^\/api\/connections\/([^/]+)\/revoke$/);
      if (method === "POST" && revokeMatch) {
        const connectionId = decodeURIComponent(revokeMatch[1]!);
        const body = await readJsonBody(req);
        const reason =
          typeof body.reason === "string" && body.reason.trim()
            ? body.reason.trim().slice(0, 64)
            : "connection_revoked";
        const ok = consumer.revokeConnection(connectionId, reason);
        if (!ok) {
          sendJson(res, 404, { ok: false, error: "Connection not found." });
          return;
        }
        sendJson(res, 200, { ok: true, connectionId, reason });
        return;
      }

      if (method === "POST" && pathname === "/api/threads") {
        const body = await readJsonBody(req);
        const connectionId = typeof body.connectionId === "string" ? body.connectionId.trim() : "";
        const providerId = typeof body.providerId === "string" ? body.providerId.trim() : "";
        const model = typeof body.model === "string" ? body.model.trim() : "";
        const title = typeof body.title === "string" && body.title.trim() ? body.title.trim().slice(0, 100) : undefined;
        if (!connectionId || !providerId || !model) {
          sendJson(res, 400, { ok: false, error: "connectionId, providerId, and model are required." });
          return;
        }
        try {
          const thread = await consumer.createThread({ connectionId, providerId, model, title });
          sendJson(res, 201, { ok: true, thread });
        } catch (err) {
          sendJson(res, 502, { ok: false, error: (err as Error).message });
        }
        return;
      }

      const turnMatch = pathname.match(/^\/api\/threads\/([^/]+)\/turns$/);
      if (method === "POST" && turnMatch) {
        const threadId = decodeURIComponent(turnMatch[1]!);
        const body = await readJsonBody(req);
        const connectionId = typeof body.connectionId === "string" ? body.connectionId.trim() : "";
        const content = typeof body.content === "string" ? body.content.trim() : "";
        if (!connectionId || !content) {
          sendJson(res, 400, { ok: false, error: "connectionId and content are required." });
          return;
        }
        try {
          const result = await consumer.sendTurn({ connectionId, threadId, content });
          sendJson(res, 200, { ok: true, ...result });
        } catch (err) {
          sendJson(res, 502, { ok: false, error: (err as Error).message });
        }
        return;
      }

      const cancelMatch = pathname.match(/^\/api\/threads\/([^/]+)\/cancel$/);
      if (method === "POST" && cancelMatch) {
        const threadId = decodeURIComponent(cancelMatch[1]!);
        const body = await readJsonBody(req);
        const connectionId = typeof body.connectionId === "string" ? body.connectionId.trim() : "";
        const turnId = typeof body.turnId === "string" ? body.turnId.trim() : "";
        if (!connectionId || !turnId) {
          sendJson(res, 400, { ok: false, error: "connectionId and turnId are required." });
          return;
        }
        try {
          await consumer.cancelTurn(connectionId, threadId, turnId);
          sendJson(res, 200, { ok: true });
        } catch (err) {
          sendJson(res, 502, { ok: false, error: (err as Error).message });
        }
        return;
      }

      const syncMatch = pathname.match(/^\/api\/threads\/([^/]+)\/sync$/);
      if (method === "POST" && syncMatch) {
        const threadId = decodeURIComponent(syncMatch[1]!);
        const body = await readJsonBody(req);
        const connectionId = typeof body.connectionId === "string" ? body.connectionId.trim() : "";
        if (!connectionId) {
          sendJson(res, 400, { ok: false, error: "connectionId is required." });
          return;
        }
        try {
          const thread = await consumer.syncThread(connectionId, threadId);
          sendJson(res, 200, { ok: true, thread });
        } catch (err) {
          sendJson(res, 502, { ok: false, error: (err as Error).message });
        }
        return;
      }

      if (method === "POST" && pathname === "/api/page/reset") {
        const page = pageState.reset();
        sendJson(res, 200, { ok: true, page });
        return;
      }

      // 4. Static assets from public/.
      if (method === "GET" && pathname.startsWith("/")) {
        const rel = pathname.replace(/^\/+/, "");
        if (rel && !rel.includes("..")) {
          serveStaticFile(res, path.join(PUBLIC_DIR, rel));
          return;
        }
      }

      sendJson(res, 404, { error: "not_found" });
    } catch (err) {
      if (!res.headersSent) {
        const msg = (err as Error).message || "internal_error";
        const status = msg === "invalid_json" || msg === "invalid_json_object" || msg === "payload_too_large" ? 400 : 500;
        sendJson(res, status, { ok: false, error: msg });
      }
    }
  });

  const close = async (): Promise<void> => {
    clearInterval(sseHeartbeat);
    for (const client of sseClients) {
      try {
        client.end();
      } catch {
        // Ignore already-closed SSE connections.
      }
    }
    sseClients.clear();
    consumer.close();
    const closePromise = new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
    server.closeIdleConnections?.();
    server.closeAllConnections?.();
    await closePromise;
  };

  return { server, consumer, pageState, origin, port: boundPort, host, close };
}

const isMainEntry =
  !process.argv.includes("--demo") &&
  typeof process.argv[1] === "string" &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMainEntry) {
  const handle = await startHomeServer();
  console.log(`Aslan Home & Live Playground (single-user local loopback demo) listening on ${handle.origin}`);
  console.log(`  Notice:    Single-user local demo — no multi-user account auth (default subject: ${DEFAULT_DEMO_ACCOUNT_SUBJECT})`);
  console.log(`  Playground: ${handle.origin}/demo`);
  console.log(`  Protocol:  ${handle.origin}/protocol`);
  console.log(`  Discovery: ${handle.origin}/.well-known/aslan.json`);
  console.log(`  Pairing:   ${handle.origin}/pair`);
  console.log(`  WebSocket: ${handle.origin.replace(/^http/, "ws")}/aslan/ws`);

  const shutdown = async () => {
    await handle.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

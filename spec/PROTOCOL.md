# Aslan Wire Protocol — v0.1

Status: **Draft v0.1 (Reference Implementation in `packages/core/` and `packages/consumer/`)**

Aslan is a local-first protocol that connects AI harnesses and models running on a user's machine (**Bridge**) to any remote web application or local browser companion (**Consumer**), without ever exporting provider credentials or opening inbound public ports.

---

## 1. Architecture & Roles

- **Bridge (`aslan`):** Single-instance daemon on the user's machine. Owns provider credentials, SQLite WAL state, per-connection ACL grants, and provider execution adapters. Every operation passes through the Lean 4–verified `policy-kernel`.
- **Consumer (`@aslan/consumer` or browser companion):** Any remote web app or local Chrome extension. Holds only the bridge's **Ed25519 public key** (remote) or loopback bootstrap token (local), synced thread history, and consumer-side tool handlers.
- **Grant (Connection):** One pairing binding:
  - `connectionId` (unique opaque ID, scoped to one consumer account)
  - `consumerOrigin` and `consumerAccountSubject`
  - `bridgePublicKey` (Ed25519)
  - `grantGeneration` (monotonic `u64` fencing counter; incremented on revoke/narrowing)
  - `status` (`pending | active | paused | revoked`)
  - `allowedProviders`, `allowedModels`, `allowedThreads` (default-deny `[]` for pre-existing local threads)
  - `maxIsolationTier` (`tools_only` by default; `reads_host` or `controls_host` require explicit opt-in)
  - `allowConsumerTools` (`bool`)

Every thread, turn, event stream, and tool call is strictly scoped to one `connectionId`.

---

## 2. Transport Bindings

Aslan defines **two transport bindings** that carry the **exact same JSON-RPC 2.0 session protocol (§5–§7)**:

### 2.1 Remote Consumer Binding (Outbound WSS)
- The remote consumer exposes HTTPS discovery + pairing endpoints and a `wss://` endpoint (plain `http://` / `ws://` permitted ONLY for loopback `127.0.0.1`, `localhost`, `[::1]`).
- The Bridge **dials out** to the consumer. The Bridge NEVER listens on a public port.
- Authentication uses Ed25519 challenge-response (§4.1).

### 2.2 Local Companion Binding (Loopback WS)
- Used by local browser companions (such as the Aslan Chrome extension) that run inside a browser and cannot bind a TCP listening socket.
- The Bridge listens exclusively on `127.0.0.1:<port>` (`/aslan/ws`), refusing any non-loopback `Host` header and any non-loopback / non-`chrome-extension://` `Origin` header.
- Bootstrapped via Chrome Native Messaging (`dev.aslan.bridge`) or explicit local token, bound to a dedicated Grant (`connectionId = "local-browser-companion"`) enforced by the **exact same `policy-kernel`**.
- Once the WebSocket handshake completes, **all JSON-RPC 2.0 methods, events, and policy checks are identical to §5–§7**.

---

## 3. Discovery & Pairing (Remote Consumer Binding)

### 3.1 Discovery (`GET <origin>/.well-known/aslan.json`)
Unauthenticated JSON document. Clients MUST enforce:
1. **No HTTP redirects** (`redirect: none`) during discovery and pairing.
2. **Strict same-origin** for `endpoints.pairStart`, `endpoints.pairPoll`, `endpoints.verificationUri`, and `endpoints.ws`.
3. **HTTPS required** for non-loopback origins; private/RFC1918 IPs refused unless explicitly enabled (`--allow-private`).
4. Control characters stripped from `app.name` and other untrusted strings before terminal display.

```json
{
  "protocolVersion": "0.1",
  "app": {
    "id": "notes",
    "name": "Notes",
    "origin": "https://notes.example.com"
  },
  "endpoints": {
    "pairStart": "/aslan/pair/start",
    "pairPoll": "/aslan/pair/poll",
    "verificationUri": "/pair",
    "ws": "/aslan/ws"
  },
  "requestedCapabilities": {
    "maxIsolationTier": "tools_only",
    "tools": [
      {
        "name": "page_get_state",
        "access": "read",
        "description": "Read current page state",
        "inputSchema": { "type": "object", "properties": {} }
      }
    ]
  },
  "maxSessionTtlSeconds": 3600
}
```
`maxSessionTtlSeconds` is OPTIONAL; when present, it declares the maximum lifetime (in seconds) the consumer will keep a paired connection active before unilaterally expiring it (§4.4).

### 3.2 Device-Code Pairing (RFC 8628–aligned)
1. **Start (`POST pairStart`):** Bridge generates a fresh Ed25519 keypair and submits:
   ```json
   {
     "bridgeName": "Workstation",
     "platform": "macos",
     "publicKey": "<base64-raw32-or-spki>",
     "proposedManifest": {
       "maxIsolationTier": "tools_only",
       "providers": []
     }
   }
   ```
   `proposedManifest` carries `{ "maxIsolationTier": IsolationTier, "providers": ProviderInfo[] }` (consumers MAY also accept legacy top-level `providers` when `proposedManifest.providers` is absent).
   Consumer responds `200 OK`:
   ```json
   {
     "deviceCode": "<opaque-secret>",
     "userCode": "ABCD-1234",
     "verificationUri": "https://aslan.example/pair",
     "expiresIn": 300,
     "interval": 2
   }
   ```
2. **Browser Approval (Anti-Phishing):** User navigates to `verificationUri` in their authenticated browser session and **manually types `userCode`** (consumers MUST NOT pre-fill codes from query params). Consumer binds the approval to the authenticated `accountSubject` and creates a `connectionId`.
3. **Poll (`POST pairPoll`):** Bridge polls `{ "deviceCode": "..." }` at `interval` seconds. Canonical RFC 8628 poll statuses:
   - Pending: `{ "status": "authorization_pending" }`
   - Denied: `{ "status": "access_denied" }`
   - Expired: `{ "status": "expired_token" }`
   - Approved: `{ "status": "approved", "connectionId": "conn_...", "accountSubject": "alice@example.com", "origin": "https://notes.example.com", "expiresAt": 1798503600000 }` (`expiresAt` is OPTIONAL, Unix epoch ms, included when the consumer enforces a session TTL)
4. **Local Confirmation:** Bridge prints `accountSubject`, `origin`, selected providers, isolation tier, and any consumer-declared expiry policy (`maxSessionTtlSeconds` / `expiresAt`), requiring explicit local confirmation before persisting the grant and private key (`0600`).

---

## 4. Session Authentication, Fencing & Liveness

### 4.1 Ed25519 Challenge-Response (Remote WSS)
1. Immediately on WebSocket open, Consumer sends:
   ```json
   {
     "jsonrpc": "2.0",
     "method": "auth.challenge",
     "params": { "nonce": "<random-hex-32B>", "protocolVersion": "0.1", "origin": "https://notes.example.com" }
   }
   ```
2. Bridge computes canonical transcript:
   ```text
   aslan-auth-v0.1\n<origin>\n<connectionId>\n<nonce>
   ```
   signs it with its Ed25519 private key (base64 signature), and sends:
   ```json
   {
     "jsonrpc": "2.0",
     "id": 1,
     "method": "auth.verify",
     "params": {
       "connectionId": "conn_...",
       "generation": 4,
       "signature": "<base64-ed25519-sig>",
       "hello": {
         "bridgeName": "Workstation",
         "platform": "macos",
         "protocolVersion": "0.1",
         "providers": [ ... ]
       }
     }
   }
   ```
   `hello.providers` MUST be pre-filtered through `policy_kernel::authorize(..., ActionKind::AdvertiseModel)` so unallowed providers/models never cross the wire.
3. Consumer verifies signature against stored `publicKey`, enforces monotonic `generation` fencing (rejecting stale generations with JSON-RPC error `-32006` `stale_generation` and close code `4009`, and superseding any older socket for `connectionId` with close code `4009` `superseded`), and responds:
   ```json
   {
     "jsonrpc": "2.0",
     "id": 1,
     "result": { "ok": true, "connectionId": "conn_...", "tools": [ ... ], "expiresAt": 1798503600000 }
   }
   ```
   (`expiresAt` is OPTIONAL, echoed when the consumer enforces a session TTL.)

### 4.2 Local Companion Authentication (Loopback WS)
1. The owner requests a link with `POST /api/control/chrome-link`. Only the latest code is valid, for five minutes. The extension extracts the token and sends it as `X-Aslan-Token` to `POST /api/ext/pair` on loopback. Atomic redemption returns a separate credential and device ID. The optional native helper supplies its own credential after explicit installation. The companion opens `ws://127.0.0.1:<port>/aslan/ws` and sends `auth.verify` with `{ "token": "<companion credential>", "generation"?: <u64>, "tools"?: ToolSpec[] }`. The owner panel secret cannot authenticate this socket. The owner can revoke by ID using `POST /api/control/revoke-chrome`, and the companion can revoke itself using `POST /api/ext/disconnect`.
2. Bridge validates the loopback token, binds the session to the `local-browser-companion` Grant, and returns `{ "ok": true, "connectionId": "local-browser-companion", "bridgeName": "...", "providers": [...] }`.

### 4.3 Liveness, Reconnects & Revocation
- **Heartbeat:** Bridge sends `bridge.status` every **30 seconds** (and on state changes). Both sides disconnect stale sockets after missed heartbeats (> 90 s).
- **Backoff:** Exponential jittered reconnect backoff (`500 ms` → `30 s` max backoff cap). Wall-clock sleep/wake jumps reset backoff immediately.
- **Fencing & Close Codes:**
  - `4003` (`connection_revoked` / `connection_expired`): Permanent revocation or TTL expiry; bridges SHOULD stop reconnecting.
  - `4009` (`stale_generation` / `superseded`): Stale generation (paired with JSON-RPC error `-32006` `STALE_GENERATION`) or superseded by a newer socket generation.
- **Bridge-Side Revocation:** Revoking a grant atomically sets `status = revoked`, increments `grantGeneration`, kills all running adapter process groups for that `connectionId`, and closes the WebSocket.

### 4.4 Unilateral Revocation & Consumer-Side TTL (`maxSessionTtlSeconds` / `expiresAt`)
Either party — the **bridge owner** OR the **consumer** — can unilaterally revoke a connection at any time without cooperation from the other side:

- **Bridge-Side Unilateral Revocation:** The bridge owner revokes the local grant (`aslan revoke <id>`), bumping `grantGeneration`, terminating active process groups, and closing the socket without requiring consumer acknowledgement.
- **Consumer-Side Unilateral Revocation:** The consumer revokes or deletes the connection record on its side, immediately closes any active WebSocket with close code `4003` and reason `connection_revoked` (or `connection_expired`), and rejects all subsequent `auth.verify` handshakes for that `connectionId` with JSON-RPC error `-32001` (`connection_revoked` or `connection_expired`) and close code `4003`. Bridges receiving close code `4003` with `connection_revoked` or `connection_expired` SHOULD treat the connection as permanently terminated and stop reconnecting.
- **Consumer-Side TTL Discovery & Enforcement:**
  - Consumers enforcing automatic connection expiry MAY advertise `maxSessionTtlSeconds` (positive integer seconds, e.g., `3600`) in `GET /.well-known/aslan.json`.
  - Upon pairing approval, consumers enforcing a TTL SHOULD compute `expiresAt` (Unix epoch milliseconds) and return `expiresAt` in the pairing redemption (`pairPoll` / `pair/token`) JSON response (and MAY also echo it in `auth.verify` results).
  - Bridges SHOULD display `maxSessionTtlSeconds` / `expiresAt` during pairing consent so the user sees the consumer's expiry policy before confirming, and enforce clean local teardown once `expiresAt` elapses.
  - Consumers enforcing a TTL MUST reject `auth.verify` once `Date.now() >= expiresAt` with `-32001` (`connection_expired`) and close code `4003`, and sweep live sockets past `expiresAt` with close code `4003` (`connection_expired`).

---

## 5. JSON-RPC 2.0 Methods (Consumer → Bridge)

All methods below are valid requests from Consumer to Bridge and MUST be authorized via `policy_kernel::authorize(...) -> Permit` before execution.

### 5.1 `bridge.providers`
Returns the policy-filtered list of ready providers & models visible to this Grant.
- **Params:** `{}`
- **Result:** `{ "providers": ProviderInfo[] }`

### 5.2 `thread.list`
Lists threads accessible to this Grant:
1. Threads created by this `connectionId` (`source = "aslan"`). For the browser companion, only chats explicitly shared by the owner are accessible, including after upgrading from earlier versions.
2. Pre-existing local provider threads (`source = "existing"`) **strictly filtered** by `grant.allowExistingThreads && grant.allowedThreads.includes(threadId)` (default-deny: empty unless explicitly exposed by the owner).

- **Params:** `{ "cursor"?: string, "includeExisting"?: boolean }`
- **Result:**
  ```json
  {
    "threads": [
      {
        "threadId": "thr_...",
        "providerId": "codex",
        "model": "gpt-5.4",
        "title": "Architecture notes",
        "source": "aslan",
        "createdAt": 1798500000000,
        "updatedAt": 1798500100000
      }
    ]
  }
  ```

### 5.3 `thread.create`
Creates a new conversation thread locked to a `(providerId, model)` pair. The browser companion cannot call this method. Its owner creates chats through the local control panel.
- **Idempotency:** Deduplicated on `(connectionId, "thread.create", clientRequestId, payloadHash)`.
- **Params:** `{ "clientRequestId": string, "providerId": string, "model": string, "title"?: string }`
- **Result:** `{ "threadId": string, "providerId": string, "model": string, "title": string }`

### 5.4 `turn.start`
Starts one agent turn on either a created thread or an explicitly exposed existing thread.
- **Idempotency:** Deduplicated on `(connectionId, "turn.start", clientRequestId, payloadHash)`. Crashed/interrupted turns are recovered on daemon startup as `interrupted` (emitting a persisted `turn.interrupted` event) and NEVER automatically re-executed.
- **Params:** `{ "threadId": string, "clientRequestId": string, "content": string }`
- **Result:** `{ "turnId": string, "status": "running" | "completed" | "failed" | "cancelled" | "interrupted" }`
- **Initial Event:** Emits `turn.started` with payload `{ "content": string }`.

### 5.5 `turn.cancel`
Cancels an active turn and kills its adapter process group (`-pgid`).
- **Params:** `{ "threadId": string, "turnId": string }`
- **Result:** `{ "cancelled": boolean }`

### 5.6 `thread.subscribe`
Atomic catch-up + live subscription for a thread owned by (or exposed to) this `connectionId`.
- **Params:** `{ "threadId": string, "afterSeq"?: number }`
- **Result:** `{ "events": TurnEvent[], "subscribed": true }`

---

## 6. JSON-RPC 2.0 Notifications & Requests (Bridge → Consumer)

### 6.1 `bridge.status` (Notification)
```json
{
  "jsonrpc": "2.0",
  "method": "bridge.status",
  "params": {
    "connectionId": "conn_...",
    "state": "online",
    "activeTurns": 0,
    "providers": [ ... ],
    "ts": 1798500000000
  }
}
```

### 6.2 `turn.event` (Notification)
Monotonically sequenced (`seq` starts at `1` per thread) persisted events:
```json
{
  "jsonrpc": "2.0",
  "method": "turn.event",
  "params": {
    "threadId": "thr_...",
    "turnId": "trn_...",
    "seq": 12,
    "type": "text.delta",
    "payload": { "delta": "Hello" },
    "ts": 1798500000123
  }
}
```
Event `type` values:
- `turn.started` — `{ "content": string }`
- `text.delta` — `{ "delta": string }`
- `tool.start` — `{ "callId": string, "tool": string, "arguments": object }`
- `tool.end` — `{ "callId": string, "tool": string, "ok": boolean, "result"?: any, "error"?: string }`
- `turn.completed` — `{ "text": string }`
- `turn.failed` — `{ "error": string }`
- `turn.cancelled` — `{}`
- `turn.interrupted` — `{ "reason"?: string }` (emitted on daemon startup recovery for turns that were in-flight when the daemon stopped or crashed)

### 6.3 `consumer.tool.call` (Request, expects JSON-RPC Response)
Dispatched by the Bridge when an agent invokes a consumer-registered tool, **only** after re-verifying a live `Permit` (`ActionKind::InvokeConsumerTool`):
- **Params:** `{ "callId": string, "threadId": string, "turnId": string, "tool": string, "arguments": object }`
- **Response:** `{ "ok": true, "result": any }` or `{ "ok": false, "error": string }`
- **Deduplication:** Consumers MUST deduplicate by `callId`. If the socket drops mid-call, the Bridge returns an `"outcome_unknown"` tool error and NEVER retries automatically.

---

## 7. Canonical JSON-RPC Error Codes

| Code | Name | Meaning |
|---:|---|---|
| `-32600` | `invalid_request` | Malformed JSON-RPC envelope |
| `-32601` | `method_not_found` | Unknown RPC method |
| `-32602` | `invalid_params` | Missing or invalid parameter |
| `-32001` | `unauthorized` | Invalid signature, token, unauthenticated socket, or consumer-revoked/expired connection (`connection_revoked`, `connection_expired`) |
| `-32002` | `forbidden` | Denied by `policy-kernel` (revoked, cross-connection, forbidden escalation) |
| `-32003` | `provider_or_model_not_allowed` | Provider/model not in grant allowlist or exceeds isolation tier |
| `-32004` | `thread_not_allowed` | Pre-existing thread not explicitly exposed to this grant |
| `-32005` | `thread_not_found` | Thread ID unknown to this connection |
| `-32006` | `stale_generation` (`STALE_GENERATION`) | Socket or request generation behind current grant generation |
| `-32007` | `idempotency_conflict` | Reused `clientRequestId` with a different payload hash |
| `-32008` | `tool_not_allowed` | Consumer tools disabled or tool not registered on session |
| `-32010` | `turn_execution_failed` | Adapter or runtime isolation error |

---

## 8. Security Model & Formal Verification Boundary

Aslan provides **a formally verified authorization kernel, with runtime enforcement and adapter isolation tested separately**.

Specifically, the pure Rust `policy-kernel` evaluates `AuthRequest` structs populated with **runtime-computed facts** (such as authenticated caller `connection_id`, presented `grant_generation`, thread ownership, provider/model/tool/thread allowlist membership, and requested `ExecutionProfile`), and returns an unforgeable `Permit` binding **`(action, connection, generation)`** (`Permit { action, connection_id, grant_generation }`). The Lean 4 proofs guarantee the decision logic of `policy-kernel` itself; the correctness of computing `AuthRequest` facts from SQLite/session state, cryptographic authentication, and adapter process isolation is enforced and tested in the runtime layer.

### What IS Machine-Checked in Lean 4 (`packages/proofs/AslanProofs/PolicyProofs.lean`)
The exact production Rust code in `packages/core/policy-kernel/src/lib.rs` is translated via **Charon + Aeneas** into `PolicyKernel.lean` (hash-verified in CI) with `#print axioms` checked against standard Lean axioms only (`propext`, `Classical.choice`, `Quot.sound` — zero `sorry`, `admit`, or `native_decide`):

1. **`authorize_allowed_iff`:** Complete if-and-only-if characterization of every authorization guard.
2. **`forbidden_remote_actions_always_denied`:** `ApproveLocalPermission` and `WidenPolicy` are unconditionally denied.
3. **`revoked_grant_never_allowed` & `revoked_socket_always_disconnects`:** Revoked grants never yield a `Permit` and always disconnect live sockets.
4. **`stale_generation_never_allowed` & `stale_generation_socket_disconnects`:** Stale generations are denied and disconnected.
5. **`connection_isolation_caller` & `connection_isolation_thread_owner`:** No cross-connection access.
6. **`existing_thread_default_deny`:** Pre-existing local threads are unconditionally denied unless both `grant.allow_existing_threads = true` AND `req.existing_thread_allowed = true`.
7. **`permit_soundness`:** Every returned `Permit` binds the exact active `connection_id`, `grant_generation`, and `action`.
8. **`capability_monotonicity`:** Narrowing a grant policy can NEVER authorize a request that was previously denied.
9. **`terminal_turn_absorption`:** Terminal turn states (`Completed`, `Failed`, `Cancelled`, `Interrupted`) absorb all late events.

### What Is Enforced Outside Lean 4 (Runtime & Adapter Layer)
- Ed25519 cryptography (`ed25519-dalek` / Node `crypto`), TLS (`rustls`), SQLite WAL persistence, OS file permissions (`0600`/`0700`), and child process-group teardown (`-pgid`).
- Adapter-level sandboxing (Codex `isolatedDynamicTools: true`, Claude `--restricted --tools ""` + runtime `system/init` tool check).
- Consumer-side authentication, CSRF, rate limiting, and XSS-safe rendering.
- Browser extension `localPipe` loopback-only URL validation and `chrome.tabCapture` user-gesture gating.

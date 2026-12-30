import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { startHomeServer } from "../src/server.ts";
import { PageStateManager, defaultPageState } from "../src/page-state.ts";

function tempStateFile(label: string): string {
  return path.join(os.tmpdir(), `.aslan-test-home-${label}-${process.pid}-${Date.now()}.json`);
}

test("page state tools validate themes, colors, bounds, and reject XSS payloads", () => {
  const events: number[] = [];
  const mgr = new PageStateManager((s) => events.push(s.revision));
  const tools = new Map(mgr.createConsumerTools().map((t) => [t.name, t]));
  const ctx = { connectionId: "conn_1", threadId: "thr_1", turnId: "turn_1", callId: "c1" };

  assert.deepEqual(
    [...tools.keys()].sort(),
    ["page_add_widget", "page_get_state", "page_reset", "page_set_cards", "page_set_hero", "page_set_theme"],
  );

  // Initial read
  const initial = tools.get("page_get_state")!.handler({}, ctx) as ReturnType<typeof defaultPageState>;
  assert.equal(initial.theme, "slate");
  assert.equal(initial.revision, 1);

  // Valid theme + hex accent
  const themed = tools.get("page_set_theme")!.handler(
    { theme: "amber", accentColor: "#F59E0B" },
    ctx,
  ) as ReturnType<typeof defaultPageState>;
  assert.equal(themed.theme, "amber");
  assert.equal(themed.accentColor, "#f59e0b");
  assert.equal(themed.revision, 2);

  // Reject invalid theme
  assert.throws(
    () => tools.get("page_set_theme")!.handler({ theme: "neon-xss" }, ctx),
    /Invalid theme/,
  );

  // Reject invalid accent colors (including CSS injection)
  assert.throws(
    () => tools.get("page_set_theme")!.handler({ theme: "forest", accentColor: "red; background:url(javascript:alert(1))" }, ctx),
    /Invalid accentColor/,
  );
  assert.throws(
    () => tools.get("page_set_theme")!.handler({ theme: "forest", accentColor: "#12345" }, ctx),
    /Invalid accentColor/,
  );

  // Valid hero update
  const heroed = tools.get("page_set_hero")!.handler(
    {
      badge: "TERMINAL MODE",
      heroTitle: "Local models, zero exposed ports.",
      heroSubtitle: "Pure structured JSON updates with zero raw HTML.",
    },
    ctx,
  ) as ReturnType<typeof defaultPageState>;
  assert.equal(heroed.badge, "TERMINAL MODE");
  assert.equal(heroed.heroTitle, "Local models, zero exposed ports.");
  assert.equal(heroed.revision, 3);

  // Reject XSS payloads in hero
  assert.throws(
    () => tools.get("page_set_hero")!.handler({ heroTitle: "<script>alert(1)</script>" }, ctx),
    /disallowed HTML or script/,
  );
  assert.throws(
    () => tools.get("page_set_hero")!.handler({ heroSubtitle: '<img src="x" onerror="alert(1)">' }, ctx),
    /disallowed HTML or script/,
  );
  assert.throws(
    () => tools.get("page_set_hero")!.handler({ badge: "javascript:alert(1)" }, ctx),
    /disallowed HTML or script/,
  );

  // Valid cards replacement & append
  const carded = tools.get("page_set_cards")!.handler(
    {
      cards: [
        { tag: "PRIVACY", title: "Keys Stay Local", body: "Credentials never leave your machine.", metric: "100%" },
        { tag: "SPEED", title: "Direct Loopback & WSS", body: "Minimal latency with outbound sockets." },
      ],
    },
    ctx,
  ) as ReturnType<typeof defaultPageState>;
  assert.equal(carded.cards.length, 2);
  assert.equal(carded.cards[0]!.tag, "PRIVACY");

  // Reject XSS and > 8 cards
  assert.throws(
    () =>
      tools.get("page_set_cards")!.handler(
        {
          cards: [{ tag: "BAD", title: "Normal", body: "<svg onload=alert(1)>" }],
        },
        ctx,
      ),
    /disallowed HTML or script/,
  );
  assert.throws(
    () =>
      tools.get("page_set_cards")!.handler(
        {
          cards: Array.from({ length: 9 }, (_, i) => ({
            tag: `T${i}`,
            title: `Card ${i}`,
            body: "Safe body",
          })),
        },
        ctx,
      ),
    /Maximum 8 cards/,
  );

  // Valid clock widget & max 4 widgets invariant
  const withClock = tools.get("page_add_widget")!.handler(
    { id: "live-clock", kind: "clock", label: "System Clock", value: "Local" },
    ctx,
  ) as ReturnType<typeof defaultPageState>;
  assert.ok(withClock.widgets.some((w) => w.kind === "clock" && w.id === "live-clock"));

  assert.throws(
    () => tools.get("page_add_widget")!.handler({ kind: "html", label: "Bad", value: "<div>hi</div>" }, ctx),
    /Invalid widget kind/,
  );
  assert.throws(
    () => tools.get("page_add_widget")!.handler({ kind: "quote", label: "Quote", value: "<iframe src=x>" }, ctx),
    /disallowed HTML or script/,
  );

  // Reset restores defaults and increments revision
  const reset = tools.get("page_reset")!.handler({}, ctx) as ReturnType<typeof defaultPageState>;
  assert.equal(reset.theme, "slate");
  assert.equal(reset.cards.length, 3);
  assert.ok(reset.revision > withClock.revision);
  assert.equal(events.at(-1), reset.revision);
});

test("startHomeServer serves /, /pair, /.well-known/aslan.json, /api/state, SSE, reset, and pairing approval", async () => {
  const stateFile = tempStateFile("http");
  const home = await startHomeServer({ port: 0, stateFile });

  try {
    // The installed demo serves only the live app, including at the root.
    for (const route of ["/", "/demo", "/demo.html", "/pair"]) {
      const res = await fetch(home.origin + route);
      assert.equal(res.status, 200);
      assert.equal(res.headers.get("cache-control"), "no-store");
      const demo = await res.text();
      assert.doesNotMatch(demo, /data-mode|simulation|simulated|preview-only/i);
      assert.match(demo, /src="\.\/app\.js"/);
      assert.match(demo, /id="model-picker-trigger"/);
      assert.match(demo, /id="model-picker-search"/);
      assert.match(demo, /id="demo-ttl-notice"/);
      assert.match(demo, /id="pair-approve-form"/);
      assert.match(demo, /No public inbound ports/);
    }
    for (const route of ["/protocol", "/protocol.html"]) {
      const res = await fetch(home.origin + route, { redirect: "manual" });
      assert.equal(res.status, 302);
      assert.equal(res.headers.get("location"), "https://minusxai.github.io/aslan/#how-it-works");
    }
    for (const filename of fs.readdirSync(publicDir)) {
      const res = await fetch(home.origin + "/" + filename);
      assert.equal(res.status, 200, filename);
      assert.equal(res.headers.get("cache-control"), "no-store", filename);
      await res.arrayBuffer();
    }

    // 2. Serves /.well-known/aslan.json with all 6 page tools and 1-hour demo TTL
    const wkRes = await fetch(`${home.origin}/.well-known/aslan.json`);
    assert.equal(wkRes.status, 200);
    const wk = (await wkRes.json()) as {
      protocolVersion: string;
      app: { id: string; origin: string };
      requestedCapabilities: { maxIsolationTier: string; tools: Array<{ name: string }> };
      maxSessionTtlSeconds?: number;
    };
    assert.equal(wk.protocolVersion, "0.1");
    assert.equal(wk.app.id, "aslan-home");
    assert.equal(wk.app.origin, home.origin);
    assert.equal(wk.requestedCapabilities.maxIsolationTier, "controls_host");
    assert.equal(wk.requestedCapabilities.tools.length, 6);
    assert.equal(wk.maxSessionTtlSeconds, 3600);

    // 3. Serves /api/state
    const stateRes = await fetch(`${home.origin}/api/state`);
    assert.equal(stateRes.status, 200);
    const state = (await stateRes.json()) as {
      origin: string;
      connectionTtlMs: number | null;
      maxSessionTtlSeconds: number | null;
      page: { theme: string; revision: number };
      connections: unknown[];
      pendingPairings: unknown[];
      threads: unknown[];
      wireLog: unknown[];
      tools: unknown[];
    };
    assert.equal(state.origin, home.origin);
    assert.equal(state.connectionTtlMs, 3600_000);
    assert.equal(state.maxSessionTtlSeconds, 3600);
    assert.equal(state.page.theme, "slate");
    assert.equal(state.tools.length, 6);
    assert.ok(Array.isArray(state.wireLog) && state.wireLog.length >= 1);

    // 4. Pairing start + /api/pair/approve + /aslan/pair/poll + revoke
    const { publicKey } = crypto.generateKeyPairSync("ed25519");
    const rawPub = publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("base64");

    const pairStartRes = await fetch(`${home.origin}/aslan/pair/start`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        bridgeName: "Test Studio Mac",
        platform: "macos",
        publicKey: rawPub,
        providers: [
          {
            id: "ollama",
            driver: "ollama",
            displayName: "Ollama",
            isolationTier: "tools_only",
            models: [{ id: "qwen2.5-coder", label: "Qwen 2.5 Coder" }],
          },
          {
            id: "t3-antigravity",
            driver: "t3",
            displayName: "T3 · Antigravity",
            isolationTier: "controls_host",
            models: [{ id: "gemini-neon-high", label: "Gemini Neon (High)" }],
          },
        ],
      }),
    });
    assert.equal(pairStartRes.status, 200);
    const started = (await pairStartRes.json()) as { deviceCode: string; userCode: string };
    assert.ok(started.userCode);

    // /api/state must NEVER leak plaintext userCode (anti-phishing) in pendingPairings or wireLog
    const pendingStateText = await (await fetch(`${home.origin}/api/state`)).text();
    assert.equal(
      pendingStateText.includes(started.userCode),
      false,
      "/api/state must not leak plaintext userCode",
    );
    const pendingState = JSON.parse(pendingStateText) as {
      pendingPairings: Array<{ bridgeName: string; platform: string; userCode?: string }>;
    };
    assert.equal(pendingState.pendingPairings.length, 1);
    assert.equal(pendingState.pendingPairings[0]!.bridgeName, "Test Studio Mac");
    assert.notEqual(pendingState.pendingPairings[0]!.userCode, started.userCode);

    // Wrong code returns 400
    const badApprove = await fetch(`${home.origin}/api/pair/approve`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ userCode: "WRONG-CODE", accountSubject: "alice@example.com" }),
    });
    assert.equal(badApprove.status, 400);

    // Correct code approves pairing
    const approveRes = await fetch(`${home.origin}/api/pair/approve`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ userCode: started.userCode, accountSubject: "alice@example.com" }),
    });
    assert.equal(approveRes.status, 200);
    const approved = (await approveRes.json()) as {
      ok: boolean;
      connection: { connectionId: string; bridgeName: string; accountSubject: string; expiresAt?: number };
    };
    assert.equal(approved.ok, true);
    assert.equal(approved.connection.bridgeName, "Test Studio Mac");
    assert.equal(approved.connection.accountSubject, "alice@example.com");
    assert.equal(typeof approved.connection.expiresAt, "number");
    assert.ok(approved.connection.expiresAt! > Date.now());

    // Bridge poll redeems approval and includes expiresAt
    const pollRes = await fetch(`${home.origin}/aslan/pair/poll`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ deviceCode: started.deviceCode }),
    });
    assert.equal(pollRes.status, 200);
    const polled = (await pollRes.json()) as { status: string; connectionId: string; expiresAt?: number };
    assert.equal(polled.status, "approved");
    assert.equal(polled.connectionId, approved.connection.connectionId);
    assert.equal(polled.expiresAt, approved.connection.expiresAt);

    // Unilateral revoke via POST /api/connections/revoke
    const revokeRes = await fetch(`${home.origin}/api/connections/revoke`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ connectionId: polled.connectionId }),
    });
    assert.equal(revokeRes.status, 200);
    const revokeBody = (await revokeRes.json()) as { ok: boolean; connectionId: string; reason: string };
    assert.equal(revokeBody.ok, true);
    assert.equal(revokeBody.connectionId, polled.connectionId);
    assert.equal(revokeBody.reason, "connection_revoked");

    // 5. SSE stream receives page.updated when page mutates and resets
    const sseController = new AbortController();
    const sseRes = await fetch(`${home.origin}/api/events`, { signal: sseController.signal });
    assert.equal(sseRes.status, 200);
    assert.match(sseRes.headers.get("content-type") ?? "", /text\/event-stream/);
    const reader = sseRes.body!.getReader();
    const decoder = new TextDecoder();

    // Read initial connected comment, then mutate page and verify SSE event
    await reader.read();
    home.pageState.setTheme({ theme: "forest" });

    let chunkText = "";
    while (!chunkText.includes("event: page.updated")) {
      const { value, done } = await reader.read();
      if (done) break;
      chunkText += decoder.decode(value, { stream: true });
    }
    assert.match(chunkText, /event: page\.updated/);
    assert.match(chunkText, /"theme":"forest"/);
    sseController.abort();

    // Reset via HTTP API
    const resetRes = await fetch(`${home.origin}/api/page/reset`, { method: "POST" });
    assert.equal(resetRes.status, 200);
    const resetBody = (await resetRes.json()) as { ok: boolean; page: { theme: string } };
    assert.equal(resetBody.ok, true);
    assert.equal(resetBody.page.theme, "slate");
  } finally {
    await home.close();
    fs.rmSync(stateFile, { force: true });
  }
});

test("ASLAN_DEMO_TTL_MS overrides default 1-hour demo TTL", async () => {
  const prevEnv = process.env.ASLAN_DEMO_TTL_MS;
  process.env.ASLAN_DEMO_TTL_MS = "120000";
  const stateFile = tempStateFile("ttl-env");
  const home = await startHomeServer({ port: 0, stateFile });
  try {
    const wk = (await (await fetch(`${home.origin}/.well-known/aslan.json`)).json()) as {
      maxSessionTtlSeconds?: number;
    };
    assert.equal(wk.maxSessionTtlSeconds, 120);
  } finally {
    if (prevEnv === undefined) delete process.env.ASLAN_DEMO_TTL_MS;
    else process.env.ASLAN_DEMO_TTL_MS = prevEnv;
    await home.close();
    fs.rmSync(stateFile, { force: true });
  }
});

test("startHomeServer refuses non-loopback host without ASLAN_ALLOW_PUBLIC_DEMO=1", async () => {
  const prevAllow = process.env.ASLAN_ALLOW_PUBLIC_DEMO;
  delete process.env.ASLAN_ALLOW_PUBLIC_DEMO;
  const stateFile = tempStateFile("non-loopback");
  try {
    await assert.rejects(
      () => startHomeServer({ host: "0.0.0.0", port: 0, stateFile }),
      /single-user local loopback demo.*ASLAN_ALLOW_PUBLIC_DEMO=1/i,
    );
  } finally {
    if (prevAllow !== undefined) process.env.ASLAN_ALLOW_PUBLIC_DEMO = prevAllow;
    fs.rmSync(stateFile, { force: true });
  }
});

test("POST /api/* rejects foreign Origin headers (CSRF), allows same-origin and loopback alias, and defaults accountSubject to local-demo@aslan", async () => {
  const stateFile = tempStateFile("csrf-and-pairing");
  const home = await startHomeServer({ port: 0, stateFile });

  try {
    // 1. Foreign Origin on POST /api/* -> 403
    const evilReset = await fetch(`${home.origin}/api/page/reset`, {
      method: "POST",
      headers: { Origin: "https://evil.example" },
    });
    assert.equal(evilReset.status, 403);
    const evilBody = (await evilReset.json()) as { ok: boolean; error: string };
    assert.equal(evilBody.ok, false);
    assert.equal(evilBody.error, "forbidden_origin");

    // 2. Mismatched loopback port -> 403
    const wrongPort = await fetch(`${home.origin}/api/page/reset`, {
      method: "POST",
      headers: { Origin: `http://localhost:${home.port + 1}` },
    });
    assert.equal(wrongPort.status, 403);

    // 3. "null" Origin -> 403
    const nullOrigin = await fetch(`${home.origin}/api/page/reset`, {
      method: "POST",
      headers: { Origin: "null" },
    });
    assert.equal(nullOrigin.status, 403);

    // 4. Exact server Origin -> 200
    const sameOrigin = await fetch(`${home.origin}/api/page/reset`, {
      method: "POST",
      headers: { Origin: home.origin },
    });
    assert.equal(sameOrigin.status, 200);

    // 5. Loopback alias on same port (localhost <-> 127.0.0.1) -> 200
    const loopbackAlias = await fetch(`${home.origin}/api/page/reset`, {
      method: "POST",
      headers: { Origin: `http://localhost:${home.port}` },
    });
    assert.equal(loopbackAlias.status, 200);

    // 6. Pairing HTML omits raw accountSubject input, shows 6-char placeholder, and leads with Playground before cards
    const html = await (await fetch(`${home.origin}/pair`)).text();
    assert.equal(/input-account-subject|name="accountSubject"/i.test(html), false);
    assert.match(html, /placeholder="K7M-9P2"/);
    assert.ok(
      html.indexOf('id="playground-section"') < html.indexOf('id="cards-grid"'),
      "Playground must appear before technical feature cards",
    );
    assert.ok(
      html.indexOf('id="playground-section"') < html.indexOf('id="widgets-grid"'),
      "Playground must appear before isolation widgets",
    );

    // 7. POST /api/pair/approve without accountSubject defaults server-side to "local-demo@aslan"
    const { publicKey } = crypto.generateKeyPairSync("ed25519");
    const rawPub = publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("base64");
    const started = (await (
      await fetch(`${home.origin}/aslan/pair/start`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          bridgeName: "Default Subject Mac",
          platform: "macos",
          publicKey: rawPub,
          providers: [],
        }),
      })
    ).json()) as { userCode: string };

    const approveRes = await fetch(`${home.origin}/api/pair/approve`, {
      method: "POST",
      headers: { "content-type": "application/json", Origin: home.origin },
      body: JSON.stringify({ userCode: started.userCode }),
    });
    assert.equal(approveRes.status, 200);
    const approved = (await approveRes.json()) as {
      ok: boolean;
      connection: { accountSubject: string };
    };
    assert.equal(approved.ok, true);
    assert.equal(approved.connection.accountSubject, "local-demo@aslan");
  } finally {
    await home.close();
    fs.rmSync(stateFile, { force: true });
  }
});

const publicDir = path.resolve(import.meta.dirname, "../public");

test("Live demo uses local assets and safe DOM updates", () => {
  const read = (file: string) => fs.readFileSync(path.join(publicDir, file), "utf8");
  assert.ok(!fs.existsSync(path.join(publicDir, "preview.js")));
  for (const file of fs.readdirSync(publicDir)) {
    if (file.endsWith(".js")) {
      assert.doesNotMatch(read(file), /\b(innerHTML|outerHTML|insertAdjacentHTML)\b/i, file);
    }
    if (!file.endsWith(".html")) continue;
    for (const [, url] of read(file).matchAll(/(?:href|src)="([^"]+)"/g)) {
      if (url!.startsWith("https://") || url!.startsWith("data:image/")) continue;
      assert.match(url!, /^(\.\/|#)/, file);
      const [target, fragment] = url!.split("#");
      const dest = read(target === "./" ? "demo.html" : target || file);
      if (fragment) assert.ok(dest.includes(`id="${fragment}"`), url);
    }
  }
});

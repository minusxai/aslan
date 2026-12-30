# Aslan

[Interactive guide](https://minusxai.github.io/aslan/) · [Quick start](#quick-start) · [MIT license](LICENSE)

**Bring your local AI agents, models, and threads to any web app or browser tab — with locally enforced policies backed by a formally verified authorization kernel.**

> **Formal Verification Scope:** A formally verified authorization kernel, with runtime enforcement and adapter isolation tested separately.

Aslan is an open protocol and single monorepo containing:
- **`aslan` CLI & Daemon (`packages/core/`)** — lightweight Rust daemon, modular provider adapters, unified JSON-RPC 2.0 engine, `aslan --web` Control Panel, and Chrome Native Messaging host.
- **Lean 4–verified `policy-kernel` (`packages/core/policy-kernel/`, `packages/proofs/`)** — zero-dependency Rust authorization kernel translated via Charon + Aeneas with 13 machine-checked theorems (`authorize_allowed_iff`, `Permit` soundness, capability monotonicity, revocation/generation fencing, default-deny existing threads, and terminal turn absorption).
- **Consumer SDK (`packages/consumer/`)** — `@aslan/consumer`, a drop-in TypeScript connector for any remote web app.
- **[Interactive guide](https://minusxai.github.io/aslan/)** — published from `docs/` on GitHub Pages.
- **Live playground** — `aslan --demo` serves the bundled `apps/home/` app and consumer SDK on loopback.
- **Browser Companion (`apps/extension/`)** — generic MV3 Chrome extension that connects as a first-party Aslan Consumer over standard JSON-RPC 2.0 (`ws://127.0.0.1:<port>/aslan/ws`), adding generic `chrome.userScripts` and `localPipe` loopback audio/data streaming on top.

## Architecture

```text
Your Machine (aslan Rust daemon)
 ├── policy-kernel (Rust → Charon + Aeneas → Lean 4 machine-checked proofs)
 ├── rpc/ (ONE unified JSON-RPC 2.0 protocol engine — every action requires a verified Permit)
 ├── adapters/ (Codex, Claude Code, Antigravity `agy`, Pi, Ollama / OpenAI-HTTP, optional T3 Code)
 ├── Outbound WSS (Ed25519 challenge-response, unilateral revocation & optional consumer TTL, zero inbound ports)
 │      └── Any Remote Web Consumer (`@aslan/consumer` — e.g. `apps/home`, 1h demo TTL)
 └── Loopback Control Panel (`aslan --web`, HttpOnly cookie + `/aslan/ws`)
        └── Generic Chrome Extension (`apps/extension`) — standard Aslan WS consumer + `browser_*` tools + `userScripts` + `localPipe`
```

See [spec/PROTOCOL.md](spec/PROTOCOL.md) for the complete v0.1 wire protocol specification, JSON-RPC error codes, and formal verification boundary.

## Platform & Feature Support Matrix

| Feature | macOS (Apple Silicon & Intel) | Linux (`ubuntu-latest` CI) | Windows |
|---|---|---|---|
| **Rust CLI & Daemon Build (`aslan`)** | Supported & tested | Supported & tested in CI | Planned (v0.2 — current platform layer uses Unix `flock`/`pgid` and `/bin/sh`) |
| **Daemon & Outbound WSS** | Supported & tested | Supported & verified in CI (cross-language E2E) | Planned (v0.2) |
| **Local Providers (`codex`, `claude`, `ollama`, `openai-http`, `pi`, `agy`, `t3`)** | Supported (Ollama / OpenAI-HTTP `tools_only`; CLI harnesses when installed) | Supported (Ollama / OpenAI-HTTP `tools_only`; CLI harnesses when installed) | Planned (v0.2) |
| **Chrome Extension (`apps/extension` + Native Messaging)** | Supported (unpacked + `aslan ext install-host`) | Supported (unpacked + `aslan ext install-host`) | Planned (v0.2) |
| **OS User Service (`aslan service install`)** | Supported (`launchd` LaunchAgent) | Supported (`systemd --user`) | Planned (v0.2) |

## Quick Start

### 1. Install the CLI from source

On macOS or Linux, install Rust, Node.js 22+ and pnpm. Then run

```bash
git clone https://github.com/minusxai/aslan.git
cd aslan
pnpm install --frozen-lockfile
cargo install --locked --path packages/core/aslan-cli
```

### 2. Open the playground

```bash
aslan --demo
```

Leave this terminal open. The CLI opens http://127.0.0.1:4310/demo in your browser.
The single-user demo requires Node.js 22+ on your PATH. All other demo dependencies are bundled.
Pairings expire after one hour by default. Press Ctrl+C to stop the server.

### 3. Connect in a second terminal
```bash
# Discover installed local providers (Codex, Claude Code, Ollama, Pi, T3)
aslan init

# Pair with the local playground (defaults to safe `tools_only` providers)
aslan add http://127.0.0.1:4310

# Start the daemon + local Control Panel (http://127.0.0.1:4311)
aslan --web
```

### 4. Set Up the Chrome Extension Locally (`apps/extension`)
Since the extension is not yet published on the Chrome Web Store, load it unpacked in 60 seconds — see [apps/extension/README.md](apps/extension/README.md) for full setup and example prompts:

```bash
# 1. Start `aslan --web` (above)
# 2. Load `apps/extension/` unpacked at chrome://extensions (Developer mode + Allow User Scripts)
# 3. Register Chrome Native Messaging once for zero-click auto-connect:
aslan ext install-host --ext-id <your-extension-id>

# 4. (Optional) Explicitly expose an existing local thread (default-deny):
aslan ext threads
aslan ext allow-thread <thread-id>
```

### 5. Run Full Verification
```bash
# Rust tests + Charon/Aeneas drift check + Lean 4 proofs & strict axiom audit +
# TS consumer/home tests + Chrome extension checks + cross-language Rust CLI <-> TS Consumer E2E:
bash packages/scripts/verify.sh --check
```

## Monorepo Layout

| Path | What it is |
|---|---|
| `spec/PROTOCOL.md` | Complete Aslan v0.1 wire protocol specification & formal proof boundary |
| `packages/core/policy-kernel/` | Pure zero-dep Rust authorization & `Permit` kernel (verified in Lean 4) |
| `packages/core/aslan-protocol/` | Shared JSON-RPC 2.0 wire types, error codes, and validation |
| `packages/core/aslan-cli/` | Modular `aslan` CLI & daemon (`adapters/`, `rpc/`, `daemon/`, `control/`, `pairing/`, `store/`, `platform/`) |
| `packages/proofs/` | Lean 4 Lake project (`PolicyKernel.lean` + 13 theorems in `PolicyProofs.lean` + `scripts/audit_axioms.py`) |
| `packages/consumer/` | `@aslan/consumer` — drop-in TypeScript connector for any web app |
| `apps/home/` | Live demo, pairing UI and page tools bundled into the CLI |
| `docs/` | Static guide and interactive walkthrough |
| `apps/extension/` | Generic MV3 Chrome extension speaking standard Aslan JSON-RPC 2.0 over `/aslan/ws`, plus `userScripts` & `localPipe` |
| `packages/scripts/verify.sh` | Repeatable local CI check (Rust + Charon/Aeneas + Lean 4 + TypeScript + Chrome ext + cross-language E2E) |
| `packages/scripts/e2e-cli-consumer.mjs` | Cross-language E2E test exercising the real `aslan` Rust binary against `@aslan/consumer` |
| `.github/workflows/ci.yml` | GitHub Actions CI (macOS + Linux Rust builds/tests, clean Home startup, TS + extension tests, cross-language E2E, Lean 4 proofs & axiom audit) |

## License

[MIT](LICENSE)

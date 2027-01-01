# Aslan

[Interactive guide](https://minusxai.github.io/aslan/) · [Quick start](#quick-start) · [MIT license](LICENSE)

**Bring your local AI agents, models, and threads to any web app or browser tab — with locally enforced policies backed by a formally verified authorization kernel.**

> **Formal Verification Scope:** A formally verified authorization kernel, with runtime enforcement and adapter isolation tested separately.

Aslan is an open protocol and single monorepo containing:
- **`aslan` CLI & Daemon (`packages/core/`)** — lightweight Rust daemon, modular provider adapters, unified JSON-RPC 2.0 engine, `aslan --web` Control Panel, and Chrome Native Messaging host.
- **Lean 4–verified `policy-kernel` (`packages/core/policy-kernel/`, `packages/proofs/`)** — zero-dependency Rust authorization kernel translated via Charon + Aeneas with 13 machine-checked theorems (`authorize_allowed_iff`, `Permit` soundness, capability monotonicity, revocation/generation fencing, default-deny existing threads, and terminal turn absorption).
- **Consumer SDK (`packages/consumer/`)** — `@aslan/consumer`, a drop-in TypeScript connector for any remote web app.
- **[Interactive guide](https://minusxai.github.io/aslan/)** — published from `docs/` on GitHub Pages.
- **Notes example** — `aslan --demo` serves the bundled [Node example](docs/notes.mjs) and consumer SDK on loopback.
- **Browser Companion (`apps/extension/`)** — generic MV3 Chrome extension that connects as a first-party Aslan Consumer over standard JSON-RPC 2.0 (`ws://127.0.0.1:<port>/aslan/ws`), adding generic `chrome.userScripts` and `localPipe` loopback audio/data streaming on top.

## Architecture

```text
Your Machine (aslan Rust daemon)
 ├── policy-kernel (Rust → Charon + Aeneas → Lean 4 machine-checked proofs)
 ├── rpc/ (ONE unified JSON-RPC 2.0 protocol engine — every action requires a verified Permit)
 ├── adapters/ (Codex, Claude Code, Antigravity `agy`, Pi, Ollama / OpenAI-HTTP, optional T3 Code)
 ├── Outbound WSS (Ed25519 challenge-response, unilateral revocation & optional consumer TTL, zero inbound ports)
 │      └── Any Remote Web Consumer (`@aslan/consumer` — e.g. `docs/notes.mjs`, 1h demo TTL)
 └── Loopback Control Panel (`aslan --web`, HttpOnly cookie + `/aslan/ws`)
        └── Generic Chrome Extension (`apps/extension`) — standard Aslan WS consumer + `browser_*` tools + `userScripts` + `localPipe`
```

See [spec/PROTOCOL.md](spec/PROTOCOL.md) for the complete v0.1 wire protocol specification, JSON-RPC error codes, and formal verification boundary.

## Continue an existing conversation in Chrome

Open **Chats for Chrome** in the control panel and choose **Share existing chat**. Select the conversation to share. In Chrome, open **Chat** and send a message to continue it. The harness uses its saved context. Aslan does not import the full transcript into the popup.

Aslan looks for Codex sessions in the active account, Claude Code project sessions, Pi session files, Antigravity conversations through `agy`, and T3 Code threads through the running app. Install the matching CLI to send messages. On macOS, Aslan also checks for the Codex CLI bundled inside Codex.app or ChatGPT.app. Claude Desktop users need the [Claude Code CLI](https://code.claude.com/docs/en/setup) and `claude auth login`. Cloud chat history is outside this integration. Ollama and OpenAI-compatible endpoints have no native thread listing here.

Sharing a model does not share past chats. An explicit thread grant lets Chrome send messages in that session, which may have access to local files or commands. Choose **Revoke** to stop future access. From the terminal, use `aslan ext threads`, then `aslan ext allow-thread <full-id>` or `aslan ext disallow-thread <full-id>`. Keep the harness prefix in the ID.

## Platform & Feature Support Matrix

| Feature | macOS (Apple Silicon & Intel) | Linux (`ubuntu-latest` CI) | Windows |
|---|---|---|---|
| **Rust CLI & Daemon Build (`aslan`)** | Supported & tested | Supported & tested in CI | Windows x64 (`aslan.exe`) |
| **Daemon & Outbound WSS** | Supported & tested | Supported & verified in CI (cross-language E2E) | Supported |
| **Local Providers (`codex`, `claude`, `ollama`, `openai-http`, `pi`, `agy`, `t3`)** | Supported (Ollama / OpenAI-HTTP `tools_only`; CLI harnesses when installed) | Supported (Ollama / OpenAI-HTTP `tools_only`; CLI harnesses when installed) | Requires the corresponding Windows CLI or local service |
| **Chrome Extension (`apps/extension` + Native Messaging)** | Supported (unpacked + `aslan ext install-host`) | Supported (unpacked + `aslan ext install-host`) | Unpacked extension or optional per-user native messaging host |
| **OS User Service (`aslan service install`)** | Supported (`launchd` LaunchAgent) | Supported (`systemd --user`) | Per-user Startup folder at sign-in |

## Quick Start

### 1. Add Aslan to Chrome

[Download the Chrome extension](https://github.com/minusxai/aslan/releases/download/v0.1.8/aslan-chrome.zip) and extract it to a folder you can keep. In `chrome://extensions`, enable **Developer mode**, click **Load unpacked** and select the folder containing `manifest.json`. Leave the folder in place.

### 2. Install Aslan

The installer starts Aslan at sign-in and opens the control panel. Use the same Chrome profile where you loaded the extension.

On macOS or Linux (x86-64 or ARM64), run

```sh
curl -fsSL https://minusxai.github.io/aslan/install.sh | sh
```

[Inspect the installer](docs/install.sh) or [download a release](https://github.com/minusxai/aslan/releases/latest).
The CLI goes in `~/.local/bin`. Follow the printed PATH instructions if needed.

On 64-bit Intel or AMD Windows PCs, open PowerShell and run

```powershell
irm https://minusxai.github.io/aslan/install.ps1 | iex
```

The [PowerShell installer](docs/install.ps1) puts Aslan in your home folder. For other commands below,
replace `aslan` with `& "$HOME\Aslan\aslan.exe"`.

### Install from source

Install Git, Rust, Node.js 22+ and pnpm. On Windows, use PowerShell with the Visual Studio C++ build tools installed. Then run

```bash
git clone https://github.com/minusxai/aslan.git
cd aslan
pnpm install --frozen-lockfile
cargo install --locked --path packages/core/aslan-cli
aslan service install
```

If you skipped the Chrome download, load `apps/extension` from the checkout using **Load unpacked**.

### 3. Connect Chrome

Click **Connect Chrome** on the local Aslan page, then **Connect** in the extension popup. If the page opened in a different browser, expand **Troubleshooting** and use **Copy Chrome link**. Paste it in the extension and click **Connect**. The private link works once for five minutes. Chrome exchanges it for a revocable credential. All paired browsers share the Browser Companion permissions.

Use `aslan service open` to reopen the panel and `aslan service uninstall` to turn off startup. Linux needs a systemd user session for automatic startup. Without one, run `aslan --web` and leave Terminal open.

Upgrading from 0.1.6? Stop the previous service, install the new extension and pair again. The new extension uses a stable ID. Remove the old copy from Chrome after checking the new connection. Re-register the optional native helper with the new extension ID if you use it.

In **Chats for Chrome**, choose **New chat**, pick your AI and click **Create and share**. You can also share an existing conversation. Chrome can only use chats shared in the control panel. If you used Chrome before 0.1.8, share any previous Chrome chats you want to keep using. See the [Chrome setup guide](https://minusxai.github.io/aslan/#quick-start).

### 4. Optional website integration example

Run `aslan init` and look for a ready provider. Run `aslan --demo` and leave that terminal open.
The CLI opens http://127.0.0.1:4310/demo. The single-user demo needs Node.js 22+ on PATH.
All other demo dependencies are bundled. Pairings expire after one hour by default.

In a second terminal, run `aslan add http://127.0.0.1:4310`. Choose a provider and model.
Enter the code in Notes, click **Approve Bridge** and confirm in the terminal.
Run `aslan --web` if the bridge is stopped. Wait for **Ready to chat** and ask the agent to
switch to a forest theme. Press Ctrl+C in the first terminal to stop the demo.

See the [illustrated walkthrough](https://minusxai.github.io/aslan/#websites)
or run `aslan --help` for the [CLI reference](docs/cli.txt).

### 4. Run Full Verification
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
| `docs/notes.mjs` | Single-file pairing, chat and theme tool example bundled into the CLI |
| `docs/` | Static guide and interactive walkthrough |
| `apps/extension/` | Generic MV3 Chrome extension speaking standard Aslan JSON-RPC 2.0 over `/aslan/ws`, plus `userScripts` & `localPipe` |
| `packages/scripts/verify.sh` | Repeatable local CI check (Rust + Charon/Aeneas + Lean 4 + TypeScript + Chrome ext + cross-language E2E) |
| `packages/scripts/e2e-cli-consumer.mjs` | Cross-language E2E test exercising the real `aslan` Rust binary against `@aslan/consumer` |
| `.github/workflows/ci.yml` | GitHub Actions CI (macOS, Linux and Windows Rust builds/tests, clean Home startup, TS + extension tests, cross-language E2E, Lean 4 proofs & axiom audit) |

## License

[MIT](LICENSE)

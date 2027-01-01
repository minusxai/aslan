# Aslan Chrome Extension

First-party browser companion for [Aslan](../../README.md) (Manifest V3, zero build step, unpacked-ready).

Speaks the standard **Aslan JSON-RPC 2.0 WebSocket protocol** (`ws://127.0.0.1:<port>/aslan/ws`), governed by Aslan's policy kernel. Message chats shared from the control panel with live streaming replies, run approved user scripts (including optional built-in tab watchers for Slack, WhatsApp Web, and Google Meet captions) on permitted sites, and stream tab audio to loopback tools.

Read the [extension privacy notice](../../docs/privacy.html). Your local agent may send messages, page text and tool results to a cloud model. Use **Permissions** to allow or remove access to an HTTPS host or the list of open tabs. The extension has access to HTTP loopback by default.

## Install Unpacked in Chrome

1. [Download Aslan for Chrome](https://github.com/minusxai/aslan/releases/download/v0.1.8/aslan-chrome.zip) and extract the ZIP into a folder you can keep.
2. Open `chrome://extensions`, enable **Developer mode** and click **Load unpacked**. Select the extracted folder or `apps/extension` in a source checkout. The manifest public key sets the extension ID to `eokfaljfljfblmhdjnoonhfcjnfhknlh`.
3. Follow the [installation guide](https://minusxai.github.io/aslan/#quick-start) to start Aslan. For source builds, run `aslan service install`. Use `aslan service open` to reopen the control panel or `aslan service uninstall` to disable startup.
4. In the local control panel (`http://127.0.0.1:<port>/`), Aslan detects the extension automatically over `externally_connectable` (`http://127.0.0.1/*` only). Click **Connect Chrome** to open the Aslan confirmation popup (or a fallback extension window), verify the local loopback origin, and click **Connect** (or **Cancel**).
5. **Manual fallback:** In the control panel, open **Troubleshooting** and click **Copy Chrome link** (single-use, valid for 5 minutes), then open the Aslan extension popup on any page, paste the copied Chrome pairing link and click **Connect**.

Both one-click confirmation and manual pairing exchange the one-time `pair_` link over loopback (`POST /api/ext/pair`, no redirects) for a Chrome-scoped `chrome_` credential. The one-time `pair_` token is kept only in memory until you click **Connect** or **Cancel** (never persisted to storage or URLs), and only top-level `http://127.0.0.1` control panel pages at `/` with a same-origin link are accepted; existing connections are never silently overwritten. Old control panel tokens are rejected, and any legacy unprefixed token from an earlier version is cleared automatically on upgrade so you can reconnect with **Connect Chrome** or **Copy Chrome link**. Clicking **Revoke access** revokes the `chrome_` credential (`POST /api/ext/disconnect`, best-effort if offline) and clears local extension state.

For optional automatic connection, copy the extension ID from Chrome, run
`aslan ext install-host --ext-id <extension-id>` and reload the extension. Native Messaging supplies a `chrome_` credential directly without manual pairing.

## Built-in Tab Recipes (Slack, WhatsApp Web, Google Meet)

When the popup is **connected** and your active tab is on a supported site, Aslan displays a one-click watcher bar at the top of the popup. Built-in recipes reuse the standard `USER_SCRIPT` approval, Chrome per-site host permission, and **Activity** queue machinery (defined in `lib/recipes.js`).

| Site | Supported origin | Trigger | Narrow captured fields |
| --- | --- | --- | --- |
| **Slack** | `https://app.slack.com/*` | New visible `@aslan` mention in the open channel/DM/thread pane | `channel`, `sender`, `text` (capped at 500 chars), `timestamp` |
| **WhatsApp Web** | `https://web.whatsapp.com/*` | New visible `@aslan` mention in the currently open chat (`#main` only) | `chat`, `sender`, `text` (capped at 500 chars), `timestamp` |
| **Google Meet** | `https://meet.google.com/*` | Spoken `Aslan` appearing in live on-screen captions (CC) | `meeting`, `speaker`, `text` (focused snippet, capped at 500 chars) |

### How to use a built-in recipe
1. Enable **Allow User Scripts** in Chrome (`chrome://extensions` → **Details** on **Aslan**).
2. Open a supported tab (`app.slack.com`, `web.whatsapp.com`, or a `meet.google.com` call with **Captions (CC)** turned on).
3. Open the Aslan popup, make sure you are connected, and select a shared chat in the **Chat** tab.
4. Click **Watch tab** in the recipe bar at the top of the popup and approve Chrome’s single-origin site permission prompt when asked.
5. When a matching mention or caption arrives, Aslan deduplicates it and queues a pending event in the **Activity** tab (and updates the extension badge). Review the narrow JSON payload and click **Approve & Send** to have your selected chat draft a reply **inside Aslan only**.
6. Click **Stop** in the recipe bar at any time to disconnect the observer immediately (no tab reload needed) and disable the watcher.

### Privacy & safety boundaries
- **Active watched tab only:** Other tabs on the same site are not watched unless you explicitly click **Watch tab** on them, and background notifications from unwatched tabs are rejected.
- **No external auto-send:** Recipes are strictly read-only on the page and never type into or submit Slack, WhatsApp, or Meet composers. Drafts stay inside Aslan.
- **No microphone or audio capture:** Google Meet watching reads visible live caption DOM nodes only; it never requests microphone access, `getUserMedia`, `SpeechRecognition`, or `tabCapture`.
- **Narrow visible content & no background exfiltration:** Sidebar chat lists (such as WhatsApp’s `#pane-side` and Slack’s channel sidebar), hidden elements, composers, and quoted-message previews are excluded. Existing visible history at startup and during channel/chat switches is baselined so old mentions do not replay.
- **Standard permissions & revocability:** Each recipe requests only its exact HTTPS origin (`https://app.slack.com/*`, `https://web.whatsapp.com/*`, or `https://meet.google.com/*`) and stores a SHA-256 script approval via `approveScript`. Closing the tab, navigating to another origin, removing site access in **Permissions**, disabling/deleting the script in **Activity → Scripts**, or clicking **Revoke access** stops watching automatically.

### Known limitations
- **DOM-dependent:** Recipes rely on Slack, WhatsApp Web, and Google Meet web DOM structures (`data-qa`, `data-id`, `data-pre-plain-text`, and ARIA caption regions). Major upstream web UI rewrites may require updating selectors in `lib/recipes.js`.
- **Google Meet requires Live Captions (CC) enabled:** If captions are off or unavailable for a call, no caption events are detected. Because live captions stream incrementally, the watcher waits ~1.4 seconds for an utterance to settle before emitting.
- **Slack host scope:** Only `https://app.slack.com/*` is matched (not legacy workspace subdomains unless redirected to `app.slack.com`).
- **One target per watched tab.** Each recipe saves a separate record per thread so starting a second tab leaves earlier mentions in their original thread. To change target threads while watching, click **Stop**, select the new thread, and click **Watch tab**.
- **Per-event approval by default:** Built-in recipes default to `autoSend: false` so every captured snippet is reviewed in **Activity** before being sent to your local/cloud model. You can opt into automatic drafting to the Aslan thread by reviewing and enabling **Auto-send** on the script in **Activity → Scripts** (external sites are still never auto-sent).

## Three Workflows You Can Try Right Away

### 1. Summarize or ask questions about the current page
1. Open any article, documentation page, or pull request in Chrome.
2. In the control panel, open **Chats for Chrome** and choose **New chat**.
3. Pick an allowed provider and model, optionally add a title (for example, `Page summary`), and click **Create and share**. Open **Chat** in the Chrome extension.
   On supported providers, **Start folder** accepts an existing absolute path or a path like `~/Projects/my-app`. Choose a trusted project. The harness may load its settings. The folder applies to subsequent turns in this thread and leaves file permissions unchanged.
4. Click **+ Page URL** in the composer, add a prompt such as:
   > Summarize the key takeaways from this page in 5 bullet points and list any open questions.
5. Press **⌘/Ctrl+Enter** (or click **Send**) and watch the reply stream live into the popup.

### 2. Watch any page for updates with a generic user script
Enable **Allow User Scripts** under Aslan’s **Details** in Chrome for this workflow only. Chat and **+ Page URL** work without it.

1. Open **Activity** and click **+ Script**.
2. Give it a name (for example, `Heading watcher`), click **+ Current tab** to add the site's URL match pattern, and choose a shared chat. **No chat (page only)** runs the script without sending events to an agent.
3. Paste a small generic watcher script:
   ```js
   let lastTitle = document.title;
   const observer = new MutationObserver(() => {
     if (document.title !== lastTitle) {
       lastTitle = document.title;
       aslan.buffer.push({ title: lastTitle, at: Date.now() }, 20);
       aslan.notify("title_changed", {
         title: lastTitle,
         recent: aslan.buffer.get(5),
       });
     }
   });
   observer.observe(document.documentElement, { subtree: true, childList: true });
   ```
4. Review the code, matches and destination, click **Approve & save**, then reload the page. When the page updates, Aslan queues a pending event in the **Activity** tab where you can inspect the JSON payload and click **Approve & Send** (or enable **Auto-send** on the script).

### 3. Stream tab audio & bidirectional messages to a local WebSocket (`localPipe`)
1. Run any local WebSocket server on loopback (for example, `ws://127.0.0.1:8765`) that accepts binary 16 kHz mono Int16 PCM audio frames and sends back JSON messages.
2. Open a web tab, click the Aslan popup → **Activity → Tab stream**, enter `ws://127.0.0.1:8765`, select **Stream tab audio**, and click **Start stream**.
3. The extension streams captured tab audio (while keeping the tab audible) directly to your loopback server — bypassing `aslan-cli` completely.
4. Any user script on that tab can listen to server messages and reply back:
   ```js
   // @runAt document_start
   const unsubscribe = localPipe.onMessage((data) => {
     console.log("[localPipe]", data);
   });
   localPipe.send({ type: "client_ready", href: location.href });
   ```

## Generic User Script API

### `aslan.*` (Agent Bridge)
- `aslan.scriptId` — string identifier of the running script.
- `aslan.notify(event, payload)` — sends a structured event to your local Aslan daemon (`POST /api/ext/notify`).
- `aslan.buffer.{push, get, clear}` — per-script rolling `sessionStorage` buffer (zero daemon cost).

### `localPipe.*` (Direct Tab ↔ `127.0.0.1` Loopback Pipe)
Streams user-approved tab audio (16 kHz mono Int16 PCM) directly to a loopback WebSocket (`ws://127.0.0.1:<port>`) and relays JSON/binary messages back to scripts on that tab (works in both `USER_SCRIPT` and `MAIN` worlds):
- `localPipe.onMessage(fn)` — subscribe to JSON or `{ type: "binary", dataBase64, byteLength }` messages from the local WebSocket (returns unsubscribe function).
- `localPipe.send(data)` — send JSON/text messages up to the local WebSocket (bypasses page CSP).
- `localPipe.status()` — inspect the current tab's pipe state.

### Script Injection Header Directives
Optional leading `// @directive` comments (any order at the top of a script):
- `// @runAt document_start | document_end | document_idle` (default: `document_idle`)
- `// @allFrames true` (also inject into iframes)
- `// @openTabs true` (also execute immediately on matching already-open tabs)

### Agent browser access

Open **Permissions**. Chrome’s **Allow User Scripts** and site permissions are still required.

- **Ask every time** is the default. Allow rules are paused.
- **Always allow on specific sites** skips review for matching domains. Enter a host and click **Allow**. Other sites still ask.
- **Always allow on all permitted sites** covers every host Chrome permits, including HTTP loopback. **Grant access to all HTTPS sites** requests broad Chrome access, including page reads. You can remove that permission separately.
- **Block** wins in every mode. Use `example.com` for the exact host and `*.example.com` for its subdomains. Rules cover all ports. A blocked target frame cancels the entire call.

All connected agents share these permissions. They can use signed-in accounts and transmit page data. The **AUTO** badge signals automatic approval. **Stop auto-approval** returns to manual review for future calls. It cannot interrupt already injected code. Disconnecting clears the domain rules. These settings govern `browser_run_script` only. Page reads, tab listing and saved script approvals remain separate.

### Generic Browser Tools (Zero-CDP `consumer.tool.call`)
When connected to `ws://127.0.0.1:<port>/aslan/ws`, the extension advertises three generic tools to authorized local providers, gated by the **Allow consumer tools** toggle in the Control Panel (`policy-kernel`):
- `browser_list_tabs` — with tab list permission, list open Chrome tabs (`tabId`, `windowId`, `active`, `title`, `url`, `status`) with optional `urlIncludes` filter.
- `browser_read_page` — on a permitted host, read a tab's title, URL, and visible text content (defaults to the active tab).
- `browser_run_script` — review the target and code, edit or reject it, or click **Run once** to run a JavaScript snippet inside a tab via `chrome.userScripts.execute` (`tabId`, optional `world: "USER_SCRIPT" | "MAIN"`, optional `allFrames: true`), blocking restricted internal browser URLs (`chrome://`, `chrome-extension://`, `about:`, etc.).

Scripts added or changed by the CLI need **Activity → Scripts → Review → Approve & save**. Reload tabs after disabling a script to stop already-running code.

Run `aslan ext add --help` from any terminal for a concise inline reference of the CLI flags, injected globals, directives, and browser tools.

## Requirements & Troubleshooting

- **Minimum tested Chrome version:** **Chrome 135+** is required for `chrome.userScripts.execute` (used by `browser_run_script`, and `// @openTabs true`).
- **Execution world support per API:**
  - `aslan.*` (`aslan.scriptId`, `aslan.notify`, `aslan.buffer`) is available in **`USER_SCRIPT`** world only, so page scripts never gain access to `chrome.runtime` messaging.
  - `localPipe.*` (`localPipe.onMessage`, `localPipe.send`, `localPipe.status`) works in **both `USER_SCRIPT` and `MAIN`** worlds. In `USER_SCRIPT` world it communicates directly with the background service worker; in `MAIN` world it routes through an auto-registered `USER_SCRIPT` relay bridge using DOM `CustomEvent` messages.
- **Trust boundary for `MAIN`-world `localPipe`:** Because `MAIN`-world scripts share the page's JavaScript context and `window` event bus, other scripts running on that page can observe or dispatch the DOM `CustomEvent` messages exchanged with the `localPipe` relay bridge. Prefer `USER_SCRIPT` world whenever direct page-JS access is not needed, and enable `MAIN`-world `localPipe` scripts only on pages you trust.
- **Troubleshooting Native Messaging auto-connect:**
  - Run `aslan ext install-host --ext-id <extension-id>` with the exact Extension ID shown on `chrome://extensions`, then click **Reload** on the extension card.
  - Ensure the Aslan service or `aslan --web` is running before opening the popup. Native Messaging returns a Chrome-scoped `chrome_` credential directly.
  - If you previously clicked **Revoke access** in the popup (or revoked the connection in the control panel), the extension intentionally remembers that choice and skips Native Messaging auto-reconnect until you click **Connect** with a fresh **Copy Chrome link** (single-use, valid for 5 minutes).
- **Troubleshooting "Allow User Scripts":**
  - Open `chrome://extensions` → **Details** on **Aslan** → enable **Allow User Scripts** (in newer Chrome releases, Developer Mode alone does not enable `chrome.userScripts`).
  - If scripts still report registration errors after toggling it on, reload the extension once and click the refresh (`↻`) icon in the popup.

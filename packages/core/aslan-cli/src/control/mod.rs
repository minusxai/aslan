//! Hardened loopback local Control Panel (`aslan --web`) and Local Companion
//! WebSocket endpoint (`ws://127.0.0.1:<port>/aslan/ws`).
//!
//! - Exchanges `/?token=...` once into an `HttpOnly; SameSite=Strict` cookie and redirects
//!   to `/` so the token never lingers in the URL bar or browser history.
//! - Upgrades `GET /aslan/ws` to a standard Aslan JSON-RPC 2.0 WebSocket session backed by
//!   the exact same `rpc::RpcEngine` and Lean 4–verified `policy-kernel` as remote consumers.
//! - Rejects any non-loopback `Host` or arbitrary web `Origin`, and blocks `chrome-extension://`
//!   origins from owner-only `/api/control/*` and `/api/consumers/*` endpoints.

use anyhow::Result;
use aslan_protocol::{rpc_error, IsolationTier, ToolSpec};
use futures_util::{SinkExt, StreamExt};
use policy_kernel::{socket_transition, SocketTransition};
use serde_json::{json, Value};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{mpsc, oneshot, watch};
use tokio_tungstenite::tungstenite::handshake::derive_accept_key;
use tokio_tungstenite::tungstenite::protocol::Role;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::WebSocketStream;

use crate::adapters::list_all_existing_threads;
use crate::daemon::DaemonRuntime;
use crate::pairing::{discover_consumer_well_known, format_human_duration};
use crate::platform::write_private_file;
use crate::rpc::{send_rpc_response, supports_starting_folder, RpcError, RpcSessionCtx};
use crate::store::{
    now_ms, StateStore, StoredExtEvent, StoredExtScript, StoredThread,
    LOCAL_COMPANION_CONNECTION_ID,
};

const CONTROL_PANEL_HTML: &str = include_str!("ui.html");
const COOKIE_NAME: &str = "aslan_ctl";

/// Starts the hardened loopback-only local Control Panel & `/aslan/ws` Local Companion server.
pub async fn start_control_panel(
    rt: Arc<DaemonRuntime>,
    store: StateStore,
    port: u16,
) -> Result<String> {
    let _ = store.ensure_local_companion_grant()?;
    let bind_addr = format!("127.0.0.1:{port}");
    let listener = TcpListener::bind(&bind_addr).await?;
    let actual_port = listener.local_addr()?.port();

    // Retire credentials previously shared with the extension and old host wrappers.
    let _ = std::fs::remove_file(store.home().join("control-token"));
    let token = uuid::Uuid::new_v4().simple().to_string();
    write_private_file(&store.home().join("panel-token"), format!("{token}\n").as_bytes())?;
    let url = format!("http://127.0.0.1:{actual_port}/?token={token}");
    let expected_host_ip = format!("127.0.0.1:{actual_port}");
    let expected_host_local = format!("localhost:{actual_port}");

    tokio::spawn(async move {
        while let Ok((stream, _)) = listener.accept().await {
            let rt = rt.clone();
            let store = store.clone();
            let token = token.clone();
            let host_ip = expected_host_ip.clone();
            let host_local = expected_host_local.clone();
            tokio::spawn(async move {
                let _ = handle_http(stream, rt, store, &token, &host_ip, &host_local).await;
            });
        }
    });

    Ok(url)
}

fn extract_cookie<'a>(cookie_header: &'a str, name: &str) -> Option<&'a str> {
    for part in cookie_header.split(';') {
        if let Some((k, v)) = part.trim().split_once('=') {
            if k.trim() == name {
                return Some(v.trim());
            }
        }
    }
    None
}

async fn handle_http(
    stream: TcpStream,
    rt: Arc<DaemonRuntime>,
    store: StateStore,
    token: &str,
    host_ip: &str,
    host_local: &str,
) -> Result<()> {
    let mut reader = BufReader::new(stream);
    let mut request_line = String::new();
    if reader.read_line(&mut request_line).await? == 0 {
        return Ok(());
    }
    let parts: Vec<&str> = request_line.split_whitespace().collect();
    if parts.len() < 2 {
        return Ok(());
    }
    let method = parts[0].to_string();
    let raw_target = parts[1].to_string();

    let mut host = String::new();
    let mut origin = String::new();
    let mut x_token = String::new();
    let mut cookie_header = String::new();
    let mut upgrade = String::new();
    let mut ws_key = String::new();
    let mut content_len: usize = 0;

    loop {
        let mut line = String::new();
        reader.read_line(&mut line).await?;
        let trimmed = line.trim();
        if trimmed.is_empty() {
            break;
        }
        if let Some((k, v)) = trimmed.split_once(':') {
            let kl = k.trim().to_ascii_lowercase();
            let vl = v.trim();
            match kl.as_str() {
                "host" => host = vl.to_string(),
                "origin" => origin = vl.to_string(),
                "x-aslan-token" => x_token = vl.to_string(),
                "cookie" => cookie_header = vl.to_string(),
                "upgrade" => upgrade = vl.to_ascii_lowercase(),
                "sec-websocket-key" => ws_key = vl.to_string(),
                "content-length" => content_len = vl.parse().unwrap_or(0).min(512 * 1024),
                _ => {}
            }
        }
    }

    // Strict DNS-rebinding & CSRF protection: require exact loopback Host.
    if host != host_ip && host != host_local {
        let mut s = reader.into_inner();
        write_response(&mut s, 403, "text/plain", b"Forbidden host", None, None).await?;
        return Ok(());
    }

    let is_chrome_ext = origin.starts_with("chrome-extension://") && origin.len() <= 128;
    let cors_origin = if is_chrome_ext {
        Some(origin.as_str())
    } else {
        None
    };

    if !origin.is_empty()
        && !is_chrome_ext
        && origin != format!("http://{host_ip}")
        && origin != format!("http://{host_local}")
    {
        let mut s = reader.into_inner();
        write_response(&mut s, 403, "text/plain", b"Cross-origin denied", None, None)
            .await?;
        return Ok(());
    }

    let (path, query) = raw_target.split_once('?').unwrap_or((&raw_target, ""));

    // Standard Aslan JSON-RPC 2.0 WebSocket upgrade for local companions (`ws://127.0.0.1:<port>/aslan/ws`).
    if method == "GET" && path == "/aslan/ws" && upgrade == "websocket" && !ws_key.is_empty() {
        let mut stream = reader.into_inner();
        let accept = derive_accept_key(ws_key.as_bytes());
        let handshake = format!(
            "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {accept}\r\n\r\n"
        );
        stream.write_all(handshake.as_bytes()).await?;
        stream.flush().await?;
        let ws = WebSocketStream::from_raw_socket(stream, Role::Server, None).await;
        handle_local_ws_session(ws, rt, store).await;
        return Ok(());
    }

    let mut body_bytes = vec![0u8; content_len];
    if content_len > 0 {
        reader.read_exact(&mut body_bytes).await?;
    }
    let mut stream_owned = reader.into_inner();
    let stream = &mut stream_owned;

    if method == "OPTIONS" && is_chrome_ext {
        write_response(stream, 204, "text/plain", b"", cors_origin, None).await?;
        return Ok(());
    }

    let cookie_tok = extract_cookie(&cookie_header, COOKIE_NAME).unwrap_or("");
    // An explicit bearer never inherits admin authority from browser cookies.
    let owner = !is_chrome_ext && (x_token == token || (x_token.is_empty() && cookie_tok == token));
    if method == "POST" && path == "/api/ext/pair" {
        return match store.exchange_chrome_code(&x_token)? {
            Some((id, credential)) => write_json(stream, 200, &json!({"ok":true,"id":id,"token":credential}), cors_origin).await,
            None => write_json(stream, 401, &json!({"ok":false,"error":"invalid_or_expired_link"}), cors_origin).await,
        };
    }
    let device = store.chrome_id(&x_token)?;
    if (device.is_some() || is_chrome_ext) && path != "/api/overview" && !path.starts_with("/api/ext/") {
        return write_json(stream, 403, &json!({"ok":false,"error":"control_panel_only"}), cors_origin).await;
    }

    // Control Panel entry point: exchange `/?token=...` once into an HttpOnly SameSite=Strict cookie
    // and 302-redirect to `/` so the secret disappears from the browser URL bar and history.
    if method == "GET" && (path == "/" || path == "/index.html") {
        let has_query_token = query.split('&').any(|kv| kv == format!("token={token}"));
        if has_query_token {
            let set_cookie = format!("{COOKIE_NAME}={token}; HttpOnly; SameSite=Strict; Path=/");
            let redirect = format!(
                "HTTP/1.1 302 Found\r\nLocation: /\r\nSet-Cookie: {set_cookie}\r\nCache-Control: no-store\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
            );
            stream.write_all(redirect.as_bytes()).await?;
            stream.flush().await?;
            return Ok(());
        }
        if cookie_tok != token {
            write_response(
                stream,
                401,
                "text/plain",
                b"Missing local control panel session. Open the exact URL printed by `aslan --web`.",
                None,
                None,
            )
            .await?;
            return Ok(());
        }
        write_response(
            stream,
            200,
            "text/html; charset=utf-8",
            CONTROL_PANEL_HTML.as_bytes(),
            None,
            None,
        )
        .await?;
        return Ok(());
    }

    if !owner && device.is_none() {
        write_json(stream, 401, &json!({ "ok": false, "error": "unauthorized" }), cors_origin)
            .await?;
        return Ok(());
    }

    let body: Value = if body_bytes.is_empty() {
        json!({})
    } else {
        serde_json::from_slice(&body_bytes).unwrap_or(json!({}))
    };

    if method == "GET" && path == "/api/overview" {
        if device.is_some() {
            return write_json(stream, 200, &json!({
                "ok": true,
                "bridgeName": store.get_config("bridge_name").ok().flatten().unwrap_or_default(),
                "pid": std::process::id()
            }), cors_origin).await;
        }
        let providers = rt.cached_providers().await;
        let status = rt.live_status().await.unwrap_or(json!({}));
        let grants = store.list_grants().unwrap_or_default();
        let last_ext_sync_at = store
            .get_config("last_ext_sync_at")
            .ok()
            .flatten()
            .and_then(|s| s.parse::<i64>().ok());
        let ext_allowed_threads = store.ext_allowed_threads().unwrap_or_default();
        let local_companion_tools = rt.local_companion_tool_names().await;
        write_json(
            stream,
            200,
            &json!({
                "ok": true,
                "bridgeName": store.get_config("bridge_name").ok().flatten().unwrap_or_default(),
                "home": store.home().display().to_string(),
                "pid": std::process::id(),
                "providers": providers,
                "status": status,
                "grants": grants,
                "lastExtSyncAt": last_ext_sync_at,
                "extAllowedThreads": ext_allowed_threads,
                "chromeDevices": store.chrome_devices()?,
                "localCompanionTools": local_companion_tools
            }),
            cors_origin,
        )
        .await?;
        return Ok(());
    }

    if method == "POST" && path == "/api/ext/disconnect" {
        let Some(id) = device else {
            return write_json(stream, 403, &json!({"ok":false}), cors_origin).await;
        };
        store.revoke_chrome(&id)?;
        rt.close_stale_companions().await?;
        return write_json(stream, 200, &json!({"ok":true}), cors_origin).await;
    }
    if owner && method == "POST" && path == "/api/control/chrome-link" {
        let code = store.chrome_link_code()?;
        let url = format!("http://{host_ip}/?token={code}");
        return write_json(stream, 200, &json!({"ok":true,"url":url}), None).await;
    }
    if owner && method == "POST" && path == "/api/control/revoke-chrome" {
        store.revoke_chrome(body["id"].as_str().unwrap_or_default())?;
        rt.close_stale_companions().await?;
        return write_json(stream, 200, &json!({"ok":true}), None).await;
    }

    if owner && method == "GET" && path == "/api/control/chats" {
        let companion_grant = store.ensure_local_companion_grant()?;
        let chats: Vec<Value> = store
            .list_threads_for_connection(LOCAL_COMPANION_CONNECTION_ID)?
            .iter()
            .map(local_chat_json)
            .collect();
        let mut models: Vec<Value> = Vec::new();
        for p in rt.rpc().filtered_providers_for_grant(&companion_grant).await {
            let supports_folder = supports_starting_folder(&companion_grant, &p.id);
            for m in p.models {
                models.push(json!({
                    "providerId": p.id,
                    "model": m.id,
                    "supportsFolder": supports_folder
                }));
            }
        }
        return write_json(
            stream,
            200,
            &json!({ "ok": true, "chats": chats, "models": models }),
            None,
        )
        .await;
    }

    if owner && method == "POST" && path == "/api/control/chats" {
        let action = body.get("action").and_then(|v| v.as_str()).unwrap_or("");
        match action {
            "create" => {
                let provider_id = body.get("providerId").and_then(|v| v.as_str()).unwrap_or("");
                let model = body.get("model").and_then(|v| v.as_str()).unwrap_or("");
                let title = body.get("title").and_then(|v| v.as_str()).unwrap_or("");
                match rt
                    .rpc()
                    .create_owner_local_chat(provider_id, model, title, body.get("workspaceRoot"))
                    .await
                {
                    Ok(created) => {
                        return write_json(
                            stream,
                            200,
                            &json!({ "ok": true, "chat": local_chat_json(&created) }),
                            None,
                        )
                        .await;
                    }
                    Err(err) => {
                        let status = match err.code {
                            rpc_error::INVALID_PARAMS => 400,
                            rpc_error::FORBIDDEN
                            | rpc_error::PROVIDER_OR_MODEL_NOT_ALLOWED
                            | rpc_error::THREAD_NOT_ALLOWED
                            | rpc_error::STALE_GENERATION => 403,
                            _ => 500,
                        };
                        return write_json(
                            stream,
                            status,
                            &json!({ "ok": false, "error": err.message }),
                            None,
                        )
                        .await;
                    }
                }
            }
            "share" | "revoke" => {
                let id = body.get("id").and_then(|v| v.as_str()).unwrap_or("").trim();
                if id.is_empty() {
                    return write_json(
                        stream,
                        400,
                        &json!({ "ok": false, "error": "id is required" }),
                        None,
                    )
                    .await;
                }
                let _ = store.ensure_local_companion_grant()?;
                let shared = action == "share";
                match store.set_local_chat_shared(id, shared)? {
                    Some(updated) => {
                        if !shared {
                            rt.close_stale_companions().await?;
                        }
                        return write_json(
                            stream,
                            200,
                            &json!({ "ok": true, "chat": local_chat_json(&updated) }),
                            None,
                        )
                        .await;
                    }
                    None => {
                        return write_json(
                            stream,
                            404,
                            &json!({ "ok": false, "error": "chat_not_found" }),
                            None,
                        )
                        .await;
                    }
                }
            }
            _ => {
                return write_json(
                    stream,
                    400,
                    &json!({ "ok": false, "error": "invalid_action" }),
                    None,
                )
                .await;
            }
        }
    }

    if method == "GET" && path == "/api/control/existing-threads" {
        let threads = list_all_existing_threads().await;
        let allowed = store.ext_allowed_threads().unwrap_or_default();
        write_json(
            stream,
            200,
            &json!({ "ok": true, "threads": threads, "allowedThreads": allowed }),
            None,
        )
        .await?;
        return Ok(());
    }

    if method == "POST" && path == "/api/control/ext-threads" {
        let ids: Vec<String> = body
            .get("allowedThreads")
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|x| x.as_str().map(String::from))
                    .collect()
            })
            .unwrap_or_default();
        match store.set_ext_allowed_threads(&ids) {
            Ok(saved) => {
                rt.close_stale_companions().await?;
                write_json(stream, 200, &json!({ "ok": true, "allowedThreads": saved }), None)
                    .await?;
            }
            Err(e) => {
                write_json(stream, 500, &json!({ "ok": false, "error": e.to_string() }), None)
                    .await?;
            }
        }
        return Ok(());
    }

    if method == "POST" && path == "/api/providers/refresh" {
        let providers = rt.refresh_providers().await;
        let _ = rt.reconcile_workers().await;
        write_json(stream, 200, &json!({ "ok": true, "providers": providers }), cors_origin)
            .await?;
        return Ok(());
    }

    if method == "POST" && path == "/api/consumers/edit" {
        let cid = body.get("connectionId").and_then(|v| v.as_str()).unwrap_or("");
        let providers: Vec<String> = body
            .get("allowedProviders")
            .and_then(|v| v.as_array())
            .map(|a| a.iter().filter_map(|x| x.as_str().map(String::from)).collect())
            .unwrap_or_default();
        let models: Vec<String> = body
            .get("allowedModels")
            .and_then(|v| v.as_array())
            .map(|a| a.iter().filter_map(|x| x.as_str().map(String::from)).collect())
            .unwrap_or_else(|| vec!["*".into()]);
        let allow_tools = body
            .get("allowConsumerTools")
            .and_then(|v| v.as_bool())
            .unwrap_or(true);
        let max_tier: Option<IsolationTier> = body
            .get("maxIsolationTier")
            .and_then(|v| v.as_str())
            .map(IsolationTier::parse);
        match store.update_grant_policy(cid, &providers, &models, allow_tools, max_tier) {
            Ok(Some(updated)) => {
                let _ = rt.force_reconnect(cid).await;
                if cid == LOCAL_COMPANION_CONNECTION_ID {
                    let _ = rt.close_stale_companions().await;
                }
                write_json(stream, 200, &json!({ "ok": true, "grant": updated }), None).await?;
            }
            Ok(None) => {
                write_json(stream, 404, &json!({ "ok": false, "error": "grant_not_found" }), None)
                    .await?;
            }
            Err(e) => {
                write_json(stream, 400, &json!({ "ok": false, "error": e.to_string() }), None)
                    .await?;
            }
        }
        return Ok(());
    }

    if method == "POST" && path == "/api/consumers/pause" {
        let cid = body.get("connectionId").and_then(|v| v.as_str()).unwrap_or("");
        let paused = body.get("paused").and_then(|v| v.as_bool()).unwrap_or(true);
        let changed = store.set_grant_paused(cid, paused).unwrap_or(false);
        let _ = rt.reconcile_workers().await;
        write_json(stream, 200, &json!({ "ok": changed }), None).await?;
        return Ok(());
    }

    if method == "POST" && path == "/api/consumers/pause-all" {
        let paused = body.get("paused").and_then(|v| v.as_bool()).unwrap_or(true);
        let count = store.set_all_paused(paused).unwrap_or(0);
        let _ = rt.reconcile_workers().await;
        write_json(stream, 200, &json!({ "ok": true, "updated": count }), None).await?;
        return Ok(());
    }

    if method == "POST" && path == "/api/consumers/delete" {
        let cid = body.get("connectionId").and_then(|v| v.as_str()).unwrap_or("");
        match store.delete_revoked_grant(cid) {
            Ok(deleted) => {
                write_json(stream, 200, &json!({ "ok": true, "deleted": deleted }), None).await?;
            }
            Err(e) => {
                write_json(stream, 400, &json!({ "ok": false, "error": e.to_string() }), None)
                    .await?;
            }
        }
        return Ok(());
    }

    if method == "POST" && path == "/api/consumers/clear-revoked" {
        match store.clear_revoked_grants() {
            Ok(removed) => {
                write_json(stream, 200, &json!({ "ok": true, "removed": removed }), None).await?;
            }
            Err(e) => {
                write_json(stream, 500, &json!({ "ok": false, "error": e.to_string() }), None)
                    .await?;
            }
        }
        return Ok(());
    }

    if method == "POST" && path == "/api/consumers/revoke" {
        let cid = body.get("connectionId").and_then(|v| v.as_str()).unwrap_or("");
        match store.revoke_grant(cid) {
            Ok(Some(rev)) => {
                let _ = rt.reconcile_workers().await;
                write_json(stream, 200, &json!({ "ok": true, "revoked": rev }), None).await?;
            }
            Ok(None) => {
                write_json(stream, 404, &json!({ "ok": false, "error": "grant_not_found" }), None)
                    .await?;
            }
            Err(e) => {
                write_json(stream, 500, &json!({ "ok": false, "error": e.to_string() }), None)
                    .await?;
            }
        }
        return Ok(());
    }

    if method == "POST" && path == "/api/consumers/discover" {
        let raw_url = body.get("url").and_then(|v| v.as_str()).unwrap_or("");
        match discover_consumer_well_known(raw_url, false).await {
            Ok((origin, wk)) => {
                let ttl_display = wk.max_session_ttl_seconds.map(format_human_duration);
                write_json(
                    stream,
                    200,
                    &json!({
                        "ok": true,
                        "origin": origin,
                        "wellKnown": wk,
                        "maxSessionTtlDisplay": ttl_display
                    }),
                    None,
                )
                .await?;
            }
            Err(e) => {
                write_json(stream, 400, &json!({ "ok": false, "error": e.to_string() }), None)
                    .await?;
            }
        }
        return Ok(());
    }

    // ---- Generic Browser User-Script Sync & Event Queue (threads/turns use `/aslan/ws`!) ----

    if method == "GET" && path == "/api/ext/scripts" {
        let _ = store.set_config("last_ext_sync_at", &now_ms().to_string());
        let revision = store.ext_scripts_revision().unwrap_or(1);
        let scripts = store.list_ext_scripts().unwrap_or_default();
        write_json(
            stream,
            200,
            &json!({ "ok": true, "revision": revision, "scripts": scripts }),
            cors_origin,
        )
        .await?;
        return Ok(());
    }

    if method == "POST" && path == "/api/ext/scripts" {
        let raw_id = body
            .get("id")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from)
            .unwrap_or_else(|| format!("scr_{}", &uuid::Uuid::new_v4().simple().to_string()[..10]));
        let name = body
            .get("name")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(&raw_id)
            .to_string();
        let matches: Vec<String> = body
            .get("matches")
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|x| x.as_str().map(|s| s.trim().to_string()))
                    .filter(|s| !s.is_empty())
                    .collect()
            })
            .unwrap_or_default();
        let code = body.get("code").and_then(|v| v.as_str()).unwrap_or("").to_string();
        if matches.is_empty() || code.trim().is_empty() {
            write_json(
                stream,
                400,
                &json!({ "ok": false, "error": "matches (non-empty array) and code are required" }),
                cors_origin,
            )
            .await?;
            return Ok(());
        }
        let world = match body.get("world").and_then(|v| v.as_str()) {
            Some("MAIN") => "MAIN".to_string(),
            _ => "USER_SCRIPT".to_string(),
        };
        let enabled = body.get("enabled").and_then(|v| v.as_bool()).unwrap_or(true);
        let auto_send = body.get("autoSend").and_then(|v| v.as_bool()).unwrap_or(false);
        let target_kind = body
            .get("targetKind")
            .and_then(|v| v.as_str())
            .unwrap_or("existing")
            .to_string();
        let thread_id = body
            .get("threadId")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_string();
        let provider_id = body
            .get("providerId")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_string();
        let model = body
            .get("model")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_string();

        // Standalone page scripts may run without an AI destination. They cannot
        // send notifications, directly select a model, or enable auto-send.
        let standalone = thread_id.is_empty() && provider_id.is_empty() && model.is_empty() && !auto_send;
        let grant = store.ensure_local_companion_grant()?;
        if !standalone && rt
            .rpc()
            .authorize_thread_access(
                &grant,
                grant.grant_generation,
                &thread_id,
                policy_kernel::ActionKind::StartTurn,
            )
            .await
            .is_err()
        {
            write_json(
                stream,
                403,
                &json!({ "ok": false, "error": "thread_not_allowed" }),
                cors_origin,
            )
            .await?;
            return Ok(());
        }

        let script = StoredExtScript {
            id: raw_id,
            name,
            matches,
            world,
            code,
            enabled,
            auto_send,
            target_kind,
            thread_id,
            provider_id,
            model,
            created_at: now_ms(),
            updated_at: now_ms(),
        };
        match store.upsert_ext_script(&script) {
            Ok(saved) => {
                write_json(stream, 200, &json!({ "ok": true, "script": saved }), cors_origin).await?;
            }
            Err(e) => {
                write_json(
                    stream,
                    500,
                    &json!({ "ok": false, "error": e.to_string() }),
                    cors_origin,
                )
                .await?;
            }
        }
        return Ok(());
    }

    if method == "POST" && path == "/api/ext/scripts/toggle" {
        let id = body.get("id").and_then(|v| v.as_str()).unwrap_or("");
        let enabled = body.get("enabled").and_then(|v| v.as_bool());
        let auto_send = body.get("autoSend").and_then(|v| v.as_bool());
        if enabled == Some(true) || auto_send == Some(true) {
            if let Some(existing) = store.get_ext_script(id).ok().flatten() {
                let grant = store.ensure_local_companion_grant()?;
                let standalone = existing.thread_id.is_empty() && !auto_send.unwrap_or(existing.auto_send);
                if !standalone && rt
                    .rpc()
                    .authorize_thread_access(
                        &grant,
                        grant.grant_generation,
                        &existing.thread_id,
                        policy_kernel::ActionKind::StartTurn,
                    )
                    .await
                    .is_err()
                {
                    write_json(
                        stream,
                        403,
                        &json!({ "ok": false, "error": "thread_not_allowed" }),
                        cors_origin,
                    )
                    .await?;
                    return Ok(());
                }
            }
        }
        match store.toggle_ext_script(id, enabled, auto_send) {
            Ok(Some(saved)) => {
                write_json(stream, 200, &json!({ "ok": true, "script": saved }), cors_origin).await?;
            }
            Ok(None) => {
                write_json(
                    stream,
                    404,
                    &json!({ "ok": false, "error": "script_not_found" }),
                    cors_origin,
                )
                .await?;
            }
            Err(e) => {
                write_json(
                    stream,
                    500,
                    &json!({ "ok": false, "error": e.to_string() }),
                    cors_origin,
                )
                .await?;
            }
        }
        return Ok(());
    }

    if method == "POST" && path == "/api/ext/scripts/delete" {
        let id = body.get("id").and_then(|v| v.as_str()).unwrap_or("");
        let deleted = store.delete_ext_script(id).unwrap_or(false);
        write_json(stream, 200, &json!({ "ok": deleted }), cors_origin).await?;
        return Ok(());
    }

    if method == "GET" && path == "/api/ext/events" {
        let mut events = store.list_ext_events(80).unwrap_or_default();
        if device.is_some() {
            let grant = store.ensure_local_companion_grant()?;
            let mut filtered = Vec::with_capacity(events.len());
            for ev in events {
                if rt
                    .rpc()
                    .authorize_thread_access(
                        &grant,
                        grant.grant_generation,
                        &ev.thread_id,
                        policy_kernel::ActionKind::ReadHistory,
                    )
                    .await
                    .is_ok()
                {
                    filtered.push(ev);
                }
            }
            events = filtered;
        }
        write_json(stream, 200, &json!({ "ok": true, "events": events }), cors_origin).await?;
        return Ok(());
    }

    if method == "POST" && path == "/api/ext/notify" {
        let script_id = body
            .get("scriptId")
            .and_then(|v| v.as_str())
            .unwrap_or("unknown")
            .to_string();
        let event_name = body
            .get("event")
            .and_then(|v| v.as_str())
            .unwrap_or("event")
            .to_string();
        let url = body.get("url").and_then(|v| v.as_str()).unwrap_or("").to_string();
        let title = body.get("title").and_then(|v| v.as_str()).unwrap_or("").to_string();
        let payload = body.get("payload").cloned().unwrap_or(json!({}));

        let Some(script) = store.get_ext_script(&script_id).ok().flatten() else {
            write_json(
                stream,
                404,
                &json!({ "ok": false, "error": "script_not_found" }),
                cors_origin,
            )
            .await?;
            return Ok(());
        };
        let grant = store.ensure_local_companion_grant()?;
        if rt
            .rpc()
            .authorize_thread_access(
                &grant,
                grant.grant_generation,
                &script.thread_id,
                policy_kernel::ActionKind::StartTurn,
            )
            .await
            .is_err()
        {
            write_json(
                stream,
                403,
                &json!({ "ok": false, "error": "thread_not_allowed" }),
                cors_origin,
            )
            .await?;
            return Ok(());
        }

        let script_name = script.name.clone();
        let bound_thread = script.thread_id.clone();
        let should_auto = script.auto_send && !script.thread_id.trim().is_empty();

        let ev_id = format!("evt_{}", &uuid::Uuid::new_v4().simple().to_string()[..12]);
        let ev = StoredExtEvent {
            id: ev_id,
            script_id,
            script_name,
            event: event_name,
            url,
            title,
            payload,
            status: if should_auto { "sending".into() } else { "pending".into() },
            thread_id: bound_thread,
            reply: String::new(),
            error: String::new(),
            created_at: now_ms(),
        };
        if let Err(e) = store.insert_ext_event(&ev) {
            write_json(
                stream,
                500,
                &json!({ "ok": false, "error": e.to_string() }),
                cors_origin,
            )
            .await?;
            return Ok(());
        }

        if should_auto {
            let rt_bg = rt.clone();
            let store_bg = store.clone();
            let ev_bg = ev.clone();
            tokio::spawn(async move {
                dispatch_ext_event_bg(rt_bg, store_bg, script, ev_bg).await;
            });
        }

        write_json(stream, 200, &json!({ "ok": true, "eventRecord": ev }), cors_origin).await?;
        return Ok(());
    }

    if method == "POST" && path == "/api/ext/events/approve" {
        let id = body.get("id").and_then(|v| v.as_str()).unwrap_or("");
        let Some(ev) = store.get_ext_event(id).ok().flatten() else {
            write_json(stream, 404, &json!({ "ok": false, "error": "event_not_found" }), cors_origin)
                .await?;
            return Ok(());
        };
        let Some(script) = store.get_ext_script(&ev.script_id).ok().flatten() else {
            write_json(
                stream,
                400,
                &json!({ "ok": false, "error": "bound_script_not_found" }),
                cors_origin,
            )
            .await?;
            return Ok(());
        };
        let grant = store.ensure_local_companion_grant()?;
        if ev.thread_id != script.thread_id || rt
            .rpc()
            .authorize_thread_access(
                &grant,
                grant.grant_generation,
                &script.thread_id,
                policy_kernel::ActionKind::StartTurn,
            )
            .await
            .is_err()
        {
            write_json(
                stream,
                403,
                &json!({ "ok": false, "error": "thread_not_allowed" }),
                cors_origin,
            )
            .await?;
            return Ok(());
        }
        let _ = store.update_ext_event_status(&ev.id, "sending", "", "");
        let rt_bg = rt.clone();
        let store_bg = store.clone();
        let ev_bg = ev.clone();
        tokio::spawn(async move {
            dispatch_ext_event_bg(rt_bg, store_bg, script, ev_bg).await;
        });
        write_json(
            stream,
            200,
            &json!({ "ok": true, "eventRecord": { "id": ev.id, "status": "sending" } }),
            cors_origin,
        )
        .await?;
        return Ok(());
    }

    if method == "POST" && path == "/api/ext/events/dismiss" {
        let id = body.get("id").and_then(|v| v.as_str()).unwrap_or("");
        let _ = store.update_ext_event_status(id, "dismissed", "", "");
        write_json(stream, 200, &json!({ "ok": true }), cors_origin).await?;
        return Ok(());
    }

    write_json(stream, 404, &json!({ "ok": false, "error": "not_found" }), cors_origin).await?;
    Ok(())
}

fn local_chat_json(t: &StoredThread) -> Value {
    let mut obj = json!({
        "id": t.thread_id,
        "title": t.title,
        "providerId": t.provider_id,
        "model": t.model,
        "shared": t.shared
    });
    if let Some(ref ws) = t.workspace_root {
        obj["workspaceRoot"] = json!(ws);
    }
    obj
}

fn parse_tool_specs(val: &Value) -> Vec<ToolSpec> {
    if let Ok(parsed) = serde_json::from_value::<Vec<ToolSpec>>(val.clone()) {
        return parsed;
    }
    let Some(arr) = val.as_array() else {
        return Vec::new();
    };
    arr.iter()
        .filter_map(|item| {
            let name = item.get("name")?.as_str()?.trim();
            if name.is_empty() {
                return None;
            }
            let description = item
                .get("description")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let access = item
                .get("access")
                .and_then(|v| v.as_str())
                .unwrap_or("read")
                .to_string();
            let input_schema = item
                .get("inputSchema")
                .or_else(|| item.get("input_schema"))
                .cloned()
                .unwrap_or_else(|| json!({ "type": "object", "properties": {} }));
            Some(ToolSpec {
                name: name.to_string(),
                description,
                access,
                input_schema,
            })
        })
        .collect()
}

/// Runs a standard Aslan JSON-RPC 2.0 WebSocket session for a local companion
/// (`ws://127.0.0.1:<port>/aslan/ws`), authorized by the Lean 4–verified `policy-kernel`.
async fn handle_local_ws_session(
    ws: WebSocketStream<TcpStream>,
    rt: Arc<DaemonRuntime>,
    store: StateStore,
) {
    let (mut ws_write, mut ws_read) = ws.split();
    let (out_tx, mut out_rx) = mpsc::channel::<String>(256);
    let (writer_close_tx, mut writer_close_rx) = oneshot::channel::<()>();
    let writer_task = tokio::spawn(async move {
        loop {
            tokio::select! {
                biased;
                maybe_txt = out_rx.recv() => {
                    match maybe_txt {
                        Some(txt) => {
                            if ws_write.send(Message::Text(txt.into())).await.is_err() {
                                break;
                            }
                        }
                        None => break,
                    }
                }
                _ = &mut writer_close_rx => {
                    while let Ok(txt) = out_rx.try_recv() {
                        if ws_write.send(Message::Text(txt.into())).await.is_err() {
                            break;
                        }
                    }
                    let _ = ws_write.send(Message::Close(None)).await;
                    let _ = ws_write.close().await;
                    break;
                }
            }
        }
    });

    let active_turns_counter = Arc::new(AtomicU64::new(0));
    let session = Arc::new(RpcSessionCtx::new(
        LOCAL_COMPANION_CONNECTION_ID,
        out_tx.clone(),
        active_turns_counter.clone(),
    ));
    let (close_tx, mut close_rx) = watch::channel(false);
    let mut authed = false;
    let mut credential = String::new();
    let mut session_grant_gen: u64 = 1;
    let mut heartbeat = tokio::time::interval_at(
        tokio::time::Instant::now() + std::time::Duration::from_secs(30),
        std::time::Duration::from_secs(30),
    );

    loop {
        tokio::select! {
            _ = close_rx.changed() => {
                if *close_rx.borrow() {
                    break;
                }
            }
            _ = heartbeat.tick() => {
                if !authed { continue; }
                if !store.chrome_digest_active(&credential).unwrap_or(false) { break; }
                let Ok(grant) = store.ensure_local_companion_grant() else { break; };
                if socket_transition(grant.kernel_status(), session_grant_gen, grant.grant_generation) == SocketTransition::Disconnect {
                    break;
                }
                let providers = rt.rpc().providers_json_for_grant(&grant).await;
                let frame = json!({
                    "jsonrpc": "2.0",
                    "method": "bridge.status",
                    "params": {
                        "connectionId": grant.connection_id,
                        "state": "online",
                        "activeTurns": active_turns_counter.load(Ordering::SeqCst),
                        "providers": providers,
                        "ts": now_ms()
                    }
                });
                let _ = out_tx.try_send(frame.to_string());
            }
            maybe_frame = ws_read.next() => {
                let Some(Ok(frame)) = maybe_frame else { break; };
                let Message::Text(text) = frame else { continue; };
                let Ok(msg) = serde_json::from_str::<Value>(&text) else { continue; };

                // Response from local companion to our outgoing `consumer.tool.call`.
                if msg.get("method").is_none() && msg.get("id").is_some() {
                    let id_str = match msg.get("id").unwrap() {
                        Value::String(s) => s.clone(),
                        other => other.to_string(),
                    };
                    if let Some(tx) = session.pending_tool_calls.lock().await.remove(&id_str) {
                        let val = msg.get("result").cloned().unwrap_or_else(|| {
                            let err_msg = msg
                                .pointer("/error/message")
                                .and_then(|v| v.as_str())
                                .unwrap_or("missing_result");
                            json!({ "ok": false, "error": err_msg })
                        });
                        let _ = tx.send(val);
                    }
                    continue;
                }

                let method = msg.get("method").and_then(|m| m.as_str()).unwrap_or("");
                let params = msg.get("params").cloned().unwrap_or(json!({}));
                let rpc_id = msg.get("id").cloned();

                if method == "auth.verify" {
                    let presented = params.get("token").and_then(|v| v.as_str()).unwrap_or("");
                    if authed || store.chrome_id(presented).ok().flatten().is_none() {
                        send_rpc_response(
                            &out_tx,
                            rpc_id,
                            Err(RpcError::new(rpc_error::UNAUTHORIZED, "invalid_local_token")),
                        )
                        .await;
                        break;
                    }
                    let Ok(grant) = store.ensure_local_companion_grant() else {
                        send_rpc_response(&out_tx, rpc_id, Err(RpcError::new(-32000, "grant_init_failed"))).await;
                        break;
                    };
                    credential = crate::rpc::sha256_hex(presented);
                    let client_gen: Option<u64> = match params.get("generation") {
                        None | Some(Value::Null) => None,
                        Some(v) => match v.as_u64() {
                            Some(g) => Some(g),
                            None if v.is_i64() => Some(0),
                            None => None,
                        },
                    };
                    if rt
                        .admit_local_companion_session(session.clone(), client_gen, credential.clone(), grant.grant_generation, close_tx.clone())
                        .await
                        .is_err()
                    {
                        send_rpc_response(
                            &out_tx,
                            rpc_id,
                            Err(RpcError::new(rpc_error::STALE_GENERATION, "stale_generation")),
                        )
                        .await;
                        break;
                    }
                    if let Some(tools_val) = params.get("tools") {
                        *session.consumer_tools.lock().await = parse_tool_specs(tools_val);
                    }
                    authed = true;
                    session_grant_gen = grant.grant_generation;
                    rt.rpc().register_session(&session).await;
                    let providers = rt.rpc().providers_json_for_grant(&grant).await;
                    let bridge_name = store
                        .get_config("bridge_name")
                        .ok()
                        .flatten()
                        .unwrap_or_else(|| grant.bridge_name.clone());
                    send_rpc_response(
                        &out_tx,
                        rpc_id,
                        Ok(json!({
                            "ok": true,
                            "connectionId": LOCAL_COMPANION_CONNECTION_ID,
                            "bridgeName": bridge_name,
                            "pid": std::process::id(),
                            "providers": providers
                        })),
                    )
                    .await;
                    continue;
                }

                if !authed {
                    send_rpc_response(
                        &out_tx,
                        rpc_id,
                        Err(RpcError::new(rpc_error::UNAUTHORIZED, "authenticate_first")),
                    )
                    .await;
                    continue;
                }

                if !store.chrome_digest_active(&credential).unwrap_or(false) { break; }
                let Ok(live_grant) = store.ensure_local_companion_grant() else { break; };
                if socket_transition(live_grant.kernel_status(), session_grant_gen, live_grant.grant_generation) == SocketTransition::Disconnect {
                    send_rpc_response(
                        &out_tx,
                        rpc_id,
                        Err(RpcError::new(rpc_error::STALE_GENERATION, "grant_updated_reconnect")),
                    )
                    .await;
                    break;
                }

                let resp = rt
                    .rpc()
                    .handle_request(&live_grant, session_grant_gen, method, &params, &session)
                    .await;
                send_rpc_response(&out_tx, rpc_id, resp).await;
            }
        }
    }

    rt.clear_local_companion_session_if_same(&session).await;
    rt.rpc().unregister_session(&session).await;
    session.cancel_generation_turns(session_grant_gen).await;
    let _ = writer_close_tx.send(());
    let _ = tokio::time::timeout(std::time::Duration::from_millis(500), writer_task).await;
}

async fn dispatch_ext_event_bg(
    rt: Arc<DaemonRuntime>,
    store: StateStore,
    script: StoredExtScript,
    ev: StoredExtEvent,
) {
    let payload_pretty =
        serde_json::to_string_pretty(&ev.payload).unwrap_or_else(|_| "{}".into());
    let prompt = format!(
        "[Aslan Browser Event]\nScript: {} ({})\nEvent: {}\nPage: {} ({})\nPayload:\n{}",
        script.name, script.id, ev.event, ev.title, ev.url, payload_pretty
    );
    let companion_session = rt.local_companion_session().await;
    match rt
        .rpc()
        .dispatch_companion_notification(
            &script.target_kind,
            &script.thread_id,
            &script.provider_id,
            &script.model,
            &prompt,
            companion_session,
        )
        .await
    {
        Ok(reply) => {
            let _ = store.update_ext_event_status(&ev.id, "sent", &reply, "");
        }
        Err(err) => {
            let _ = store.update_ext_event_status(&ev.id, "failed", "", &err.message);
        }
    }
}

async fn write_json(
    stream: &mut TcpStream,
    status: u16,
    val: &Value,
    cors_origin: Option<&str>,
) -> Result<()> {
    let body = serde_json::to_vec(val)?;
    write_response(stream, status, "application/json", &body, cors_origin, None).await
}

async fn write_response(
    stream: &mut TcpStream,
    status: u16,
    content_type: &str,
    body: &[u8],
    cors_origin: Option<&str>,
    extra_header: Option<&str>,
) -> Result<()> {
    let reason = match status {
        200 => "OK",
        204 => "No Content",
        302 => "Found",
        400 => "Bad Request",
        401 => "Unauthorized",
        403 => "Forbidden",
        404 => "Not Found",
        _ => "Error",
    };
    let cors_headers = match cors_origin {
        Some(o) => format!(
            "Access-Control-Allow-Origin: {o}\r\nAccess-Control-Allow-Headers: Content-Type, X-Aslan-Token\r\nAccess-Control-Allow-Methods: GET, POST, OPTIONS\r\nVary: Origin\r\n"
        ),
        None => String::new(),
    };
    let extra = extra_header
        .map(|h| format!("{h}\r\n"))
        .unwrap_or_default();
    let header = format!(
        "HTTP/1.1 {status} {reason}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nCache-Control: no-store\r\n{cors_headers}{extra}Connection: close\r\n\r\n",
        body.len()
    );
    stream.write_all(header.as_bytes()).await?;
    stream.write_all(body).await?;
    stream.flush().await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::adapters::DiscoveredProvider;
    use crate::platform::create_private_temp_dir;
    use aslan_protocol::{ModelInfo, ProviderInfo};
    use tokio_tungstenite::tungstenite::client::IntoClientRequest;

    async fn spawn_test_control() -> (
        std::path::PathBuf,
        Arc<DaemonRuntime>,
        StateStore,
        String,
        String,
        u16,
    ) {
        let dir = create_private_temp_dir("aslan-control-test").unwrap();
        let store = StateStore::open(&dir).unwrap();
        let rt = DaemonRuntime::new(store.clone());
        rt.rpc()
            .set_providers_for_test(vec![DiscoveredProvider {
                info: ProviderInfo {
                    id: "codex".into(),
                    driver: "codex".into(),
                    display_name: "Codex".into(),
                    isolation_tier: IsolationTier::ToolsOnly,
                    disclosures: vec![],
                    models: vec![ModelInfo {
                        id: "gpt-5.4".into(),
                        label: "GPT 5.4".into(),
                        options: None,
                    }],
                },
                available: true,
                ready: true,
                status_detail: "ready".into(),
                binary_path: None,
            }])
            .await;

        let url = start_control_panel(rt.clone(), store.clone(), 0).await.unwrap();
        let parsed = url::Url::parse(&url).unwrap();
        let port = parsed.port().unwrap();
        let token = parsed
            .query_pairs()
            .find(|(k, _)| k == "token")
            .unwrap()
            .1
            .to_string();
        (dir, rt, store, url, token, port)
    }

    #[tokio::test]
    async fn cookie_exchange_strips_token_from_url_and_blocks_ext_from_control_api() {
        let (dir, _rt, _store, url, token, port) = spawn_test_control().await;
        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .unwrap();

        // 1. Opening /?token=... sets HttpOnly SameSite=Strict cookie and redirects to /
        let resp = client.get(&url).send().await.unwrap();
        assert_eq!(resp.status(), 302);
        assert_eq!(resp.headers().get("location").unwrap(), "/");
        let set_cookie = resp.headers().get("set-cookie").unwrap().to_str().unwrap();
        assert!(set_cookie.contains("HttpOnly"));
        assert!(set_cookie.contains("SameSite=Strict"));
        assert!(set_cookie.contains(&format!("{COOKIE_NAME}={token}")));

        // 2. Subsequent GET / with cookie succeeds without ?token=
        let html_resp = client
            .get(format!("http://127.0.0.1:{port}/"))
            .header("Cookie", format!("{COOKIE_NAME}={token}"))
            .send()
            .await
            .unwrap();
        assert_eq!(html_resp.status(), 200);
        let html = html_resp.text().await.unwrap();
        assert!(!html.contains(&token), "HTML must never embed raw control token");

        // 3. chrome-extension:// origin is blocked from owner-only /api/control/* and /api/consumers/* endpoints
        for (method, ep) in [
            ("GET", "/api/control/existing-threads"),
            ("GET", "/api/control/chats"),
            ("POST", "/api/control/chats"),
            ("POST", "/api/consumers/delete"),
            ("POST", "/api/consumers/clear-revoked"),
            ("POST", "/api/consumers/pause-all"),
        ] {
            let req = if method == "GET" {
                client.get(format!("http://127.0.0.1:{port}{ep}"))
            } else {
                client.post(format!("http://127.0.0.1:{port}{ep}")).json(&json!({}))
            };
            let ext_denied = req
                .header("X-Aslan-Token", &token)
                .header("Origin", "chrome-extension://idbdjopfhonbbmnhhekigcnhombiedoe")
                .send()
                .await
                .unwrap();
            assert_eq!(ext_denied.status(), 403, "expected 403 for {ep}");
        }

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn revoked_consumer_cleanup_and_pause_all_endpoints_work() {
        let (dir, _rt, store, _url, token, port) = spawn_test_control().await;
        let client = reqwest::Client::new();
        let make_grant = |cid: &str, status: &str| crate::store::StoredGrant {
            local_id: 0,
            connection_id: cid.into(),
            origin: "https://example.test".into(),
            app_name: format!("App {cid}"),
            account_subject: "user@example.test".into(),
            ws_url: "wss://example.test/ws".into(),
            bridge_name: "Test Mac".into(),
            allowed_providers: vec!["codex".into()],
            allowed_models: vec!["*".into()],
            allow_consumer_tools: true,
            max_isolation_tier: IsolationTier::ToolsOnly,
            grant_generation: 1,
            status: status.into(),
            created_at: now_ms(),
            expires_at: None,
            allowed_threads: vec![],
        };
        store.insert_grant(&make_grant("conn_active", "active")).unwrap();
        store.insert_grant(&make_grant("conn_rev_1", "revoked")).unwrap();
        store.insert_grant(&make_grant("conn_rev_2", "revoked")).unwrap();
        store.insert_grant(&make_grant("conn_exp_3", "expired")).unwrap();

        // Refuses to delete an active grant
        let refuse = client
            .post(format!("http://127.0.0.1:{port}/api/consumers/delete"))
            .header("Cookie", format!("{COOKIE_NAME}={token}"))
            .json(&json!({ "connectionId": "conn_active" }))
            .send()
            .await
            .unwrap();
        assert_eq!(refuse.status(), 400);

        // Deletes one revoked grant
        let del_one = client
            .post(format!("http://127.0.0.1:{port}/api/consumers/delete"))
            .header("Cookie", format!("{COOKIE_NAME}={token}"))
            .json(&json!({ "connectionId": "conn_rev_1" }))
            .send()
            .await
            .unwrap();
        assert_eq!(del_one.status(), 200);
        let del_body: Value = del_one.json().await.unwrap();
        assert_eq!(del_body["deleted"], true);
        assert!(store.get_grant("conn_rev_1").unwrap().is_none());

        // Clears remaining revoked grants while preserving active grant
        let clear = client
            .post(format!("http://127.0.0.1:{port}/api/consumers/clear-revoked"))
            .header("Cookie", format!("{COOKIE_NAME}={token}"))
            .json(&json!({}))
            .send()
            .await
            .unwrap();
        assert_eq!(clear.status(), 200);
        let clear_body: Value = clear.json().await.unwrap();
        assert_eq!(clear_body["removed"], 2);
        assert!(store.get_grant("conn_rev_2").unwrap().is_none());
        assert!(store.get_grant("conn_exp_3").unwrap().is_none());
        assert!(store.get_grant("conn_active").unwrap().is_some());

        // Pause-all pauses remote grant without pausing local companion
        let _ = store.ensure_local_companion_grant().unwrap();
        let pause = client
            .post(format!("http://127.0.0.1:{port}/api/consumers/pause-all"))
            .header("Cookie", format!("{COOKIE_NAME}={token}"))
            .json(&json!({ "paused": true }))
            .send()
            .await
            .unwrap();
        assert_eq!(pause.status(), 200);
        let pause_body: Value = pause.json().await.unwrap();
        assert_eq!(pause_body["updated"], 1);
        assert_eq!(store.get_grant("conn_active").unwrap().unwrap().status, "paused");
        assert_eq!(
            store.get_grant(LOCAL_COMPANION_CONNECTION_ID).unwrap().unwrap().status,
            "active"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn local_companion_ws_speaks_standard_aslan_jsonrpc_with_policy_kernel() {
        let (dir, _rt, store, _url, owner_token, port) = spawn_test_control().await;
        let (_, token) = store.exchange_chrome_code(&store.chrome_link_code().unwrap()).unwrap().unwrap();
        let http = reqwest::Client::new();

        let mut req = format!("ws://127.0.0.1:{port}/aslan/ws")
            .into_client_request()
            .unwrap();
        req.headers_mut().insert(
            "Origin",
            "chrome-extension://idbdjopfhonbbmnhhekigcnhombiedoe"
                .parse()
                .unwrap(),
        );
        let (mut ws, _) = tokio_tungstenite::connect_async(req).await.unwrap();

        // 1. Authenticate over standard `auth.verify`
        ws.send(Message::Text(
            json!({
                "jsonrpc": "2.0",
                "id": 1,
                "method": "auth.verify",
                "params": { "token": token }
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();
        let auth_reply: Value =
            serde_json::from_str(&ws.next().await.unwrap().unwrap().into_text().unwrap()).unwrap();
        assert_eq!(auth_reply["result"]["ok"], true);
        assert_eq!(auth_reply["result"]["connectionId"], LOCAL_COMPANION_CONNECTION_ID);
        assert_eq!(auth_reply["result"]["providers"][0]["id"], "codex");
        assert_eq!(auth_reply["result"]["providers"][0]["supportsStartingFolder"], true);

        // 2. Local companion `thread.create` is denied with FORBIDDEN (-32002)
        ws.send(Message::Text(
            json!({
                "jsonrpc": "2.0",
                "id": 2,
                "method": "thread.create",
                "params": { "providerId": "codex", "model": "gpt-5.4", "title": "WS Test", "clientRequestId": "req-1" }
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();
        let create_reply: Value =
            serde_json::from_str(&ws.next().await.unwrap().unwrap().into_text().unwrap()).unwrap();
        assert_eq!(create_reply["error"]["code"], rpc_error::FORBIDDEN);

        // 3. Owner creates a dedicated chat via POST /api/control/chats (auto-shared)
        let owner_create: Value = http
            .post(format!("http://127.0.0.1:{port}/api/control/chats"))
            .header("Cookie", format!("{COOKIE_NAME}={owner_token}"))
            .json(&json!({
                "action": "create",
                "providerId": "codex",
                "model": "gpt-5.4",
                "title": "Owner WS Test"
            }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(owner_create["ok"], true);
        let created_tid = owner_create["chat"]["id"].as_str().unwrap().to_string();

        // 4. `thread.list` returns the owner-shared chat (and zero unexposed existing threads)
        ws.send(Message::Text(
            json!({ "jsonrpc": "2.0", "id": 3, "method": "thread.list", "params": {} })
                .to_string()
                .into(),
        ))
        .await
        .unwrap();
        let list_reply: Value =
            serde_json::from_str(&ws.next().await.unwrap().unwrap().into_text().unwrap()).unwrap();
        let threads = list_reply["result"]["threads"].as_array().unwrap();
        assert_eq!(threads.len(), 1);
        assert_eq!(threads[0]["threadId"], created_tid);

        // 5. Attempting `turn.start` on an unexposed existing thread is denied by policy-kernel (-32004)
        ws.send(Message::Text(
            json!({
                "jsonrpc": "2.0",
                "id": 4,
                "method": "turn.start",
                "params": { "threadId": "unexposed-thread-123", "content": "hi", "clientRequestId": "req-2" }
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();
        let denied_reply: Value =
            serde_json::from_str(&ws.next().await.unwrap().unwrap().into_text().unwrap()).unwrap();
        assert_eq!(denied_reply["error"]["code"], rpc_error::THREAD_NOT_ALLOWED);

        let _ = ws.close(None).await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn local_companion_ws_registers_tools_dispatches_tool_calls_and_guards_reconnect_race() {
        let (dir, rt, store, _url, _owner, port) = spawn_test_control().await;
        let (_, token) = store.exchange_chrome_code(&store.chrome_link_code().unwrap()).unwrap().unwrap();

        let connect_companion = |token: String, port: u16| async move {
            let mut req = format!("ws://127.0.0.1:{port}/aslan/ws")
                .into_client_request()
                .unwrap();
            req.headers_mut().insert(
                "Origin",
                "chrome-extension://idbdjopfhonbbmnhhekigcnhombiedoe"
                    .parse()
                    .unwrap(),
            );
            let (mut ws, _) = tokio_tungstenite::connect_async(req).await.unwrap();
            ws.send(Message::Text(
                json!({
                    "jsonrpc": "2.0",
                    "id": "auth_1",
                    "method": "auth.verify",
                    "params": {
                        "token": token,
                        "tools": [
                            {
                                "name": "browser_list_tabs",
                                "description": "List open browser tabs",
                                "access": "read",
                                "inputSchema": { "type": "object", "properties": {} }
                            },
                            {
                                "name": "browser_read_page",
                                "description": "Read active tab text",
                                "access": "read",
                                "inputSchema": { "type": "object", "properties": {} }
                            }
                        ]
                    }
                })
                .to_string()
                .into(),
            ))
            .await
            .unwrap();
            let auth_reply: Value =
                serde_json::from_str(&ws.next().await.unwrap().unwrap().into_text().unwrap())
                    .unwrap();
            assert_eq!(auth_reply["result"]["ok"], true);
            ws
        };

        // 1. First companion connects and registers browser tools on DaemonRuntime.
        let mut ws1 = connect_companion(token.clone(), port).await;
        let sess1 = rt
            .local_companion_session()
            .await
            .expect("active local companion session should be registered");
        let registered_tools = sess1.consumer_tools.lock().await.clone();
        assert_eq!(registered_tools.len(), 2);
        assert_eq!(registered_tools[0].name, "browser_list_tabs");

        // 2. Dispatching a consumer tool call sends `consumer.tool.call` over WS and receives result.
        let grant = store.ensure_local_companion_grant().unwrap();
        let dispatch = rt.rpc().make_tool_dispatcher(
            grant.connection_id.clone(),
            grant.grant_generation,
            None,
            "local-companion-notify".into(),
            "turn_ws_test".into(),
            &registered_tools,
            Some(sess1.as_ref()),
            false,
        );
        let call_task = tokio::spawn((dispatch)(
            "browser_list_tabs".into(),
            json!({ "activeOnly": true }),
        ));
        let server_call_raw = ws1.next().await.unwrap().unwrap().into_text().unwrap();
        let server_call: Value = serde_json::from_str(&server_call_raw).unwrap();
        assert_eq!(server_call["method"], "consumer.tool.call");
        assert_eq!(server_call["params"]["tool"], "browser_list_tabs");
        assert_eq!(server_call["params"]["arguments"]["activeOnly"], true);
        let call_id = server_call["id"].as_str().unwrap().to_string();

        ws1.send(Message::Text(
            json!({
                "jsonrpc": "2.0",
                "id": call_id,
                "result": { "ok": true, "result": { "tabs": [{ "id": 7, "title": "Aslan" }] } }
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();

        let tool_res = call_task.await.unwrap();
        assert_eq!(tool_res["ok"], true);
        assert_eq!(tool_res["result"]["tabs"][0]["title"], "Aslan");

        // 3. Reconnect race: second companion connects before first closes -> closing first must NOT clear second.
        let mut ws2 = connect_companion(token.clone(), port).await;
        let sess2 = rt
            .local_companion_session()
            .await
            .expect("second session registered");
        assert!(!Arc::ptr_eq(&sess1, &sess2));

        let _ = ws1.close(None).await;
        tokio::time::sleep(std::time::Duration::from_millis(40)).await;
        let after_ws1_close = rt
            .local_companion_session()
            .await
            .expect("second session must remain registered after first closes");
        assert!(Arc::ptr_eq(&sess2, &after_ws1_close));

        // 4. Disabling `allow_consumer_tools` causes Lean 4 policy-kernel to deny tool calls.
        let updated = store
            .update_grant_policy(
                &grant.connection_id,
                &grant.allowed_providers,
                &grant.allowed_models,
                false,
                Some(grant.max_isolation_tier),
            )
            .unwrap()
            .unwrap();
        let dispatch_denied = rt.rpc().make_tool_dispatcher(
            updated.connection_id.clone(),
            updated.grant_generation,
            None,
            "local-companion-notify".into(),
            "turn_ws_denied".into(),
            &registered_tools,
            Some(sess2.as_ref()),
            false,
        );
        let denied = (dispatch_denied)("browser_list_tabs".into(), json!({})).await;
        assert_eq!(denied["ok"], false);
        assert!(denied["error"]
            .as_str()
            .unwrap_or("")
            .contains("tool_not_allowed"));

        // 5. Closing second session clears active session to None.
        let _ = ws2.close(None).await;
        for _ in 0..20 {
            if rt.local_companion_session().await.is_none() {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
        assert!(rt.local_companion_session().await.is_none());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn second_subscribed_ws_receives_live_turn_events_from_socket_one() {
        let (dir, rt, store, _url, _owner, port) = spawn_test_control().await;
        let (_, token) = store.exchange_chrome_code(&store.chrome_link_code().unwrap()).unwrap().unwrap();
        rt.rpc()
            .set_providers_for_test(vec![DiscoveredProvider {
                info: ProviderInfo {
                    id: "mock-fanout".into(),
                    driver: "mock-fanout".into(),
                    display_name: "Mock Fanout".into(),
                    isolation_tier: IsolationTier::ToolsOnly,
                    disclosures: vec![],
                    models: vec![ModelInfo {
                        id: "m1".into(),
                        label: "M1".into(),
                        options: None,
                    }],
                },
                available: true,
                ready: true,
                status_detail: "ready".into(),
                binary_path: None,
            }])
            .await;

        let connect_ws = |token: String, port: u16| async move {
            let mut req = format!("ws://127.0.0.1:{port}/aslan/ws")
                .into_client_request()
                .unwrap();
            req.headers_mut().insert(
                "Origin",
                "chrome-extension://idbdjopfhonbbmnhhekigcnhombiedoe"
                    .parse()
                    .unwrap(),
            );
            let (mut ws, _) = tokio_tungstenite::connect_async(req).await.unwrap();
            ws.send(Message::Text(
                json!({
                    "jsonrpc": "2.0",
                    "id": "auth",
                    "method": "auth.verify",
                    "params": { "token": token }
                })
                .to_string()
                .into(),
            ))
            .await
            .unwrap();
            let auth_reply: Value =
                serde_json::from_str(&ws.next().await.unwrap().unwrap().into_text().unwrap())
                    .unwrap();
            assert_eq!(auth_reply["result"]["ok"], true);
            ws
        };

        let mut ws1 = connect_ws(token.clone(), port).await;
        let mut ws2 = connect_ws(token.clone(), port).await;

        // Owner creates a shared local chat.
        let created = rt
            .rpc()
            .create_owner_local_chat("mock-fanout", "m1", "Fanout Test", None)
            .await
            .unwrap();
        let tid = created.thread_id;

        // Socket 2 subscribes to that thread.
        ws2.send(Message::Text(
            json!({
                "jsonrpc": "2.0",
                "id": "sub1",
                "method": "thread.subscribe",
                "params": { "threadId": tid, "afterSeq": 0 }
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();
        let sub_reply: Value =
            serde_json::from_str(&ws2.next().await.unwrap().unwrap().into_text().unwrap()).unwrap();
        assert_eq!(sub_reply["result"]["subscribed"], true);

        // Socket 1 starts a turn on that thread.
        ws1.send(Message::Text(
            json!({
                "jsonrpc": "2.0",
                "id": "turn1",
                "method": "turn.start",
                "params": { "threadId": tid, "content": "hello fanout", "clientRequestId": "fanout-turn-1" }
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();

        // Collect frames from socket 2 until we observe both `turn.started` and terminal `turn.failed`.
        let mut ws2_types = Vec::new();
        let collect = tokio::time::timeout(std::time::Duration::from_secs(3), async {
            while ws2_types.len() < 2 {
                let raw = ws2.next().await.unwrap().unwrap().into_text().unwrap();
                let v: Value = serde_json::from_str(&raw).unwrap();
                if v.get("method").and_then(|m| m.as_str()) == Some("turn.event")
                    && v.pointer("/params/threadId").and_then(|t| t.as_str()) == Some(tid.as_str())
                {
                    let ev_type = v
                        .pointer("/params/type")
                        .and_then(|t| t.as_str())
                        .unwrap_or("")
                        .to_string();
                    ws2_types.push(ev_type);
                }
            }
        })
        .await;
        assert!(collect.is_ok(), "socket 2 timed out waiting for fanned-out turn.event frames");
        assert_eq!(ws2_types[0], "turn.started");
        assert_eq!(ws2_types[1], "turn.failed");

        let _ = ws1.close(None).await;
        let _ = ws2.close(None).await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn local_ws_rejects_stale_generation_and_fences_superseded_session() {
        let (dir, _rt, store, _url, _owner, port) = spawn_test_control().await;
        let (_, token) = store.exchange_chrome_code(&store.chrome_link_code().unwrap()).unwrap().unwrap();

        let dial_ws = |port: u16| async move {
            let mut req = format!("ws://127.0.0.1:{port}/aslan/ws")
                .into_client_request()
                .unwrap();
            req.headers_mut().insert(
                "Origin",
                "chrome-extension://idbdjopfhonbbmnhhekigcnhombiedoe"
                    .parse()
                    .unwrap(),
            );
            let (ws, _) = tokio_tungstenite::connect_async(req).await.unwrap();
            ws
        };

        // 1. Session 1 authenticates with generation 10 -> succeeds.
        let mut ws1 = dial_ws(port).await;
        ws1.send(Message::Text(
            json!({
                "jsonrpc": "2.0",
                "id": "auth1",
                "method": "auth.verify",
                "params": { "token": token, "generation": 10 }
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();
        let r1: Value =
            serde_json::from_str(&ws1.next().await.unwrap().unwrap().into_text().unwrap()).unwrap();
        assert_eq!(r1["result"]["ok"], true);

        // 2. Concurrent generation-less client connects -> succeeds and must NOT be fenced later.
        let mut ws_cli = dial_ws(port).await;
        ws_cli
            .send(Message::Text(
                json!({
                    "jsonrpc": "2.0",
                    "id": "auth_cli",
                    "method": "auth.verify",
                    "params": { "token": token }
                })
                .to_string()
                .into(),
            ))
            .await
            .unwrap();
        let r_cli: Value =
            serde_json::from_str(&ws_cli.next().await.unwrap().unwrap().into_text().unwrap())
                .unwrap();
        assert_eq!(r_cli["result"]["ok"], true);

        // 3. Stale generations (10 and 5) are rejected with STALE_GENERATION (-32006) and closed.
        for stale_gen in [10u64, 5u64] {
            let mut ws_stale = dial_ws(port).await;
            ws_stale
                .send(Message::Text(
                    json!({
                        "jsonrpc": "2.0",
                        "id": "auth_stale",
                        "method": "auth.verify",
                        "params": { "token": token, "generation": stale_gen }
                    })
                    .to_string()
                    .into(),
                ))
                .await
                .unwrap();
            let err_reply: Value = serde_json::from_str(
                &ws_stale.next().await.unwrap().unwrap().into_text().unwrap(),
            )
            .unwrap();
            assert_eq!(
                err_reply["error"]["code"],
                rpc_error::STALE_GENERATION,
                "generation {stale_gen} must be rejected with -32006"
            );
            // Server closes socket immediately after sending error.
            let next_frame =
                tokio::time::timeout(std::time::Duration::from_secs(2), ws_stale.next())
                    .await
                    .expect("stale WS should close promptly");
            assert!(
                matches!(next_frame, None | Some(Ok(Message::Close(_))) | Some(Err(_))),
                "expected close after STALE_GENERATION, got {next_frame:?}"
            );
        }

        // 4. Higher generation 11 succeeds and fences (closes) superseded ws1 (generation 10).
        let mut ws2 = dial_ws(port).await;
        ws2.send(Message::Text(
            json!({
                "jsonrpc": "2.0",
                "id": "auth2",
                "method": "auth.verify",
                "params": { "token": token, "generation": 11 }
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();
        let r2: Value =
            serde_json::from_str(&ws2.next().await.unwrap().unwrap().into_text().unwrap()).unwrap();
        assert_eq!(r2["result"]["ok"], true);

        let ws1_closed = tokio::time::timeout(std::time::Duration::from_secs(2), ws1.next())
            .await
            .expect("superseded ws1 should be closed promptly");
        assert!(
            matches!(ws1_closed, None | Some(Ok(Message::Close(_))) | Some(Err(_))),
            "expected ws1 to close when generation 11 connected, got {ws1_closed:?}"
        );

        // 5. Generation-less ws_cli remains alive and operational.
        ws_cli
            .send(Message::Text(
                json!({ "jsonrpc": "2.0", "id": "list_cli", "method": "thread.list", "params": {} })
                    .to_string()
                    .into(),
            ))
            .await
            .unwrap();
        let list_reply: Value =
            serde_json::from_str(&ws_cli.next().await.unwrap().unwrap().into_text().unwrap())
                .unwrap();
        assert!(list_reply["result"]["threads"].is_array());

        let _ = ws2.close(None).await;
        let _ = ws_cli.close(None).await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn owner_chats_api_model_permissions_folders_old_threads_and_revocation() {
        let (dir, rt, store, _url, owner_token, port) = spawn_test_control().await;
        rt.rpc()
            .set_providers_for_test(vec![
                DiscoveredProvider {
                    info: ProviderInfo {
                        id: "codex".into(),
                        driver: "codex".into(),
                        display_name: "Codex".into(),
                        isolation_tier: IsolationTier::ToolsOnly,
                        disclosures: vec![],
                        models: vec![
                            ModelInfo { id: "gpt-5.4".into(), label: "GPT 5.4".into(), options: None },
                            ModelInfo { id: "gpt-5.4-mini".into(), label: "GPT 5.4 Mini".into(), options: None },
                        ],
                    },
                    available: true,
                    ready: true,
                    status_detail: "ready".into(),
                    binary_path: None,
                },
                DiscoveredProvider {
                    info: ProviderInfo {
                        id: "ollama".into(),
                        driver: "ollama".into(),
                        display_name: "Ollama".into(),
                        isolation_tier: IsolationTier::ToolsOnly,
                        disclosures: vec![],
                        models: vec![ModelInfo { id: "llama3.2".into(), label: "Llama 3.2".into(), options: None }],
                    },
                    available: true,
                    ready: true,
                    status_detail: "ready".into(),
                    binary_path: None,
                },
                DiscoveredProvider {
                    info: ProviderInfo {
                        id: "t3:codex".into(),
                        driver: "t3-codex".into(),
                        display_name: "T3 Codex".into(),
                        isolation_tier: IsolationTier::ControlsHost,
                        disclosures: vec![],
                        models: vec![ModelInfo { id: "gpt-5.4".into(), label: "GPT 5.4".into(), options: None }],
                    },
                    available: true,
                    ready: true,
                    status_detail: "ready".into(),
                    binary_path: None,
                },
            ])
            .await;

        let (_, chrome_token) = store
            .exchange_chrome_code(&store.chrome_link_code().unwrap())
            .unwrap()
            .unwrap();
        let http = reqwest::Client::new();
        let base = format!("http://127.0.0.1:{port}");
        let owner_cookie = format!("{COOKIE_NAME}={owner_token}");

        // 1. Auth boundaries on /api/control/chats
        assert_eq!(http.get(format!("{base}/api/control/chats")).send().await.unwrap().status(), 401);
        assert_eq!(
            http.get(format!("{base}/api/control/chats"))
                .header("X-Aslan-Token", &chrome_token)
                .send()
                .await
                .unwrap()
                .status(),
            403
        );
        assert_eq!(
            http.post(format!("{base}/api/control/chats"))
                .header("X-Aslan-Token", &chrome_token)
                .json(&json!({ "action": "create", "providerId": "codex", "model": "gpt-5.4", "title": "Nope" }))
                .send()
                .await
                .unwrap()
                .status(),
            403
        );

        // 2. Seed an old private Chrome-created thread and an unrelated remote consumer thread.
        let companion = store.ensure_local_companion_grant().unwrap();
        store
            .insert_thread(&StoredThread {
                thread_id: "thr_old_private".into(),
                owner_local_id: companion.local_id,
                connection_id: LOCAL_COMPANION_CONNECTION_ID.into(),
                provider_id: "codex".into(),
                model: "gpt-5.4".into(),
                title: "Old Chrome Chat".into(),
                created_at: now_ms() - 5000,
                native_thread_id: None,
                workspace_root: None,
                shared: false,
            })
            .unwrap();
        store
            .insert_thread(&StoredThread {
                thread_id: "thr_remote_other".into(),
                owner_local_id: 999,
                connection_id: "conn_remote".into(),
                provider_id: "codex".into(),
                model: "gpt-5.4".into(),
                title: "Remote Chat".into(),
                created_at: now_ms() - 4000,
                native_thread_id: None,
                workspace_root: None,
                shared: false,
            })
            .unwrap();

        // 3. GET /api/control/chats returns local chats (excluding remote) and permitted models with supportsFolder.
        let list_res: Value = http
            .get(format!("{base}/api/control/chats"))
            .header("Cookie", &owner_cookie)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(list_res["ok"], true);
        let chats = list_res["chats"].as_array().unwrap();
        assert_eq!(chats.len(), 1);
        assert_eq!(chats[0]["id"], "thr_old_private");
        assert_eq!(chats[0]["title"], "Old Chrome Chat");
        assert_eq!(chats[0]["providerId"], "codex");
        assert_eq!(chats[0]["model"], "gpt-5.4");
        assert_eq!(chats[0]["shared"], false);

        let models = list_res["models"].as_array().unwrap();
        // t3:codex is excluded under default ToolsOnly; codex supportsFolder=true, ollama supportsFolder=false.
        assert!(!models.iter().any(|m| m["providerId"] == "t3:codex"));
        assert!(models.iter().any(|m| m["providerId"] == "codex" && m["model"] == "gpt-5.4" && m["supportsFolder"] == true));
        assert!(models.iter().any(|m| m["providerId"] == "ollama" && m["model"] == "llama3.2" && m["supportsFolder"] == false));

        // 4. Create enforces model permissions and folder support.
        let denied_tier = http
            .post(format!("{base}/api/control/chats"))
            .header("Cookie", &owner_cookie)
            .json(&json!({ "action": "create", "providerId": "t3:codex", "model": "gpt-5.4", "title": "Host" }))
            .send()
            .await
            .unwrap();
        assert_eq!(denied_tier.status(), 403);

        let ollama_folder_err = http
            .post(format!("{base}/api/control/chats"))
            .header("Cookie", &owner_cookie)
            .json(&json!({
                "action": "create",
                "providerId": "ollama",
                "model": "llama3.2",
                "title": "Ollama Dir",
                "workspaceRoot": dir
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(ollama_folder_err.status(), 400);

        let ollama_blank_ok = http
            .post(format!("{base}/api/control/chats"))
            .header("Cookie", &owner_cookie)
            .json(&json!({
                "action": "create",
                "providerId": "ollama",
                "model": "llama3.2",
                "title": "Ollama Chat",
                "workspaceRoot": ""
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(ollama_blank_ok.status(), 200);

        let codex_folder_ok: Value = http
            .post(format!("{base}/api/control/chats"))
            .header("Cookie", &owner_cookie)
            .json(&json!({
                "action": "create",
                "providerId": "codex",
                "model": "gpt-5.4",
                "title": "Folder Chat",
                "workspaceRoot": dir
            }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(codex_folder_ok["ok"], true);
        assert_eq!(codex_folder_ok["chat"]["shared"], true);
        assert!(codex_folder_ok["chat"]["workspaceRoot"].as_str().is_some());
        let folder_chat_id = codex_folder_ok["chat"]["id"].as_str().unwrap().to_string();

        // 5. Remote thread cannot be shared/revoked via /api/control/chats (404).
        let remote_share = http
            .post(format!("{base}/api/control/chats"))
            .header("Cookie", &owner_cookie)
            .json(&json!({ "action": "share", "id": "thr_remote_other" }))
            .send()
            .await
            .unwrap();
        assert_eq!(remote_share.status(), 404);

        // 6. Narrowing companion grant model permissions immediately filters GET models and blocks create.
        let edit_res = http
            .post(format!("{base}/api/consumers/edit"))
            .header("Cookie", &owner_cookie)
            .json(&json!({
                "connectionId": LOCAL_COMPANION_CONNECTION_ID,
                "allowedProviders": ["codex"],
                "allowedModels": ["codex/gpt-5.4"],
                "allowConsumerTools": true,
                "maxIsolationTier": "tools_only"
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(edit_res.status(), 200);
        let narrowed: Value = http
            .get(format!("{base}/api/control/chats"))
            .header("Cookie", &owner_cookie)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        let narrowed_models = narrowed["models"].as_array().unwrap();
        assert_eq!(narrowed_models.len(), 1);
        assert_eq!(narrowed_models[0]["providerId"], "codex");
        assert_eq!(narrowed_models[0]["model"], "gpt-5.4");
        assert_eq!(
            http.post(format!("{base}/api/control/chats"))
                .header("Cookie", &owner_cookie)
                .json(&json!({ "action": "create", "providerId": "codex", "model": "gpt-5.4-mini", "title": "Denied Mini" }))
                .send()
                .await
                .unwrap()
                .status(),
            403
        );

        // 7. Connect Chrome WS, verify old private chat is hidden, share it, then revoke folder chat and verify stale WS drops.
        let dial_chrome = |tok: String, p: u16| async move {
            let mut req = format!("ws://127.0.0.1:{p}/aslan/ws").into_client_request().unwrap();
            req.headers_mut()
                .insert("Origin", "chrome-extension://idbdjopfhonbbmnhhekigcnhombiedoe".parse().unwrap());
            let (mut ws, _) = tokio_tungstenite::connect_async(req).await.unwrap();
            ws.send(Message::Text(
                json!({ "jsonrpc": "2.0", "id": "a", "method": "auth.verify", "params": { "token": tok } })
                    .to_string()
                    .into(),
            ))
            .await
            .unwrap();
            let reply: Value = serde_json::from_str(&ws.next().await.unwrap().unwrap().into_text().unwrap()).unwrap();
            assert_eq!(reply["result"]["ok"], true);
            ws
        };

        let mut ws = dial_chrome(chrome_token.clone(), port).await;
        ws.send(Message::Text(
            json!({ "jsonrpc": "2.0", "id": "sub_old", "method": "thread.subscribe", "params": { "threadId": "thr_old_private", "afterSeq": 0 } })
                .to_string()
                .into(),
        ))
        .await
        .unwrap();
        let old_denied: Value = serde_json::from_str(&ws.next().await.unwrap().unwrap().into_text().unwrap()).unwrap();
        assert_eq!(old_denied["error"]["code"], rpc_error::THREAD_NOT_ALLOWED);

        // Share old private thread -> immediately usable.
        let share_old = http
            .post(format!("{base}/api/control/chats"))
            .header("Cookie", &owner_cookie)
            .json(&json!({ "action": "share", "id": "thr_old_private" }))
            .send()
            .await
            .unwrap();
        assert_eq!(share_old.status(), 200);
        ws.send(Message::Text(
            json!({ "jsonrpc": "2.0", "id": "sub_old2", "method": "thread.subscribe", "params": { "threadId": "thr_old_private", "afterSeq": 0 } })
                .to_string()
                .into(),
        ))
        .await
        .unwrap();
        let old_ok: Value = serde_json::from_str(&ws.next().await.unwrap().unwrap().into_text().unwrap()).unwrap();
        assert_eq!(old_ok["result"]["subscribed"], true);

        // Revoke folder chat -> closes stale WS, fresh WS cannot list/read/send/cancel it.
        let revoke_res = http
            .post(format!("{base}/api/control/chats"))
            .header("Cookie", &owner_cookie)
            .json(&json!({ "action": "revoke", "id": folder_chat_id }))
            .send()
            .await
            .unwrap();
        assert_eq!(revoke_res.status(), 200);
        let closed_frame = tokio::time::timeout(std::time::Duration::from_secs(2), ws.next())
            .await
            .expect("stale WS should close immediately on chat revoke");
        assert!(matches!(closed_frame, None | Some(Ok(Message::Close(_))) | Some(Err(_))));

        let mut ws_fresh = dial_chrome(chrome_token.clone(), port).await;
        ws_fresh
            .send(Message::Text(
                json!({ "jsonrpc": "2.0", "id": "l", "method": "thread.list", "params": {} })
                    .to_string()
                    .into(),
            ))
            .await
            .unwrap();
        let list_after: Value = serde_json::from_str(&ws_fresh.next().await.unwrap().unwrap().into_text().unwrap()).unwrap();
        let ids: Vec<&str> = list_after["result"]["threads"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|t| t["id"].as_str())
            .collect();
        assert!(ids.contains(&"thr_old_private"));
        assert!(!ids.contains(&folder_chat_id.as_str()));

        for (id_s, method, params) in [
            ("d1", "thread.subscribe", json!({ "threadId": folder_chat_id, "afterSeq": 0 })),
            ("d2", "turn.start", json!({ "threadId": folder_chat_id, "content": "hi" })),
            ("d3", "turn.cancel", json!({ "threadId": folder_chat_id, "turnId": "t1" })),
        ] {
            ws_fresh
                .send(Message::Text(
                    json!({ "jsonrpc": "2.0", "id": id_s, "method": method, "params": params })
                        .to_string()
                        .into(),
                ))
                .await
                .unwrap();
            let err_r: Value = serde_json::from_str(&ws_fresh.next().await.unwrap().unwrap().into_text().unwrap()).unwrap();
            assert_eq!(err_r["error"]["code"], rpc_error::THREAD_NOT_ALLOWED, "expected -32004 on {method}");
        }

        // 8. Existing native browse/expose endpoints remain intact.
        let ext_get = http
            .get(format!("{base}/api/control/existing-threads"))
            .header("Cookie", &owner_cookie)
            .send()
            .await
            .unwrap();
        assert_eq!(ext_get.status(), 200);
        let ext_post: Value = http
            .post(format!("{base}/api/control/ext-threads"))
            .header("Cookie", &owner_cookie)
            .json(&json!({ "allowedThreads": ["pi:11111111-1111-4111-8111-111111111111"] }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(ext_post["ok"], true);
        assert_eq!(ext_post["allowedThreads"], json!(["pi:11111111-1111-4111-8111-111111111111"]));

        let _ = ws_fresh.close(None).await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn ext_scripts_recipes_and_notifications_enforce_shared_and_revoked_chats() {
        let (dir, _rt, store, _url, owner_token, port) = spawn_test_control().await;
        let (_, chrome_token) = store
            .exchange_chrome_code(&store.chrome_link_code().unwrap())
            .unwrap()
            .unwrap();
        let http = reqwest::Client::new();
        let base = format!("http://127.0.0.1:{port}");
        let owner_cookie = format!("{COOKIE_NAME}={owner_token}");
        let ext_origin = "chrome-extension://idbdjopfhonbbmnhhekigcnhombiedoe";

        // Seed an old private Chrome thread and a remote consumer thread.
        let companion = store.ensure_local_companion_grant().unwrap();
        store
            .insert_thread(&StoredThread {
                thread_id: "thr_private_script".into(),
                owner_local_id: companion.local_id,
                connection_id: LOCAL_COMPANION_CONNECTION_ID.into(),
                provider_id: "codex".into(),
                model: "gpt-5.4".into(),
                title: "Private".into(),
                created_at: now_ms(),
                native_thread_id: None,
                workspace_root: None,
                shared: false,
            })
            .unwrap();
        store
            .insert_thread(&StoredThread {
                thread_id: "thr_remote_script".into(),
                owner_local_id: 777,
                connection_id: "conn_other".into(),
                provider_id: "codex".into(),
                model: "gpt-5.4".into(),
                title: "Remote".into(),
                created_at: now_ms(),
                native_thread_id: None,
                workspace_root: None,
                shared: false,
            })
            .unwrap();

        let post_script = |tid: &str, id: &str| {
            let http = http.clone();
            let base = base.clone();
            let tok = chrome_token.clone();
            let tid = tid.to_string();
            let id = id.to_string();
            async move {
                http.post(format!("{base}/api/ext/scripts"))
                    .header("X-Aslan-Token", tok)
                    .header("Origin", ext_origin)
                    .json(&json!({
                        "id": id,
                        "name": "Recipe Watcher",
                        "matches": ["https://example.com/*"],
                        "code": "aslan.notify('ping', {});",
                        "targetKind": "aslan",
                        "threadId": tid,
                        "providerId": "codex",
                        "model": "gpt-5.4",
                        "autoSend": false
                    }))
                    .send()
                    .await
                    .unwrap()
            }
        };

        // 1. Empty threadId, private old chat, remote thread, and unexposed external thread are all rejected (403).
        for bad_tid in ["", "thr_private_script", "thr_remote_script", "ext_unexposed_1"] {
            let res = post_script(bad_tid, "scr_bad").await;
            assert_eq!(res.status(), 403, "expected 403 binding script to `{bad_tid}`");
        }

        // 2. Owner creates a shared chat -> Chrome can bind a recipe script & send pending notification.
        let created: Value = http
            .post(format!("{base}/api/control/chats"))
            .header("Cookie", &owner_cookie)
            .json(&json!({ "action": "create", "providerId": "codex", "model": "gpt-5.4", "title": "Recipe Chat" }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        let chat_id = created["chat"]["id"].as_str().unwrap().to_string();

        assert_eq!(post_script(&chat_id, "scr_recipe").await.status(), 200);

        let notify_ok: Value = http
            .post(format!("{base}/api/ext/notify"))
            .header("X-Aslan-Token", &chrome_token)
            .header("Origin", ext_origin)
            .json(&json!({
                "scriptId": "scr_recipe",
                "event": "new_item",
                "url": "https://example.com/",
                "title": "Example",
                "payload": { "n": 1 }
            }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(notify_ok["ok"], true);
        let ev_id = notify_ok["eventRecord"]["id"].as_str().unwrap().to_string();

        let events_before: Value = http
            .get(format!("{base}/api/ext/events"))
            .header("X-Aslan-Token", &chrome_token)
            .header("Origin", ext_origin)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(events_before["events"].as_array().unwrap().len(), 1);

        // 3. Owner revokes the chat -> notify, approve, re-enable, re-bind are all denied (403) and events filtered.
        let rev = http
            .post(format!("{base}/api/control/chats"))
            .header("Cookie", &owner_cookie)
            .json(&json!({ "action": "revoke", "id": chat_id }))
            .send()
            .await
            .unwrap();
        assert_eq!(rev.status(), 200);

        assert_eq!(post_script(&chat_id, "scr_recipe").await.status(), 403);
        assert_eq!(
            http.post(format!("{base}/api/ext/notify"))
                .header("X-Aslan-Token", &chrome_token)
                .header("Origin", ext_origin)
                .json(&json!({ "scriptId": "scr_recipe", "event": "after_revoke", "payload": {} }))
                .send()
                .await
                .unwrap()
                .status(),
            403
        );
        assert_eq!(
            http.post(format!("{base}/api/ext/events/approve"))
                .header("X-Aslan-Token", &chrome_token)
                .header("Origin", ext_origin)
                .json(&json!({ "id": ev_id }))
                .send()
                .await
                .unwrap()
                .status(),
            403
        );
        let events_after_revoke: Value = http
            .get(format!("{base}/api/ext/events"))
            .header("X-Aslan-Token", &chrome_token)
            .header("Origin", ext_origin)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert!(
            events_after_revoke["events"].as_array().unwrap().is_empty(),
            "revoked chat events must not be returned to Chrome"
        );

        // Stopping/disabling the script is allowed, but re-enabling on the revoked chat is denied (403).
        assert_eq!(
            http.post(format!("{base}/api/ext/scripts/toggle"))
                .header("X-Aslan-Token", &chrome_token)
                .header("Origin", ext_origin)
                .json(&json!({ "id": "scr_recipe", "enabled": false }))
                .send()
                .await
                .unwrap()
                .status(),
            200
        );
        assert_eq!(
            http.post(format!("{base}/api/ext/scripts/toggle"))
                .header("X-Aslan-Token", &chrome_token)
                .header("Origin", ext_origin)
                .json(&json!({ "id": "scr_recipe", "enabled": true }))
                .send()
                .await
                .unwrap()
                .status(),
            403
        );

        // 4. Explicit external thread grant still permits script binding.
        store.allow_ext_thread("ext_allowed_recipe").unwrap();
        assert_eq!(post_script("ext_allowed_recipe", "scr_ext").await.status(), 200);

        let _ = std::fs::remove_dir_all(&dir);
    }
}

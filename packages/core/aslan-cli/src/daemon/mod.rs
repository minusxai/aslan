//! Outbound WSS worker supervisor and local daemon IPC server.
//!
//! Manages one background outbound WebSocket loop per active remote consumer grant
//! and delegates all JSON-RPC 2.0 protocol execution to `rpc::RpcEngine`.

use anyhow::{Context, Result};
use aslan_protocol::{auth_challenge_message, rpc_error, ProviderInfo, ToolSpec};
use base64::Engine;
use ed25519_dalek::Signer;
use futures_util::{SinkExt, StreamExt};
use policy_kernel::{socket_transition, ConnectionStatus, SocketTransition};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
#[cfg(any(not(unix), test))]
use tokio::net::TcpListener;
use tokio::net::TcpStream;
#[cfg(unix)]
use tokio::net::{UnixListener, UnixStream};
use tokio::sync::{mpsc, watch, Mutex};
use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;
use tokio_tungstenite::tungstenite::Message;

use crate::adapters::DiscoveredProvider;
use crate::platform::{
    platform_name, terminate_single_process, write_private_file, DaemonLock,
};
use crate::rpc::{send_rpc_response, RpcEngine, RpcSessionCtx};
use crate::store::{now_ms, StateStore, StoredGrant};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SessionOutcome {
    Reconnect { reset_backoff: bool },
    Terminal,
}

struct BridgeWorkerHandle {
    stop_tx: watch::Sender<bool>,
    connected: Arc<AtomicBool>,
    active_turns: Arc<AtomicU64>,
}

struct LocalCompanionEntry {
    session: Arc<RpcSessionCtx>,
    generation: Option<u64>,
    credential: String,
    grant_generation: u64,
    close_tx: watch::Sender<bool>,
}

pub struct DaemonRuntime {
    rpc: RpcEngine,
    workers: Mutex<HashMap<String, BridgeWorkerHandle>>,
    local_companion_sessions: Mutex<Vec<LocalCompanionEntry>>,
    local_ws_high_water: Mutex<HashMap<String, u64>>,
    web_enabled: bool,
    web_url: Mutex<Option<String>>,
}

impl DaemonRuntime {
    #[cfg(test)]
    pub fn new(store: StateStore) -> Arc<Self> {
        Self::new_with_web(store, false)
    }

    pub fn new_with_web(store: StateStore, web_enabled: bool) -> Arc<Self> {
        Arc::new(Self {
            rpc: RpcEngine::new(store),
            workers: Mutex::new(HashMap::new()),
            local_companion_sessions: Mutex::new(Vec::new()),
            local_ws_high_water: Mutex::new(HashMap::new()),
            web_enabled,
            web_url: Mutex::new(None),
        })
    }

    pub async fn set_web_url(&self, url: String) {
        *self.web_url.lock().await = Some(url);
    }

    /// Registers a `/aslan/ws` local companion session with optional monotonic generation
    /// fencing. If `generation` is `Some(gen)`:
    /// - rejects (`Err(())`) when `gen <= local_ws_high_water`,
    /// - otherwise updates `local_ws_high_water = gen` and signals earlier sessions that
    ///   had a tracked `generation < gen` to close, while preserving generation-less CLI
    ///   clients.
    pub async fn admit_local_companion_session(
        &self,
        session: Arc<RpcSessionCtx>,
        generation: Option<u64>,
        credential: String,
        grant_generation: u64,
        close_tx: watch::Sender<bool>,
    ) -> std::result::Result<(), ()> {
        let mut generations = self.local_ws_high_water.lock().await;
        let mut guard = self.local_companion_sessions.lock().await;

        if !self.store().chrome_digest_active(&credential).unwrap_or(false) {
            return Err(());
        }
        if let Some(gen) = generation {
            let high_water = generations.entry(credential.clone()).or_default();
            if gen <= *high_water {
                return Err(());
            }
            *high_water = gen;
            guard.retain(|entry| {
                if let Some(old_gen) = entry.generation {
                    if entry.credential == credential && old_gen < gen {
                        let _ = entry.close_tx.send(true);
                        return false;
                    }
                }
                true
            });
        }

        guard.retain(|cur| !Arc::ptr_eq(&cur.session, &session));
        guard.push(LocalCompanionEntry {
            session,
            generation,
            credential,
            grant_generation,
            close_tx,
        });
        Ok(())
    }

    // A permission edit invalidates the active socket even if Chrome is idle.
    pub async fn close_stale_companions(&self) -> Result<()> {
        let sessions = self.local_companion_sessions.lock().await;
        let current = self.store().get_grant(crate::store::LOCAL_COMPANION_CONNECTION_ID)?;
        for entry in sessions.iter() {
            if current.as_ref().map(|g| g.grant_generation) != Some(entry.grant_generation)
                || !self.store().chrome_digest_active(&entry.credential)? {
                entry.session.cancel_generation_turns(entry.grant_generation).await;
                let _ = entry.close_tx.send(true);
            }
        }
        Ok(())
    }

    pub async fn clear_local_companion_session_if_same(&self, session: &Arc<RpcSessionCtx>) {
        let mut guard = self.local_companion_sessions.lock().await;
        guard.retain(|cur| !Arc::ptr_eq(&cur.session, session));
    }

    /// Returns the most recent active local companion session that advertises
    /// consumer tools (so tool-less WS clients never clobber an active browser
    /// extension session), falling back to the most recent active local session.
    pub async fn local_companion_session(&self) -> Option<Arc<RpcSessionCtx>> {
        let sessions: Vec<Arc<RpcSessionCtx>> = self
            .local_companion_sessions
            .lock()
            .await
            .iter()
            .map(|e| e.session.clone())
            .collect();
        for s in sessions.iter().rev() {
            if !s.consumer_tools.lock().await.is_empty() {
                return Some(s.clone());
            }
        }
        sessions.last().cloned()
    }

    pub async fn local_companion_tool_names(&self) -> Vec<String> {
        let Some(session) = self.local_companion_session().await else {
            return Vec::new();
        };
        let names = session
            .consumer_tools
            .lock()
            .await
            .iter()
            .map(|t| t.name.clone())
            .collect();
        names
    }

    pub fn rpc(&self) -> &RpcEngine {
        &self.rpc
    }

    pub fn store(&self) -> &StateStore {
        self.rpc.store()
    }

    pub async fn refresh_providers(&self) -> Vec<DiscoveredProvider> {
        self.rpc.refresh_providers().await
    }

    pub async fn cached_providers(&self) -> Vec<DiscoveredProvider> {
        self.rpc.cached_providers().await
    }

    pub async fn filtered_providers_for_grant(&self, grant: &StoredGrant) -> Vec<ProviderInfo> {
        self.rpc.filtered_providers_for_grant(grant).await
    }

    pub async fn force_reconnect(self: &Arc<Self>, connection_id: &str) -> Result<()> {
        {
            let mut workers = self.workers.lock().await;
            if let Some(w) = workers.remove(connection_id) {
                let _ = w.stop_tx.send(true);
            }
        }
        self.reconcile_workers().await
    }

    pub async fn reconcile_workers(self: &Arc<Self>) -> Result<()> {
        let grants = self.store().list_remote_grants()?;
        let mut workers = self.workers.lock().await;

        let active_ids: HashMap<String, StoredGrant> = grants
            .into_iter()
            .filter(|g| g.status == "active" || g.status == "paused")
            .map(|g| (g.connection_id.clone(), g))
            .collect();

        let to_stop: Vec<String> = workers
            .keys()
            .filter(|id| !active_ids.contains_key(*id))
            .cloned()
            .collect();
        for id in to_stop {
            if let Some(w) = workers.remove(&id) {
                let _ = w.stop_tx.send(true);
            }
        }

        for (cid, grant) in active_ids {
            if !workers.contains_key(&cid) {
                let (stop_tx, stop_rx) = watch::channel(false);
                let connected = Arc::new(AtomicBool::new(false));
                let active_turns = Arc::new(AtomicU64::new(0));
                workers.insert(
                    cid.clone(),
                    BridgeWorkerHandle {
                        stop_tx,
                        connected: connected.clone(),
                        active_turns: active_turns.clone(),
                    },
                );
                let rt = self.clone();
                tokio::spawn(async move {
                    rt.run_connection_loop(grant.connection_id, stop_rx, connected, active_turns)
                        .await;
                });
            }
        }
        Ok(())
    }

    async fn run_connection_loop(
        self: Arc<Self>,
        connection_id: String,
        mut stop_rx: watch::Receiver<bool>,
        connected_flag: Arc<AtomicBool>,
        active_turns_counter: Arc<AtomicU64>,
    ) {
        let mut conn_generation: u64 = 0;
        let mut backoff_ms: u64 = 500;

        loop {
            if *stop_rx.borrow() {
                break;
            }
            let Ok(Some(grant)) = self.store().get_grant(&connection_id) else {
                break;
            };
            if grant.kernel_status() == ConnectionStatus::Revoked {
                break;
            }
            if let Some(exp) = grant.expires_at {
                if now_ms() >= exp {
                    eprintln!("[aslan:{connection_id}] grant expired locally; tearing down");
                    let _ = self.store().mark_grant_expired(&connection_id);
                    break;
                }
            }
            conn_generation = conn_generation.max(now_ms().max(0) as u64) + 1;

            let res = self
                .run_single_wss_session(
                    &grant,
                    conn_generation,
                    &mut stop_rx,
                    &connected_flag,
                    &active_turns_counter,
                )
                .await;
            connected_flag.store(false, Ordering::SeqCst);

            if *stop_rx.borrow() {
                break;
            }
            match res {
                Ok(SessionOutcome::Terminal) => break,
                Ok(SessionOutcome::Reconnect { reset_backoff }) => {
                    if reset_backoff {
                        backoff_ms = 500;
                    }
                }
                Err(err) => {
                    eprintln!(
                        "[aslan:{connection_id}] disconnected ({err}); reconnecting in {backoff_ms}ms"
                    );
                }
            }
            let jitter = (now_ms() as u64) % 300;
            let sleep_dur = std::time::Duration::from_millis(backoff_ms + jitter);
            tokio::select! {
                _ = tokio::time::sleep(sleep_dur) => {}
                _ = stop_rx.changed() => {
                    if *stop_rx.borrow() { break; }
                }
            }
            backoff_ms = (backoff_ms * 2).min(30_000);
        }
    }

    async fn run_single_wss_session(
        self: &Arc<Self>,
        initial_grant: &StoredGrant,
        conn_generation: u64,
        stop_rx: &mut watch::Receiver<bool>,
        connected_flag: &Arc<AtomicBool>,
        active_turns_counter: &Arc<AtomicU64>,
    ) -> Result<SessionOutcome> {
        let signing_key = self.store().load_signing_key(&initial_grant.connection_id)?;
        let (ws_stream, _) = tokio_tungstenite::connect_async(&initial_grant.ws_url)
            .await
            .with_context(|| format!("failed to connect WSS to {}", initial_grant.ws_url))?;
        let (mut ws_write, mut ws_read) = ws_stream.split();

        let (out_tx, mut out_rx) = mpsc::channel::<String>(256);
        let writer_task = tokio::spawn(async move {
            while let Some(txt) = out_rx.recv().await {
                if ws_write.send(Message::Text(txt.into())).await.is_err() {
                    break;
                }
            }
        });

        let session = Arc::new(RpcSessionCtx::new(
            initial_grant.connection_id.clone(),
            out_tx.clone(),
            active_turns_counter.clone(),
        ));
        let mut authed = false;
        let mut last_wall = std::time::SystemTime::now();
        let mut last_inbound = tokio::time::Instant::now();
        let mut heartbeat = tokio::time::interval(std::time::Duration::from_secs(30));

        // No `?` inside this loop so session cleanup below always runs unconditionally.
        let result: Result<SessionOutcome> = loop {
            tokio::select! {
                _ = stop_rx.changed() => {
                    if *stop_rx.borrow() {
                        break Ok(SessionOutcome::Terminal);
                    }
                }
                _ = heartbeat.tick() => {
                    let now_wall = std::time::SystemTime::now();
                    if let Ok(elapsed) = now_wall.duration_since(last_wall) {
                        if elapsed.as_secs() > 65 {
                            eprintln!(
                                "[aslan:{}] wall-clock sleep jump detected ({}s); reconnecting immediately",
                                initial_grant.connection_id,
                                elapsed.as_secs()
                            );
                            break Ok(SessionOutcome::Reconnect { reset_backoff: true });
                        }
                    }
                    last_wall = now_wall;

                    if last_inbound.elapsed() > std::time::Duration::from_secs(90) {
                        eprintln!(
                            "[aslan:{}] no inbound WS traffic for {}s; disconnecting stale socket",
                            initial_grant.connection_id,
                            last_inbound.elapsed().as_secs()
                        );
                        break Ok(SessionOutcome::Reconnect { reset_backoff: true });
                    }

                    let current = match self.store().get_grant(&initial_grant.connection_id) {
                        Ok(Some(g)) => g,
                        Ok(None) => initial_grant.clone(),
                        Err(e) => break Err(e),
                    };
                    if let Some(exp) = current.expires_at {
                        if now_ms() >= exp {
                            let _ = self.store().mark_grant_expired(&current.connection_id);
                            break Ok(SessionOutcome::Terminal);
                        }
                    }
                    let transition = socket_transition(
                        current.kernel_status(),
                        initial_grant.grant_generation,
                        current.grant_generation,
                    );
                    if transition == SocketTransition::Disconnect {
                        let terminal = current.kernel_status() == ConnectionStatus::Revoked;
                        break Ok(if terminal {
                            SessionOutcome::Terminal
                        } else {
                            SessionOutcome::Reconnect { reset_backoff: true }
                        });
                    }
                    if authed {
                        let providers = self.filtered_providers_for_grant(&current).await;
                        let state_str = if transition == SocketTransition::Pause { "paused" } else { "online" };
                        let status_msg = json!({
                            "jsonrpc": "2.0",
                            "method": "bridge.status",
                            "params": {
                                "connectionId": current.connection_id,
                                "state": state_str,
                                "activeTurns": active_turns_counter.load(Ordering::SeqCst),
                                "providers": providers,
                                "ts": now_ms()
                            }
                        });
                        let _ = out_tx.try_send(status_msg.to_string());
                    }
                }
                maybe_frame = ws_read.next() => {
                    let Some(frame_res) = maybe_frame else {
                        break Err(anyhow::anyhow!("socket closed by consumer"));
                    };
                    let frame = match frame_res {
                        Ok(f) => f,
                        Err(e) => break Err(e.into()),
                    };
                    let text = match frame {
                        Message::Close(Some(cf)) => {
                            if cf.code == CloseCode::Library(4003) {
                                let reason_lower = cf.reason.to_ascii_lowercase();
                                if reason_lower.contains("expired") {
                                    let _ = self.store().mark_grant_expired(&initial_grant.connection_id);
                                    eprintln!(
                                        "[aslan:{}] consumer closed with 4003 (expired); stopping permanently",
                                        initial_grant.connection_id
                                    );
                                } else {
                                    let _ = self.store().mark_grant_revoked_by_consumer(&initial_grant.connection_id);
                                    eprintln!(
                                        "[aslan:{}] consumer closed with 4003 (revoked); stopping permanently",
                                        initial_grant.connection_id
                                    );
                                }
                                break Ok(SessionOutcome::Terminal);
                            }
                            break Err(anyhow::anyhow!(
                                "socket closed by consumer (code={:?}, reason={})",
                                cf.code,
                                cf.reason
                            ));
                        }
                        Message::Close(None) => {
                            break Err(anyhow::anyhow!("socket closed by consumer"));
                        }
                        Message::Text(text) => {
                            last_inbound = tokio::time::Instant::now();
                            text
                        }
                        Message::Ping(_) | Message::Pong(_) | Message::Binary(_) => {
                            last_inbound = tokio::time::Instant::now();
                            continue;
                        }
                        _ => continue,
                    };
                    let Ok(msg) = serde_json::from_str::<Value>(&text) else { continue; };

                    // Response to our outgoing request (auth.verify or consumer.tool.call).
                    if msg.get("method").is_none() && msg.get("id").is_some() {
                        let id_str = match msg.get("id").unwrap() {
                            Value::String(s) => s.clone(),
                            other => other.to_string(),
                        };
                        if id_str == "auth_1" {
                            if let Some(err) = msg.get("error") {
                                let err_code = err.get("code").and_then(|v| v.as_i64());
                                let err_msg = err
                                    .get("message")
                                    .and_then(|v| v.as_str())
                                    .unwrap_or("")
                                    .to_ascii_lowercase();
                                let err_full = err.to_string().to_ascii_lowercase();
                                if err_msg.contains("connection_expired")
                                    || err_full.contains("connection_expired")
                                    || (err_code == Some(rpc_error::UNAUTHORIZED)
                                        && err_msg.contains("expired"))
                                {
                                    let _ = self.store().mark_grant_expired(&initial_grant.connection_id);
                                    eprintln!(
                                        "[aslan:{}] consumer reported connection_expired; stopping permanently",
                                        initial_grant.connection_id
                                    );
                                    break Ok(SessionOutcome::Terminal);
                                }
                                if err_msg.contains("connection_revoked")
                                    || err_full.contains("connection_revoked")
                                    || (err_code == Some(rpc_error::UNAUTHORIZED)
                                        && err_msg.contains("revoked"))
                                {
                                    let _ = self.store().mark_grant_revoked_by_consumer(&initial_grant.connection_id);
                                    eprintln!(
                                        "[aslan:{}] consumer reported connection_revoked; stopping permanently",
                                        initial_grant.connection_id
                                    );
                                    break Ok(SessionOutcome::Terminal);
                                }
                                break Err(anyhow::anyhow!("auth.verify rejected: {err}"));
                            }
                            authed = true;
                            connected_flag.store(true, Ordering::SeqCst);
                            self.rpc.register_session(&session).await;
                            if let Some(tools_val) = msg.pointer("/result/tools") {
                                if let Ok(parsed) = serde_json::from_value::<Vec<ToolSpec>>(tools_val.clone()) {
                                    *session.consumer_tools.lock().await = parsed;
                                }
                            }
                            eprintln!("[aslan] connected to {} ({})", initial_grant.app_name, initial_grant.origin);
                        } else if let Some(tx) = session.pending_tool_calls.lock().await.remove(&id_str) {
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

                    if method == "auth.challenge" {
                        let nonce = params.get("nonce").and_then(|v| v.as_str()).unwrap_or("");
                        let payload = auth_challenge_message(&initial_grant.origin, &initial_grant.connection_id, nonce);
                        let sig = signing_key.sign(&payload);
                        let sig_b64 = base64::engine::general_purpose::STANDARD.encode(sig.to_bytes());
                        let providers = self.filtered_providers_for_grant(initial_grant).await;
                        let verify = json!({
                            "jsonrpc": "2.0",
                            "id": "auth_1",
                            "method": "auth.verify",
                            "params": {
                                "connectionId": initial_grant.connection_id,
                                "generation": conn_generation,
                                "signature": sig_b64,
                                "hello": {
                                    "bridgeName": initial_grant.bridge_name,
                                    "platform": platform_name(),
                                    "providers": providers
                                }
                            }
                        });
                        let _ = out_tx.send(verify.to_string()).await;
                        continue;
                    }

                    if !authed {
                        continue;
                    }

                    let live_grant = match self.store().get_grant(&initial_grant.connection_id) {
                        Ok(Some(g)) => g,
                        Ok(None) => initial_grant.clone(),
                        Err(e) => break Err(e),
                    };
                    if let Some(exp) = live_grant.expires_at {
                        if now_ms() >= exp {
                            let _ = self.store().mark_grant_expired(&live_grant.connection_id);
                            break Ok(SessionOutcome::Terminal);
                        }
                    }
                    let transition = socket_transition(
                        live_grant.kernel_status(),
                        initial_grant.grant_generation,
                        live_grant.grant_generation,
                    );
                    if transition == SocketTransition::Disconnect {
                        let terminal = live_grant.kernel_status() == ConnectionStatus::Revoked;
                        break Ok(if terminal {
                            SessionOutcome::Terminal
                        } else {
                            SessionOutcome::Reconnect { reset_backoff: true }
                        });
                    }

                    let resp = self
                        .rpc
                        .handle_request(&live_grant, initial_grant.grant_generation, method, &params, &session)
                        .await;
                    send_rpc_response(&out_tx, rpc_id, resp).await;
                }
            }
        };

        session
            .cancel_generation_turns(initial_grant.grant_generation)
            .await;
        self.rpc.unregister_session(&session).await;
        writer_task.abort();
        result
    }

    pub async fn live_status(&self) -> Result<Value> {
        let grants = self.store().list_remote_grants()?;
        let workers = self.workers.lock().await;
        let items: Vec<Value> = grants
            .iter()
            .map(|g| {
                let (connected, active_turns) = workers
                    .get(&g.connection_id)
                    .map(|w| {
                        (
                            w.connected.load(Ordering::SeqCst),
                            w.active_turns.load(Ordering::SeqCst),
                        )
                    })
                    .unwrap_or((false, 0));
                json!({
                    "connectionId": g.connection_id,
                    "appName": g.app_name,
                    "origin": g.origin,
                    "account": g.account_subject,
                    "bridgeName": g.bridge_name,
                    "status": g.status,
                    "connected": connected,
                    "activeTurns": active_turns,
                    "allowedProviders": g.allowed_providers,
                    "allowedModels": g.allowed_models
                })
            })
            .collect();
        let web_url = self.web_url.lock().await.clone();
        Ok(json!({
            "pid": std::process::id(),
            "home": self.store().home().display().to_string(),
            "webEnabled": self.web_enabled,
            "webUrl": web_url,
            "connections": items
        }))
    }
}

#[derive(Debug, Clone, Copy)]
pub struct DaemonOptions {
    pub web_port: Option<u16>,
    pub open_browser: bool,
    pub service_mode: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReadyControlPanel {
    pub pid: Option<u64>,
    pub base_url: String,
    pub authenticated_url: String,
}

fn is_loopback_http_url(url: &str) -> bool {
    url.starts_with("http://127.0.0.1:") || url.starts_with("http://localhost:")
}

fn read_panel_token(home: &std::path::Path) -> Option<String> {
    std::fs::read_to_string(home.join("panel-token"))
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| s.len() >= 16)
}

fn read_runtime_meta(home: &std::path::Path) -> Option<(Option<u64>, Option<String>)> {
    let runtime_raw = std::fs::read_to_string(home.join("runtime.json")).ok()?;
    let runtime: Value = serde_json::from_str(&runtime_raw).ok()?;
    let pid = runtime.get("pid").and_then(|v| v.as_u64());
    let web_url = runtime
        .get("webUrl")
        .and_then(|v| v.as_str())
        .map(|s| s.trim_end_matches('/').to_string())
        .filter(|u| is_loopback_http_url(u));
    Some((pid, web_url))
}

pub fn running_control_panel_url(home: &std::path::Path) -> Option<(Option<u64>, String)> {
    let (pid, web_url) = read_runtime_meta(home)?;
    let web_url = web_url?;
    let token = read_panel_token(home)?;
    Some((pid, format!("{web_url}/?token={token}")))
}

fn parse_loopback_socket_addr(base_url: &str) -> Option<(String, u16)> {
    let parsed = url::Url::parse(base_url).ok()?;
    if parsed.scheme() != "http" {
        return None;
    }
    let host = parsed.host_str()?;
    if host != "127.0.0.1" && host != "localhost" {
        return None;
    }
    let port = parsed.port()?;
    Some((host.to_string(), port))
}

async fn wait_for_ipc_shutdown(shutdown_rx: &mut watch::Receiver<bool>) {
    loop {
        if *shutdown_rx.borrow() {
            return;
        }
        if shutdown_rx.changed().await.is_err() {
            std::future::pending::<()>().await;
        }
    }
}

struct DaemonCleanupGuard {
    home: std::path::PathBuf,
    ipc_path: std::path::PathBuf,
}

impl Drop for DaemonCleanupGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.ipc_path);
        let _ = std::fs::remove_file(self.home.join("runtime.json"));
        let _ = std::fs::remove_file(self.home.join("panel-token"));
    }
}

pub async fn run_daemon(store: StateStore, opts: DaemonOptions) -> Result<()> {
    let home = store.home().to_path_buf();
    let Some(_lock) = DaemonLock::try_acquire(&home)? else {
        if opts.service_mode {
            println!("Aslan daemon is already running for {}.", home.display());
            return Ok(());
        }
        if opts.web_port.is_some() {
            if let Some((pid, panel_url)) = running_control_panel_url(&home) {
                match pid {
                    Some(p) => println!(
                        "Aslan daemon is already running (pid {p}, home: {}).",
                        home.display()
                    ),
                    None => println!("Aslan daemon is already running for {}.", home.display()),
                }
                println!("Local Control Panel: {panel_url}");
                if opts.open_browser && std::env::var_os("ASLAN_NO_OPEN").is_none() {
                    let _ = open_in_browser(&panel_url);
                }
                return Ok(());
            }
            println!(
                "Aslan daemon is already running for {} (without --web Control Panel).",
                home.display()
            );
            println!("Stop the existing daemon and restart with `aslan --web` to enable the Control Panel.");
            return Ok(());
        }
        println!("Aslan daemon is already running for {}.", home.display());
        return Ok(());
    };

    let _ = store.ensure_local_companion_grant()?;
    if let Ok(recovered) = store.recover_interrupted_turns() {
        if recovered > 0 {
            eprintln!("[aslan] recovered {recovered} interrupted turn(s) from previous run");
        }
    }

    #[cfg(unix)]
    let (listener, ipc_cleanup_path) = {
        let sock_path = home.join("daemon.sock");
        let _ = std::fs::remove_file(&sock_path);
        let listener = UnixListener::bind(&sock_path)?;
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&sock_path, std::fs::Permissions::from_mode(0o600));
        (listener, sock_path)
    };
    #[cfg(not(unix))]
    let (tcp_listener, ipc_secret, ipc_cleanup_path) = bind_daemon_tcp_ipc(&home).await?;

    let _cleanup_guard = DaemonCleanupGuard {
        home: home.clone(),
        ipc_path: ipc_cleanup_path,
    };

    let _ = std::fs::remove_file(home.join("panel-token"));
    let runtime_meta = json!({
        "pid": std::process::id(),
        "version": env!("CARGO_PKG_VERSION"),
        "startedAt": now_ms(),
        "webEnabled": opts.web_port.is_some()
    });
    write_private_file(
        &home.join("runtime.json"),
        &serde_json::to_vec_pretty(&runtime_meta)?,
    )?;

    let rt = DaemonRuntime::new_with_web(store.clone(), opts.web_port.is_some());
    let (shutdown_tx, mut shutdown_rx) = watch::channel(false);

    // Start local daemon IPC early so status/open/uninstall can observe startup and request clean shutdown.
    let rt_ipc = rt.clone();
    let shutdown_tx_ipc = shutdown_tx.clone();
    #[cfg(unix)]
    let ipc_task = tokio::spawn(async move {
        while let Ok((stream, _)) = listener.accept().await {
            let rt = rt_ipc.clone();
            let shutdown_tx = shutdown_tx_ipc.clone();
            tokio::spawn(async move {
                let (r, mut w) = stream.into_split();
                let mut lines = BufReader::new(r).lines();
                if let Ok(Some(line)) = lines.next_line().await {
                    let cmd: Value = serde_json::from_str(&line).unwrap_or(json!({}));
                    let (resp, trigger_shutdown) = handle_ipc_op(&rt, &cmd).await;
                    let mut out = resp.to_string();
                    out.push('\n');
                    let _ = w.write_all(out.as_bytes()).await;
                    let _ = w.flush().await;
                    if trigger_shutdown {
                        let _ = shutdown_tx.send(true);
                    }
                }
            });
        }
    });
    #[cfg(not(unix))]
    let ipc_task = spawn_daemon_tcp_ipc_loop(tcp_listener, ipc_secret, rt_ipc, shutdown_tx_ipc);

    let found = rt.refresh_providers().await;
    let ready_names: Vec<&str> = found
        .iter()
        .filter(|p| p.ready)
        .map(|p| p.info.id.as_str())
        .collect();
    println!(
        "Aslan daemon started (pid {}, home: {}, ready providers: [{}]).",
        std::process::id(),
        home.display(),
        ready_names.join(", ")
    );

    if let Some(port) = opts.web_port {
        let panel_url = crate::control::start_control_panel(rt.clone(), store.clone(), port).await?;
        let base_web_url = panel_url
            .split('?')
            .next()
            .unwrap_or(&panel_url)
            .trim_end_matches('/')
            .to_string();
        let updated_meta = json!({
            "pid": std::process::id(),
            "version": env!("CARGO_PKG_VERSION"),
            "startedAt": now_ms(),
            "webEnabled": true,
            "webUrl": base_web_url
        });
        let _ = write_private_file(
            &home.join("runtime.json"),
            &serde_json::to_vec_pretty(&updated_meta)?,
        );
        rt.set_web_url(base_web_url.clone()).await;
        if opts.service_mode {
            println!(
                "Local Control Panel listening on {base_web_url} (run `aslan service open` to open it)."
            );
        } else {
            println!("Local Control Panel: {panel_url}");
            if port != 0 && opts.open_browser && std::env::var_os("ASLAN_NO_OPEN").is_none() {
                let _ = open_in_browser(&panel_url);
            }
        }
    }

    rt.reconcile_workers().await?;

    #[cfg(unix)]
    {
        use tokio::signal::unix::{signal, SignalKind};
        let mut sigterm = signal(SignalKind::terminate()).ok();
        tokio::select! {
            _ = tokio::signal::ctrl_c() => {}
            _ = async {
                if let Some(ref mut s) = sigterm {
                    let _ = s.recv().await;
                } else {
                    std::future::pending::<()>().await;
                }
            } => {}
            _ = wait_for_ipc_shutdown(&mut shutdown_rx) => {}
        }
    }
    #[cfg(not(unix))]
    {
        tokio::select! {
            _ = tokio::signal::ctrl_c() => {}
            _ = wait_for_ipc_shutdown(&mut shutdown_rx) => {}
        }
    }

    ipc_task.abort();
    println!("\nShutting down Aslan daemon...");
    Ok(())
}

async fn handle_ipc_op(rt: &Arc<DaemonRuntime>, cmd: &Value) -> (Value, bool) {
    let op = cmd.get("op").and_then(|v| v.as_str()).unwrap_or("");
    match op {
        "status" => (
            rt.live_status()
                .await
                .unwrap_or_else(|e| json!({ "error": e.to_string() })),
            false,
        ),
        "shutdown" => (
            json!({ "ok": true, "pid": std::process::id() }),
            true,
        ),
        "threads_changed" => (
            match rt.close_stale_companions().await {
                Ok(()) => json!({ "ok": true }),
                Err(e) => json!({ "ok": false, "error": e.to_string() }),
            },
            false,
        ),
        "reconcile" => {
            let _ = rt.refresh_providers().await;
            (
                match rt.reconcile_workers().await {
                    Ok(_) => json!({ "ok": true }),
                    Err(e) => json!({ "ok": false, "error": e.to_string() }),
                },
                false,
            )
        }
        _ => (json!({ "ok": false, "error": "unknown_ipc_op" }), false),
    }
}

fn homes_match(expected: &std::path::Path, reported: &str) -> bool {
    let reported_path = std::path::Path::new(reported);
    if expected == reported_path {
        return true;
    }
    match (std::fs::canonicalize(expected), std::fs::canonicalize(reported_path)) {
        (Ok(a), Ok(b)) => a == b,
        _ => false,
    }
}

/// Cleanly stops any running Aslan daemon holding `home/daemon.lock` via authenticated IPC
/// `shutdown` (falling back to signaling a verified PID if an older daemon binary does not
/// implement `shutdown`). Returns `Ok(true)` if a running daemon was stopped, `Ok(false)` if none
/// was running.
pub async fn stop_running_daemon(
    home: &std::path::Path,
    timeout: std::time::Duration,
) -> Result<bool> {
    if !home.exists() {
        return Ok(false);
    }
    if let Some(lock) = DaemonLock::try_acquire(home)? {
        drop(lock);
        return Ok(false);
    }

    let deadline = tokio::time::Instant::now() + timeout;
    let mut signaled_legacy_pid = false;

    while tokio::time::Instant::now() < deadline {
        if let Some(lock) = DaemonLock::try_acquire(home)? {
            drop(lock);
            return Ok(true);
        }

        if let Some(resp) = send_daemon_ipc(home, &json!({ "op": "shutdown" })).await {
            if resp.get("ok").and_then(|v| v.as_bool()) == Some(true) {
                while tokio::time::Instant::now() < deadline {
                    if let Some(lock) = DaemonLock::try_acquire(home)? {
                        drop(lock);
                        return Ok(true);
                    }
                    tokio::time::sleep(std::time::Duration::from_millis(50)).await;
                }
                break;
            }
            if !signaled_legacy_pid
                && resp.get("error").and_then(|v| v.as_str()) == Some("unknown_ipc_op")
            {
                if let Some(status) = send_daemon_ipc(home, &json!({ "op": "status" })).await {
                    let reported_home = status.get("home").and_then(|v| v.as_str()).unwrap_or("");
                    let pid = status
                        .get("pid")
                        .and_then(|v| v.as_u64())
                        .and_then(|p| u32::try_from(p).ok());
                    if let Some(pid) = pid {
                        if homes_match(home, reported_home) && terminate_single_process(pid) {
                            signaled_legacy_pid = true;
                        }
                    }
                }
            }
        }

        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }

    if let Some(lock) = DaemonLock::try_acquire(home)? {
        drop(lock);
        return Ok(true);
    }

    anyhow::bail!(
        "An existing Aslan daemon for {} is still running and did not exit within {}s.",
        home.display(),
        timeout.as_secs().max(1)
    )
}

/// Waits briefly for a running Aslan daemon and its local loopback Control Panel to be ready,
/// returning its verified loopback base URL and authenticated entry URL.
pub async fn wait_for_control_panel_ready(
    home: &std::path::Path,
    timeout: std::time::Duration,
) -> Result<ReadyControlPanel> {
    let deadline = tokio::time::Instant::now() + timeout;

    loop {
        if let Some(status) = send_daemon_ipc(home, &json!({ "op": "status" })).await {
            let pid = status.get("pid").and_then(|v| v.as_u64());
            if status.get("webEnabled").and_then(|v| v.as_bool()) == Some(false) {
                anyhow::bail!(
                    "Aslan daemon is running (pid {}) without the local Control Panel (--web). \
                     Run `aslan service install` or restart with `aslan --web`.",
                    pid.unwrap_or(0)
                );
            }

            let ipc_web_url = status
                .get("webUrl")
                .and_then(|v| v.as_str())
                .map(|s| s.trim_end_matches('/').to_string())
                .filter(|u| is_loopback_http_url(u));

            let candidate_base = ipc_web_url.or_else(|| {
                let (meta_pid, meta_url) = read_runtime_meta(home)?;
                if pid.is_some() && meta_pid.is_some() && meta_pid != pid {
                    return None;
                }
                meta_url
            });

            if let (Some(base_url), Some(token)) = (candidate_base, read_panel_token(home)) {
                if let Some((host, port)) = parse_loopback_socket_addr(&base_url) {
                    let probe = tokio::time::timeout(
                        std::time::Duration::from_millis(500),
                        TcpStream::connect((host.as_str(), port)),
                    )
                    .await;
                    if matches!(probe, Ok(Ok(_))) {
                        return Ok(ReadyControlPanel {
                            pid,
                            authenticated_url: format!("{base_url}/?token={token}"),
                            base_url,
                        });
                    }
                }
            }
        }

        if tokio::time::Instant::now() >= deadline {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    }

    let daemon_running = if home.exists() {
        match DaemonLock::try_acquire(home) {
            Ok(Some(lock)) => {
                drop(lock);
                false
            }
            Ok(None) => true,
            Err(_) => false,
        }
    } else {
        false
    };

    if !daemon_running {
        anyhow::bail!(
            "Aslan service is not running for {}. Run `aslan service install` (or `aslan --web`) first.",
            home.display()
        );
    }

    anyhow::bail!(
        "Aslan daemon is running for {}, but the local Control Panel did not become ready within {}s. \
         Check `{}` for errors.",
        home.display(),
        timeout.as_secs().max(1),
        home.join("daemon.stderr.log").display()
    )
}

#[cfg(any(not(unix), test))]
const DAEMON_IPC_META_FILE: &str = "daemon-ipc.json";

#[cfg(any(not(unix), test))]
async fn bind_daemon_tcp_ipc(
    home: &std::path::Path,
) -> Result<(TcpListener, String, std::path::PathBuf)> {
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let port = listener.local_addr()?.port();
    let secret = format!(
        "{}{}",
        uuid::Uuid::new_v4().simple(),
        uuid::Uuid::new_v4().simple()
    );
    let meta_path = home.join(DAEMON_IPC_META_FILE);
    let meta = json!({
        "port": port,
        "secret": secret,
        "pid": std::process::id()
    });
    write_private_file(&meta_path, &serde_json::to_vec_pretty(&meta)?)?;
    Ok((listener, secret, meta_path))
}

#[cfg(any(not(unix), test))]
fn spawn_daemon_tcp_ipc_loop(
    listener: TcpListener,
    ipc_secret: String,
    rt_ipc: Arc<DaemonRuntime>,
    shutdown_tx_ipc: watch::Sender<bool>,
) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        while let Ok((stream, _)) = listener.accept().await {
            let rt = rt_ipc.clone();
            let expected_secret = ipc_secret.clone();
            let shutdown_tx = shutdown_tx_ipc.clone();
            tokio::spawn(async move {
                let (r, mut w) = stream.into_split();
                let mut lines = BufReader::new(r).lines();
                let Ok(Ok(Some(line))) =
                    tokio::time::timeout(std::time::Duration::from_secs(5), lines.next_line())
                        .await
                else {
                    return;
                };
                let cmd: Value = serde_json::from_str(&line).unwrap_or(json!({}));
                let authorized = cmd
                    .get("secret")
                    .and_then(|v| v.as_str())
                    .is_some_and(|s| s == expected_secret);
                let (resp, trigger_shutdown) = if authorized {
                    handle_ipc_op(&rt, &cmd).await
                } else {
                    (json!({ "ok": false, "error": "unauthorized" }), false)
                };
                let mut out = resp.to_string();
                out.push('\n');
                let _ = w.write_all(out.as_bytes()).await;
                let _ = w.flush().await;
                if trigger_shutdown {
                    let _ = shutdown_tx.send(true);
                }
            });
        }
    })
}

#[cfg(any(not(unix), test))]
async fn send_daemon_ipc_tcp(home: &std::path::Path, req_body: &Value) -> Option<Value> {
    let raw = std::fs::read_to_string(home.join(DAEMON_IPC_META_FILE)).ok()?;
    let meta: Value = serde_json::from_str(&raw).ok()?;
    let port = meta.get("port").and_then(|v| v.as_u64())? as u16;
    let secret = meta.get("secret").and_then(|v| v.as_str())?;
    let stream = tokio::time::timeout(
        std::time::Duration::from_secs(2),
        TcpStream::connect(("127.0.0.1", port)),
    )
    .await
    .ok()?
    .ok()?;
    let (r, mut w) = stream.into_split();
    let mut payload = req_body.clone();
    if let Some(obj) = payload.as_object_mut() {
        obj.insert("secret".into(), Value::String(secret.to_string()));
    } else {
        payload = json!({ "secret": secret });
    }
    let req = format!("{payload}\n");
    w.write_all(req.as_bytes()).await.ok()?;
    let mut lines = BufReader::new(r).lines();
    let line = tokio::time::timeout(std::time::Duration::from_secs(5), lines.next_line())
        .await
        .ok()?
        .ok()??;
    serde_json::from_str(&line).ok()
}

pub async fn send_daemon_ipc(home: &std::path::Path, req_body: &Value) -> Option<Value> {
    #[cfg(unix)]
    {
        let sock = home.join("daemon.sock");
        let stream = UnixStream::connect(&sock).await.ok()?;
        let (r, mut w) = stream.into_split();
        let req = format!("{}\n", req_body);
        w.write_all(req.as_bytes()).await.ok()?;
        let mut lines = BufReader::new(r).lines();
        let line = lines.next_line().await.ok()??;
        serde_json::from_str(&line).ok()
    }
    #[cfg(not(unix))]
    {
        send_daemon_ipc_tcp(home, req_body).await
    }
}

#[cfg(any(target_os = "windows", test))]
fn is_safe_cmd_start_url(url: &str) -> bool {
    (url.starts_with("http://") || url.starts_with("https://"))
        && !url.chars().any(|c| {
            c.is_control()
                || matches!(c, '&' | '|' | '<' | '>' | '^' | '%' | '"' | '!' | ' ')
        })
}

pub fn open_in_browser(url: &str) -> Result<()> {
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg(url)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
            .context("failed to launch browser via `open`")?;
        Ok(())
    }
    #[cfg(target_os = "linux")]
    {
        std::process::Command::new("xdg-open")
            .arg(url)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
            .context("failed to launch browser via `xdg-open`")?;
        Ok(())
    }
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let spawned = if is_safe_cmd_start_url(url) {
            std::process::Command::new("cmd")
                .args(["/C", "start", "", url])
                .creation_flags(CREATE_NO_WINDOW)
                .stdin(std::process::Stdio::null())
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .spawn()
                .is_ok()
        } else {
            false
        };
        if !spawned {
            std::process::Command::new("rundll32.exe")
                .args(["url.dll,FileProtocolHandler", url])
                .stdin(std::process::Stdio::null())
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .spawn()
                .context("failed to launch browser via Windows shell handler")?;
        }
        Ok(())
    }
    #[cfg(not(any(target_os = "macos", target_os = "linux", target_os = "windows")))]
    {
        let _ = url;
        anyhow::bail!("automatic browser launch is not supported on this platform")
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::platform::create_private_temp_dir;

    #[test]
    fn running_control_panel_url_reads_loopback_url_and_token() {
        let dir = create_private_temp_dir("aslan-daemon-url-test").unwrap();
        assert!(running_control_panel_url(&dir).is_none());

        write_private_file(&dir.join("panel-token"), b"0123456789abcdef0123456789abcdef\n")
            .unwrap();
        write_private_file(
            &dir.join("runtime.json"),
            br#"{"pid":1234,"webUrl":"http://127.0.0.1:4311"}"#,
        )
        .unwrap();
        let (pid, url) = running_control_panel_url(&dir).unwrap();
        assert_eq!(pid, Some(1234));
        assert_eq!(url, "http://127.0.0.1:4311/?token=0123456789abcdef0123456789abcdef");

        // Rejects non-loopback URLs cleanly.
        write_private_file(
            &dir.join("runtime.json"),
            br#"{"pid":1234,"webUrl":"https://evil.example.com"}"#,
        )
        .unwrap();
        assert!(running_control_panel_url(&dir).is_none());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn connection_loop_terminates_permanently_on_close_4003_and_local_expiry() {
        use aslan_protocol::IsolationTier;
        use tokio::net::TcpListener;
        use tokio_tungstenite::tungstenite::protocol::CloseFrame;

        let dir = create_private_temp_dir("aslan-daemon-4003-test").unwrap();
        let store = StateStore::open(&dir).unwrap();
        let rt = DaemonRuntime::new(store.clone());

        // 1. Mock consumer server that closes with 4003 (connection_expired) after handshake.
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let connect_count = Arc::new(AtomicU64::new(0));
        let connect_count_srv = connect_count.clone();
        let server = tokio::spawn(async move {
            if let Ok((stream, _)) = listener.accept().await {
                connect_count_srv.fetch_add(1, Ordering::SeqCst);
                let mut ws = tokio_tungstenite::accept_async(stream).await.unwrap();
                let _ = ws
                    .send(Message::Close(Some(CloseFrame {
                        code: CloseCode::Library(4003),
                        reason: "connection_expired".into(),
                    })))
                    .await;
            }
        });

        let (sk, _) = store.generate_keypair();
        store.save_signing_key("conn_4003", &sk).unwrap();
        store
            .insert_grant(&StoredGrant {
                local_id: 0,
                connection_id: "conn_4003".into(),
                origin: format!("http://127.0.0.1:{port}"),
                ws_url: format!("ws://127.0.0.1:{port}/aslan/ws"),
                app_name: "Test 4003".into(),
                account_subject: "user@test".into(),
                bridge_name: "Dev".into(),
                status: "active".into(),
                grant_generation: 1,
                max_isolation_tier: IsolationTier::ToolsOnly,
                allowed_providers: vec!["codex".into()],
                allowed_models: vec!["*".into()],
                allowed_threads: vec![],
                allow_consumer_tools: true,
                created_at: now_ms(),
                expires_at: None,
            })
            .unwrap();

        let (_stop_tx, stop_rx) = watch::channel(false);
        let connected = Arc::new(AtomicBool::new(false));
        let active_turns = Arc::new(AtomicU64::new(0));
        tokio::time::timeout(
            std::time::Duration::from_secs(3),
            rt.clone().run_connection_loop(
                "conn_4003".into(),
                stop_rx,
                connected,
                active_turns,
            ),
        )
        .await
        .expect("connection loop should terminate immediately on 4003 without retrying");

        server.await.unwrap();
        assert_eq!(connect_count.load(Ordering::SeqCst), 1);
        let g = store.get_grant("conn_4003").unwrap().unwrap();
        assert_eq!(g.status, "expired");
        assert!(store.load_signing_key("conn_4003").is_err());

        // 2. Grant already past `expires_at` tears down before dialing.
        let (sk2, _) = store.generate_keypair();
        store.save_signing_key("conn_ttl_past", &sk2).unwrap();
        store
            .insert_grant(&StoredGrant {
                local_id: 0,
                connection_id: "conn_ttl_past".into(),
                origin: "http://127.0.0.1:9".into(),
                ws_url: "ws://127.0.0.1:9/aslan/ws".into(),
                app_name: "Past TTL".into(),
                account_subject: "user@test".into(),
                bridge_name: "Dev".into(),
                status: "active".into(),
                grant_generation: 1,
                max_isolation_tier: IsolationTier::ToolsOnly,
                allowed_providers: vec!["codex".into()],
                allowed_models: vec!["*".into()],
                allowed_threads: vec![],
                allow_consumer_tools: true,
                created_at: now_ms() - 10_000,
                expires_at: Some(now_ms() - 1_000),
            })
            .unwrap();

        let (_stop_tx2, stop_rx2) = watch::channel(false);
        tokio::time::timeout(
            std::time::Duration::from_secs(2),
            rt.clone().run_connection_loop(
                "conn_ttl_past".into(),
                stop_rx2,
                Arc::new(AtomicBool::new(false)),
                Arc::new(AtomicU64::new(0)),
            ),
        )
        .await
        .expect("expired grant should exit immediately without dialing");

        let g2 = store.get_grant("conn_ttl_past").unwrap().unwrap();
        assert_eq!(g2.status, "expired");
        assert!(store.load_signing_key("conn_ttl_past").is_err());

        // 3. auth.verify returning -32001 connection_revoked marks revoked and stops permanently.
        let listener3 = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port3 = listener3.local_addr().unwrap().port();
        let connect_count3 = Arc::new(AtomicU64::new(0));
        let connect_count3_srv = connect_count3.clone();
        let server3 = tokio::spawn(async move {
            if let Ok((stream, _)) = listener3.accept().await {
                connect_count3_srv.fetch_add(1, Ordering::SeqCst);
                let mut ws = tokio_tungstenite::accept_async(stream).await.unwrap();
                let _ = ws
                    .send(Message::Text(
                        json!({
                            "jsonrpc": "2.0",
                            "method": "auth.challenge",
                            "params": { "nonce": "abc123" }
                        })
                        .to_string()
                        .into(),
                    ))
                    .await;
                let _ = ws.next().await; // read auth.verify
                let _ = ws
                    .send(Message::Text(
                        json!({
                            "jsonrpc": "2.0",
                            "id": "auth_1",
                            "error": { "code": rpc_error::UNAUTHORIZED, "message": "connection_revoked" }
                        })
                        .to_string()
                        .into(),
                    ))
                    .await;
            }
        });

        let (sk3, _) = store.generate_keypair();
        store.save_signing_key("conn_rev_auth", &sk3).unwrap();
        store
            .insert_grant(&StoredGrant {
                local_id: 0,
                connection_id: "conn_rev_auth".into(),
                origin: format!("http://127.0.0.1:{port3}"),
                ws_url: format!("ws://127.0.0.1:{port3}/aslan/ws"),
                app_name: "Test Revoked Auth".into(),
                account_subject: "user@test".into(),
                bridge_name: "Dev".into(),
                status: "active".into(),
                grant_generation: 1,
                max_isolation_tier: IsolationTier::ToolsOnly,
                allowed_providers: vec!["codex".into()],
                allowed_models: vec!["*".into()],
                allowed_threads: vec![],
                allow_consumer_tools: true,
                created_at: now_ms(),
                expires_at: None,
            })
            .unwrap();

        let (_stop_tx3, stop_rx3) = watch::channel(false);
        tokio::time::timeout(
            std::time::Duration::from_secs(3),
            rt.run_connection_loop(
                "conn_rev_auth".into(),
                stop_rx3,
                Arc::new(AtomicBool::new(false)),
                Arc::new(AtomicU64::new(0)),
            ),
        )
        .await
        .expect("auth.verify connection_revoked should exit immediately without retrying");
        server3.await.unwrap();
        assert_eq!(connect_count3.load(Ordering::SeqCst), 1);
        let g3 = store.get_grant("conn_rev_auth").unwrap().unwrap();
        assert_eq!(g3.status, "revoked");
        assert!(store.load_signing_key("conn_rev_auth").is_err());

        drop(store);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn daemon_tcp_ipc_enforces_secret_and_dispatches_status() {
        let dir = create_private_temp_dir("aslan-daemon-tcp-ipc-test").unwrap();
        let store = StateStore::open(&dir).unwrap();
        let rt = DaemonRuntime::new(store.clone());

        let (listener, secret, meta_path) = bind_daemon_tcp_ipc(&dir).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let (shutdown_tx, shutdown_rx) = watch::channel(false);
        let handle = spawn_daemon_tcp_ipc_loop(listener, secret, rt.clone(), shutdown_tx);

        // Authorized request succeeds.
        let status = send_daemon_ipc_tcp(&dir, &json!({ "op": "status" }))
            .await
            .expect("status response over TCP IPC");
        assert_eq!(
            status.get("pid").and_then(|v| v.as_u64()),
            Some(std::process::id() as u64)
        );
        assert!(status.get("connections").and_then(|v| v.as_array()).is_some());

        // Wrong secret is rejected.
        let stream = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        let (r, mut w) = stream.into_split();
        w.write_all(b"{\"op\":\"status\",\"secret\":\"wrong\"}\n")
            .await
            .unwrap();
        let mut lines = BufReader::new(r).lines();
        let bad_line = lines.next_line().await.unwrap().unwrap();
        let bad_resp: Value = serde_json::from_str(&bad_line).unwrap();
        assert_eq!(bad_resp["ok"], false);
        assert_eq!(bad_resp["error"], "unauthorized");
        assert!(!*shutdown_rx.borrow());

        // Authorized shutdown triggers shutdown channel cleanly.
        let shut = send_daemon_ipc_tcp(&dir, &json!({ "op": "shutdown" }))
            .await
            .expect("shutdown response over TCP IPC");
        assert_eq!(shut["ok"], true);
        assert!(*shutdown_rx.borrow());

        handle.abort();
        let _ = handle.await;
        let _ = std::fs::remove_file(&meta_path);
        drop(rt);
        drop(store);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn windows_browser_url_safety_check_accepts_panel_url_and_rejects_metachars() {
        assert!(is_safe_cmd_start_url(
            "http://127.0.0.1:4311/?token=0123456789abcdef0123456789abcdef"
        ));
        assert!(!is_safe_cmd_start_url("http://127.0.0.1:4311/?a=1&b=2"));
        assert!(!is_safe_cmd_start_url("file:///C:/Windows/win.ini"));
        assert!(!is_safe_cmd_start_url("http://127.0.0.1:4311/?x=%PATH%"));
    }

    #[tokio::test]
    async fn service_daemon_readiness_dedup_and_clean_shutdown_in_isolated_home() {
        let dir = create_private_temp_dir("aslan-daemon-svc-lifecycle").unwrap();

        // 1. Not running -> wait_for_control_panel_ready fails with actionable message.
        let not_running =
            wait_for_control_panel_ready(&dir, std::time::Duration::from_millis(250))
                .await
                .unwrap_err();
        assert!(not_running.to_string().contains("not running"));
        assert!(!stop_running_daemon(&dir, std::time::Duration::from_secs(1))
            .await
            .unwrap());

        // 2. Start daemon without --web -> wait_for_control_panel_ready fails fast,
        //    then stop_running_daemon stops it cleanly for upgrade handoff.
        let store1 = StateStore::open(&dir).unwrap();
        let d1 = tokio::spawn(run_daemon(
            store1,
            DaemonOptions {
                web_port: None,
                open_browser: false,
                service_mode: true,
            },
        ));
        let no_web_err =
            wait_for_control_panel_ready(&dir, std::time::Duration::from_secs(10))
                .await
                .unwrap_err();
        assert!(
            no_web_err.to_string().contains("without the local Control Panel"),
            "unexpected error: {no_web_err}"
        );
        assert!(stop_running_daemon(&dir, std::time::Duration::from_secs(5))
            .await
            .unwrap());
        d1.await.unwrap().unwrap();
        assert!(!dir.join("runtime.json").exists());

        // 3. Start daemon in --service mode with --web on ephemeral port.
        let store2 = StateStore::open(&dir).unwrap();
        let d2 = tokio::spawn(run_daemon(
            store2,
            DaemonOptions {
                web_port: Some(0),
                open_browser: false,
                service_mode: true,
            },
        ));

        let ready = wait_for_control_panel_ready(&dir, std::time::Duration::from_secs(15))
            .await
            .expect("service daemon control panel should become ready");
        assert_eq!(ready.pid, Some(std::process::id() as u64));
        assert!(ready.base_url.starts_with("http://127.0.0.1:"));
        assert!(ready.authenticated_url.starts_with(&format!("{}/?token=", ready.base_url)));

        // runtime.json must never store the panel token.
        let runtime_raw = std::fs::read_to_string(dir.join("runtime.json")).unwrap();
        let token = std::fs::read_to_string(dir.join("panel-token"))
            .unwrap()
            .trim()
            .to_string();
        assert!(!runtime_raw.contains(&token));

        // 4. Duplicate daemon attempt exits cleanly without clobbering panel-token.
        let store_dup = StateStore::open(&dir).unwrap();
        run_daemon(
            store_dup,
            DaemonOptions {
                web_port: Some(0),
                open_browser: false,
                service_mode: true,
            },
        )
        .await
        .unwrap();
        assert_eq!(
            std::fs::read_to_string(dir.join("panel-token"))
                .unwrap()
                .trim(),
            token
        );

        // 5. Authenticated control panel URL exchanges token into cookie with 302 redirect.
        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .unwrap();
        let resp = client.get(&ready.authenticated_url).send().await.unwrap();
        assert_eq!(resp.status(), reqwest::StatusCode::FOUND);
        let set_cookie = resp
            .headers()
            .get(reqwest::header::SET_COOKIE)
            .unwrap()
            .to_str()
            .unwrap();
        assert!(set_cookie.contains("aslan_ctl="));
        assert!(set_cookie.contains("HttpOnly"));

        // 6. Clean IPC shutdown removes runtime metadata, token, and IPC endpoint.
        assert!(stop_running_daemon(&dir, std::time::Duration::from_secs(5))
            .await
            .unwrap());
        d2.await.unwrap().unwrap();
        assert!(!dir.join("runtime.json").exists());
        assert!(!dir.join("panel-token").exists());
        assert!(DaemonLock::try_acquire(&dir).unwrap().is_some());

        let _ = std::fs::remove_dir_all(&dir);
    }
}

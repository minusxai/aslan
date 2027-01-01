//! Unified Aslan JSON-RPC 2.0 protocol engine.
//!
//! Used identically by BOTH:
//!   1. Remote outbound WSS consumers (`daemon/mod.rs`), and
//!   2. Local loopback WebSocket companions (`control/mod.rs` → `ws://127.0.0.1:<port>/aslan/ws`).
//!
//! Every operation obtains an unforgeable `policy_kernel::Permit` before taking effect.

use aslan_protocol::{rpc_error, IsolationTier, ModelInfo, ProviderInfo, ToolSpec};
use policy_kernel::{
    authorize, transition_turn, turn_is_terminal, ActionKind, AuthDecision, AuthRequest,
    DenyReason, Permit, TurnStatus,
};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Weak};
use tokio::sync::{mpsc, oneshot, watch, Mutex};

use crate::adapters::{
    discover_all_providers, list_shared_threads, run_provider_turn, send_to_existing_thread,
    DiscoveredProvider, EventEmitFn, ToolDispatchFn, TurnRunContext,
};
use crate::store::{
    now_ms, AdmitThreadResult, AdmitTurnResult, StateStore, StoredEvent, StoredGrant, StoredThread,
    LOCAL_COMPANION_CONNECTION_ID,
};

#[derive(Debug, Clone)]
pub struct RpcError {
    pub code: i64,
    pub message: String,
}

impl RpcError {
    pub fn new(code: i64, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }

    pub fn from_deny(reason: DenyReason) -> Self {
        let (code, label) = match reason {
            DenyReason::ForbiddenRemoteEscalation => {
                (rpc_error::FORBIDDEN, "forbidden_remote_escalation")
            }
            DenyReason::Revoked => (rpc_error::FORBIDDEN, "revoked"),
            DenyReason::NotActive => (rpc_error::FORBIDDEN, "not_active"),
            DenyReason::StaleGeneration => (rpc_error::STALE_GENERATION, "stale_generation"),
            DenyReason::CrossConnection => (rpc_error::FORBIDDEN, "cross_connection"),
            DenyReason::ExistingThreadNotAllowed => {
                (rpc_error::THREAD_NOT_ALLOWED, "thread_not_allowed")
            }
            DenyReason::ProviderOrModelNotAllowed => (
                rpc_error::PROVIDER_OR_MODEL_NOT_ALLOWED,
                "provider_or_model_not_allowed",
            ),
            DenyReason::ProfileExceedsGrant => {
                (rpc_error::PROVIDER_OR_MODEL_NOT_ALLOWED, "profile_exceeds_grant")
            }
            DenyReason::ToolNotAllowed => (rpc_error::TOOL_NOT_ALLOWED, "tool_not_allowed"),
        };
        Self {
            code,
            message: format!("policy_denied: {label}"),
        }
    }

    pub fn to_json(&self) -> Value {
        json!({ "code": self.code, "message": self.message })
    }
}

pub struct RunningTurn {
    pub cancel_tx: watch::Sender<bool>,
    pub grant_generation: u64,
}

/// Per-WebSocket session channels shared by outbound WSS and local loopback WS sessions.
#[derive(Clone)]
pub struct RpcSessionCtx {
    pub connection_id: String,
    pub out_tx: mpsc::Sender<String>,
    pub consumer_tools: Arc<Mutex<Vec<ToolSpec>>>,
    pub pending_tool_calls: Arc<Mutex<HashMap<String, oneshot::Sender<Value>>>>,
    pub running_turns: Arc<Mutex<HashMap<String, RunningTurn>>>,
    pub subscribed_threads: Arc<std::sync::Mutex<HashSet<String>>>,
    pub active_turns_counter: Arc<AtomicU64>,
}

impl RpcSessionCtx {
    pub fn new(
        connection_id: impl Into<String>,
        out_tx: mpsc::Sender<String>,
        active_turns_counter: Arc<AtomicU64>,
    ) -> Self {
        Self {
            connection_id: connection_id.into(),
            out_tx,
            consumer_tools: Arc::new(Mutex::new(Vec::new())),
            pending_tool_calls: Arc::new(Mutex::new(HashMap::new())),
            running_turns: Arc::new(Mutex::new(HashMap::new())),
            subscribed_threads: Arc::new(std::sync::Mutex::new(HashSet::new())),
            active_turns_counter,
        }
    }

    pub async fn is_subscribed(&self, thread_id: &str) -> bool {
        self.subscribed_threads.lock().unwrap().contains(thread_id)
    }

    pub async fn cancel_generation_turns(&self, grant_generation: u64) {
        let turns = self.running_turns.lock().await;
        for t in turns.values() {
            if t.grant_generation == grant_generation {
                let _ = t.cancel_tx.send(true);
            }
        }
    }
}

#[derive(Clone)]
pub struct RpcEngine {
    store: StateStore,
    providers: Arc<Mutex<Vec<DiscoveredProvider>>>,
    live_sessions: Arc<std::sync::Mutex<Vec<Weak<RpcSessionCtx>>>>,
}

pub(crate) fn supports_starting_folder(grant: &StoredGrant, id: &str) -> bool {
    grant.is_local_companion()
        && (matches!(id, "codex" | "claude" | "pi" | "agy") || id.starts_with("t3:"))
}

fn resolve_workspace_root(
    grant: &StoredGrant,
    provider_id: &str,
    value: Option<&Value>,
    allow_empty_str: bool,
) -> Result<Option<String>, RpcError> {
    let Some(val) = value else {
        return Ok(None);
    };
    if val.is_null() {
        return Ok(None);
    }
    if allow_empty_str {
        if let Some(s) = val.as_str() {
            if s.trim().is_empty() {
                return Ok(None);
            }
        }
    }
    if !supports_starting_folder(grant, provider_id) {
        return Err(RpcError::new(
            rpc_error::INVALID_PARAMS,
            "This connection or provider cannot choose a starting folder",
        ));
    }
    let invalid = || {
        RpcError::new(
            rpc_error::INVALID_PARAMS,
            "Enter an existing folder using an absolute path or ~/…",
        )
    };
    let raw = val.as_str().ok_or_else(invalid)?;
    let trimmed = if allow_empty_str { raw.trim() } else { raw };
    if trimmed.is_empty() {
        return Err(invalid());
    }
    let path = expand_workspace_root(trimmed).ok_or_else(invalid)?;
    if !path.is_absolute() || !path.is_dir() {
        return Err(invalid());
    }
    let resolved = clean_canonical_path(path.canonicalize().map_err(|_| invalid())?);
    Ok(Some(resolved.to_str().ok_or_else(invalid)?.to_owned()))
}

fn user_home_dir() -> Option<std::path::PathBuf> {
    #[cfg(windows)]
    {
        if let Some(p) = std::env::var_os("USERPROFILE").filter(|v| !v.is_empty()) {
            return Some(std::path::PathBuf::from(p));
        }
        if let Some(p) = std::env::var_os("HOME").filter(|v| !v.is_empty()) {
            return Some(std::path::PathBuf::from(p));
        }
        let drive = std::env::var_os("HOMEDRIVE").filter(|v| !v.is_empty())?;
        let path = std::env::var_os("HOMEPATH").filter(|v| !v.is_empty())?;
        let mut combined = drive;
        combined.push(path);
        Some(std::path::PathBuf::from(combined))
    }
    #[cfg(not(windows))]
    {
        std::env::var_os("HOME")
            .filter(|v| !v.is_empty())
            .map(std::path::PathBuf::from)
    }
}

fn expand_workspace_root(raw: &str) -> Option<std::path::PathBuf> {
    if raw == "~" {
        return user_home_dir();
    }
    if let Some(suffix) = raw.strip_prefix("~/") {
        return Some(user_home_dir()?.join(suffix));
    }
    #[cfg(windows)]
    if let Some(suffix) = raw.strip_prefix("~\\") {
        return Some(user_home_dir()?.join(suffix));
    }
    Some(std::path::PathBuf::from(raw))
}

fn clean_canonical_path(path: std::path::PathBuf) -> std::path::PathBuf {
    #[cfg(windows)]
    {
        if let Some(s) = path.to_str() {
            if let Some(rest) = s.strip_prefix(r"\\?\UNC\") {
                return std::path::PathBuf::from(format!(r"\\{rest}"));
            }
            if let Some(rest) = s.strip_prefix(r"\\?\") {
                if rest.len() < 260 {
                    return std::path::PathBuf::from(rest);
                }
            }
        }
    }
    path
}

impl RpcEngine {
    pub fn new(store: StateStore) -> Self {
        Self {
            store,
            providers: Arc::new(Mutex::new(Vec::new())),
            live_sessions: Arc::new(std::sync::Mutex::new(Vec::new())),
        }
    }

    pub async fn register_session(&self, session: &Arc<RpcSessionCtx>) {
        let mut guard = self.live_sessions.lock().unwrap();
        guard.retain(|w| {
            w.upgrade()
                .map(|s| !Arc::ptr_eq(&s, session))
                .unwrap_or(false)
        });
        guard.push(Arc::downgrade(session));
    }

    pub async fn unregister_session(&self, session: &Arc<RpcSessionCtx>) {
        let mut guard = self.live_sessions.lock().unwrap();
        guard.retain(|w| {
            w.upgrade()
                .map(|s| !Arc::ptr_eq(&s, session))
                .unwrap_or(false)
        });
    }

    /// Emits a `turn.event` frame to the initiating session (if provided) and fans it out
    /// to every other live session with matching `connection_id` that is subscribed to
    /// `thread_id`, deduplicating by channel and pruning dead weak references.
    pub fn emit_turn_event(
        &self,
        connection_id: &str,
        thread_id: &str,
        ev: &StoredEvent,
        initiating_out_tx: Option<&mpsc::Sender<String>>,
    ) {
        if connection_id == LOCAL_COMPANION_CONNECTION_ID {
            if let Ok(Some(t)) = self.store.get_thread(thread_id) {
                if !t.shared {
                    return;
                }
            }
        }
        let frame = turn_event_frame(ev).to_string();
        let mut targets: Vec<mpsc::Sender<String>> = Vec::new();
        if let Some(tx) = initiating_out_tx {
            targets.push(tx.clone());
        }

        let live: Vec<Arc<RpcSessionCtx>> = {
            let mut guard = self.live_sessions.lock().unwrap();
            let mut upgraded = Vec::with_capacity(guard.len());
            guard.retain(|w| match w.upgrade() {
                Some(s) => {
                    upgraded.push(s);
                    true
                }
                None => false,
            });
            upgraded
        };

        for sess in live {
            if sess.connection_id != connection_id {
                continue;
            }
            if !sess.subscribed_threads.lock().unwrap().contains(thread_id) {
                continue;
            }
            if !targets.iter().any(|t| t.same_channel(&sess.out_tx)) {
                targets.push(sess.out_tx.clone());
            }
        }

        for tx in targets {
            let _ = tx.try_send(frame.clone());
        }
    }

    pub fn store(&self) -> &StateStore {
        &self.store
    }

    pub async fn refresh_providers(&self) -> Vec<DiscoveredProvider> {
        let found = discover_all_providers().await;
        *self.providers.lock().await = found.clone();
        found
    }

    pub async fn cached_providers(&self) -> Vec<DiscoveredProvider> {
        let current = self.providers.lock().await.clone();
        if !current.is_empty() {
            return current;
        }
        self.refresh_providers().await
    }

    #[cfg(test)]
    pub async fn set_providers_for_test(&self, providers: Vec<DiscoveredProvider>) {
        *self.providers.lock().await = providers;
    }

    /// Filters all ready providers and models for `grant` through the Lean 4–verified `policy-kernel`.
    pub async fn filtered_providers_for_grant(&self, grant: &StoredGrant) -> Vec<ProviderInfo> {
        let discovered = self.providers.lock().await.clone();
        let record = grant.to_kernel_record();
        let mut out = Vec::new();
        for p in discovered {
            if !p.ready {
                continue;
            }
            let profile = p.info.isolation_tier.as_profile();
            let mut allowed_models: Vec<ModelInfo> = Vec::new();
            for m in &p.info.models {
                let req = AuthRequest {
                    caller_connection_id: grant.local_id,
                    presented_generation: grant.grant_generation,
                    has_thread_owner: false,
                    thread_owner_connection_id: 0,
                    is_existing_thread: false,
                    existing_thread_allowed: false,
                    action: ActionKind::AdvertiseModel,
                    provider_allowed: grant.is_provider_allowed(&p.info.id),
                    model_allowed: grant.is_model_allowed(&p.info.id, &m.id),
                    tool_allowed: false,
                    requested_profile: profile,
                };
                if matches!(authorize(record, req), AuthDecision::Allowed(_)) {
                    allowed_models.push(m.clone());
                }
            }
            if !allowed_models.is_empty() {
                let mut info = p.info.clone();
                info.models = allowed_models;
                out.push(info);
            }
        }
        out
    }

    pub async fn providers_json_for_grant(&self, grant: &StoredGrant) -> Vec<Value> {
        self.filtered_providers_for_grant(grant)
            .await
            .iter()
            .map(|p| {
                let mut info = json!(p);
                if supports_starting_folder(grant, &p.id) {
                    info["supportsStartingFolder"] = json!(true);
                }
                info
            })
            .collect()
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn authorize_action(
        &self,
        grant: &StoredGrant,
        presented_generation: u64,
        action: ActionKind,
        thread_owner: Option<u64>,
        is_existing_thread: bool,
        existing_thread_allowed: bool,
        provider_and_model: Option<(&str, &str)>,
        tool_allowed: bool,
    ) -> Result<Permit, RpcError> {
        let (provider_allowed, model_allowed, requested_profile) = if let Some((pid, mid)) =
            provider_and_model
        {
            let discovered = self.providers.lock().await;
            let provider = discovered.iter().find(|p| p.info.id == pid && p.ready);
            let profile = provider
                .map(|p| p.info.isolation_tier.as_profile())
                .unwrap_or_else(|| IsolationTier::ControlsHost.as_profile());
            let catalog_has_model = provider
                .map(|p| p.info.models.iter().any(|m| m.id == mid))
                .unwrap_or(false);
            (
                provider.is_some() && grant.is_provider_allowed(pid),
                catalog_has_model && grant.is_model_allowed(pid, mid),
                profile,
            )
        } else if is_existing_thread {
            // Existing-thread access is explicitly governed by `allow_existing_threads && existing_thread_allowed`
            // in `policy-kernel`, decoupled from `max_isolation_tier` for new conversations.
            (true, true, IsolationTier::ToolsOnly.as_profile())
        } else {
            (false, false, IsolationTier::ToolsOnly.as_profile())
        };

        let req = AuthRequest {
            caller_connection_id: grant.local_id,
            presented_generation,
            has_thread_owner: thread_owner.is_some(),
            thread_owner_connection_id: thread_owner.unwrap_or(0),
            is_existing_thread,
            existing_thread_allowed,
            action,
            provider_allowed,
            model_allowed,
            tool_allowed,
            requested_profile,
        };
        match authorize(grant.to_kernel_record(), req) {
            AuthDecision::Allowed(permit) => Ok(permit),
            AuthDecision::Denied(reason) => Err(RpcError::from_deny(reason)),
        }
    }

    /// Owner-only creation of a dedicated local companion chat. Validates provider/model
    /// permissions through the Lean 4 `policy-kernel`, validates any optional starting
    /// folder against supported harnesses, and persists the chat as auto-shared.
    pub async fn create_owner_local_chat(
        &self,
        provider_id: &str,
        model: &str,
        title: &str,
        workspace_root: Option<&Value>,
    ) -> Result<StoredThread, RpcError> {
        let provider_id = provider_id.trim();
        let model = model.trim();
        if provider_id.is_empty() || model.is_empty() {
            return Err(RpcError::new(
                rpc_error::INVALID_PARAMS,
                "providerId and model are required",
            ));
        }
        let grant = self
            .store
            .ensure_local_companion_grant()
            .map_err(|e| RpcError::new(-32000, e.to_string()))?;

        let permit = self
            .authorize_action(
                &grant,
                grant.grant_generation,
                ActionKind::CreateThread,
                None,
                false,
                false,
                Some((provider_id, model)),
                false,
            )
            .await?;

        let resolved_ws = resolve_workspace_root(&grant, provider_id, workspace_root, true)?;
        let clean_title = title.trim();
        let final_title: String = if clean_title.is_empty() {
            "Chat".to_string()
        } else {
            clean_title.chars().take(120).collect()
        };

        let stored = StoredThread {
            thread_id: format!("thr_{}", uuid::Uuid::new_v4().simple()),
            owner_local_id: permit.connection_id(),
            connection_id: LOCAL_COMPANION_CONNECTION_ID.to_string(),
            provider_id: provider_id.to_string(),
            model: model.to_string(),
            title: final_title,
            created_at: now_ms(),
            native_thread_id: None,
            workspace_root: resolved_ws,
            shared: true,
        };
        self.store
            .insert_thread(&stored)
            .map_err(|e| RpcError::new(-32000, e.to_string()))?;
        Ok(stored)
    }

    /// Canonical authorization check for accessing a thread (history, send, cancel,
    /// script/recipe binding, or notification dispatch). Enforces that the local browser
    /// companion can only access owner-shared local chats or explicitly allowed external
    /// threads, while preserving unrelated remote consumers unchanged.
    pub async fn authorize_thread_access(
        &self,
        grant: &StoredGrant,
        presented_gen: u64,
        thread_id: &str,
        action: ActionKind,
    ) -> Result<(Option<StoredThread>, Permit), RpcError> {
        let trimmed = thread_id.trim();
        if trimmed.is_empty() {
            self.authorize_action(
                grant,
                presented_gen,
                ActionKind::ListThreads,
                None,
                false,
                false,
                None,
                false,
            )
            .await?;
            return Err(RpcError::from_deny(DenyReason::ExistingThreadNotAllowed));
        }

        let created = self
            .store
            .get_thread(trimmed)
            .map_err(|e| RpcError::new(-32000, e.to_string()))?;

        if let Some(thread) = created {
            if grant.is_local_companion() && !thread.shared {
                // Verify status, generation, and thread ownership first through policy-kernel.
                self.authorize_action(
                    grant,
                    presented_gen,
                    ActionKind::ReadHistory,
                    Some(thread.owner_local_id),
                    false,
                    false,
                    None,
                    false,
                )
                .await?;
                return Err(RpcError::from_deny(DenyReason::ExistingThreadNotAllowed));
            }
            let provider_and_model = if matches!(action, ActionKind::StartTurn) {
                Some((thread.provider_id.as_str(), thread.model.as_str()))
            } else {
                None
            };
            let permit = self
                .authorize_action(
                    grant,
                    presented_gen,
                    action,
                    Some(thread.owner_local_id),
                    false,
                    false,
                    provider_and_model,
                    false,
                )
                .await?;
            Ok((Some(thread), permit))
        } else {
            let allowed = grant.is_existing_thread_allowed(trimmed);
            let permit = self
                .authorize_action(
                    grant,
                    presented_gen,
                    action,
                    None,
                    true,
                    allowed,
                    None,
                    false,
                )
                .await?;
            Ok((None, permit))
        }
    }

    /// Unified JSON-RPC 2.0 request dispatcher for both remote WSS and local WS consumers.
    pub async fn handle_request(
        &self,
        grant: &StoredGrant,
        presented_gen: u64,
        method: &str,
        params: &Value,
        session: &RpcSessionCtx,
    ) -> Result<Value, RpcError> {
        match method {
            "bridge.providers" => {
                let _permit = self
                    .authorize_action(
                        grant,
                        presented_gen,
                        ActionKind::ListThreads,
                        None,
                        false,
                        false,
                        None,
                        false,
                    )
                    .await?;
                let providers = self.providers_json_for_grant(grant).await;
                Ok(json!({ "providers": providers }))
            }
            "thread.list" => self.handle_thread_list(grant, presented_gen, params).await,
            "thread.create" => self.handle_thread_create(grant, presented_gen, params).await,
            "turn.start" => {
                self.handle_turn_start(grant, presented_gen, params, session)
                    .await
            }
            "turn.cancel" => {
                self.handle_turn_cancel(grant, presented_gen, params, &session.running_turns)
                    .await
            }
            "thread.subscribe" => {
                self.handle_thread_subscribe(grant, presented_gen, params, session)
                    .await
            }
            "permission.approve" | "policy.widen" => {
                let forbidden = if method == "permission.approve" {
                    ActionKind::ApproveLocalPermission
                } else {
                    ActionKind::WidenPolicy
                };
                self.authorize_action(grant, presented_gen, forbidden, None, false, false, None, false)
                    .await?;
                unreachable!()
            }
            _ => Err(RpcError::new(
                rpc_error::METHOD_NOT_FOUND,
                format!("Method not found: {method}"),
            )),
        }
    }

    async fn handle_thread_list(
        &self,
        grant: &StoredGrant,
        presented_gen: u64,
        params: &Value,
    ) -> Result<Value, RpcError> {
        let _permit = self
            .authorize_action(
                grant,
                presented_gen,
                ActionKind::ListThreads,
                None,
                false,
                false,
                None,
                false,
            )
            .await?;

        let created = self
            .store
            .list_threads_for_connection(&grant.connection_id)
            .map_err(|e| RpcError::new(-32000, e.to_string()))?;

        let mut threads_json: Vec<Value> = created
            .into_iter()
            .filter(|t| !grant.is_local_companion() || t.shared)
            .map(|t| {
                json!({
                    "id": t.thread_id,
                    "threadId": t.thread_id,
                    "providerId": t.provider_id,
                    "model": t.model,
                    "title": t.title,
                    "source": "aslan",
                    "workspaceRoot": t.workspace_root,
                    "createdAt": t.created_at,
                    "updatedAt": t.created_at
                })
            })
            .collect();

        let include_existing = params
            .get("includeExisting")
            .and_then(|v| v.as_bool())
            .unwrap_or(grant.is_local_companion() || !grant.allowed_threads.is_empty());

        if include_existing && !grant.allowed_threads.is_empty() {
            let existing = list_shared_threads(&grant.allowed_threads).await;
            for ext in existing {
                let is_allowed = grant.is_existing_thread_allowed(&ext.id);
                if self
                    .authorize_action(
                        grant,
                        presented_gen,
                        ActionKind::ListThreads,
                        None,
                        true,
                        is_allowed,
                        None,
                        false,
                    )
                    .await
                    .is_ok()
                {
                    threads_json.push(json!({
                        "id": ext.id,
                        "threadId": ext.id,
                        "providerId": ext.provider_id,
                        "model": ext.model,
                        "title": ext.title,
                        "projectTitle": ext.project_title,
                        "workspaceRoot": ext.workspace_root,
                        "status": ext.status,
                        "source": "existing",
                        "isolationTier": ext.isolation_tier,
                        "updatedAt": ext.updated_at
                    }));
                }
            }
        }

        Ok(json!({ "threads": threads_json }))
    }

    async fn handle_thread_create(
        &self,
        grant: &StoredGrant,
        presented_gen: u64,
        params: &Value,
    ) -> Result<Value, RpcError> {
        if grant.is_local_companion() {
            return Err(RpcError::new(
                rpc_error::FORBIDDEN,
                "policy_denied: local_companion_thread_create_forbidden",
            ));
        }

        let provider_id = params.get("providerId").and_then(|v| v.as_str()).unwrap_or("");
        let model = params.get("model").and_then(|v| v.as_str()).unwrap_or("");
        let title = params
            .get("title")
            .and_then(|v| v.as_str())
            .unwrap_or("Chat")
            .chars()
            .take(120)
            .collect::<String>();
        let client_req_id = params
            .get("clientRequestId")
            .and_then(|v| v.as_str())
            .unwrap_or("");

        let permit = self
            .authorize_action(
                grant,
                presented_gen,
                ActionKind::CreateThread,
                None,
                false,
                false,
                Some((provider_id, model)),
                false,
            )
            .await?;

        let workspace_root =
            resolve_workspace_root(grant, provider_id, params.get("workspaceRoot"), false)?;
        let payload_hash = if workspace_root.is_some() {
            sha256_hex(&json!([provider_id, model, title, workspace_root]).to_string())
        } else {
            sha256_hex(&format!("{provider_id}:{model}:{title}"))
        };
        let idempotency_key = (!client_req_id.is_empty()).then_some(client_req_id);
        let thread_id = format!("thr_{}", uuid::Uuid::new_v4().simple());
        let stored = StoredThread {
            thread_id: thread_id.clone(),
            owner_local_id: permit.connection_id(),
            connection_id: grant.connection_id.clone(),
            provider_id: provider_id.to_string(),
            model: model.to_string(),
            title: title.clone(),
            created_at: now_ms(),
            native_thread_id: None,
            workspace_root,
            shared: false,
        };
        let resp = json!({
            "threadId": thread_id,
            "providerId": provider_id,
            "model": model,
            "title": title,
            "workspaceRoot": stored.workspace_root
        });

        match self
            .store
            .admit_thread_create(
                &grant.connection_id,
                idempotency_key,
                &payload_hash,
                &stored,
                &resp,
            )
            .map_err(|e| RpcError::new(-32000, e.to_string()))?
        {
            AdmitThreadResult::Created(created) => Ok(json!({
                "threadId": created.thread_id,
                "providerId": created.provider_id,
                "model": created.model,
                "title": created.title,
                "workspaceRoot": created.workspace_root
            })),
            AdmitThreadResult::Replayed(prev) => Ok(prev),
            AdmitThreadResult::Conflict => Err(RpcError::new(
                rpc_error::IDEMPOTENCY_CONFLICT,
                "clientRequestId reused with different payload",
            )),
        }
    }

    async fn handle_turn_start(
        &self,
        grant: &StoredGrant,
        presented_gen: u64,
        params: &Value,
        session: &RpcSessionCtx,
    ) -> Result<Value, RpcError> {
        let thread_id = params
            .get("threadId")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim();
        let content = params
            .get("content")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let client_req_id = params
            .get("clientRequestId")
            .and_then(|v| v.as_str())
            .unwrap_or("");

        if thread_id.is_empty() || content.trim().is_empty() {
            return Err(RpcError::new(
                rpc_error::INVALID_PARAMS,
                "threadId and non-empty content are required",
            ));
        }

        let (created_thread, permit) = self
            .authorize_thread_access(grant, presented_gen, thread_id, ActionKind::StartTurn)
            .await?;
        let is_existing = created_thread.is_none();

        let payload_hash = sha256_hex(&format!("{thread_id}:{content}"));
        let idempotency_key = (!client_req_id.is_empty()).then_some(client_req_id);
        let turn_id = format!("turn_{}", uuid::Uuid::new_v4().simple());
        let resp = json!({ "turnId": turn_id, "status": "running" });

        let started_ev = match self
            .store
            .admit_turn_start(
                &grant.connection_id,
                idempotency_key,
                &payload_hash,
                &turn_id,
                thread_id,
                &content,
                &resp,
            )
            .map_err(|e| RpcError::new(-32000, e.to_string()))?
        {
            AdmitTurnResult::Admitted(ev) => ev,
            AdmitTurnResult::Replayed(prev) => return Ok(prev),
            AdmitTurnResult::Conflict => {
                return Err(RpcError::new(
                    rpc_error::IDEMPOTENCY_CONFLICT,
                    "clientRequestId reused with different payload",
                ));
            }
        };

        session
            .subscribed_threads
            .lock()
            .unwrap()
            .insert(thread_id.to_string());

        self.emit_turn_event(
            &grant.connection_id,
            thread_id,
            &started_ev,
            Some(&session.out_tx),
        );

        let (cancel_tx, cancel_rx) = watch::channel(false);
        session.running_turns.lock().await.insert(
            turn_id.clone(),
            RunningTurn {
                cancel_tx,
                grant_generation: presented_gen,
            },
        );
        session.active_turns_counter.fetch_add(1, Ordering::SeqCst);

        let engine = self.clone();
        let store = self.store.clone();
        let session_c = session.clone();
        let out_tx_c = session.out_tx.clone();
        let running_c = session.running_turns.clone();
        let counter_c = session.active_turns_counter.clone();
        let connection_id = grant.connection_id.clone();
        let grant_allow_tools = grant.allow_consumer_tools;
        let thread_id_owned = thread_id.to_string();
        let turn_id_owned = turn_id.clone();
        let frozen_tools = if grant_allow_tools && !is_existing {
            session.consumer_tools.lock().await.clone()
        } else {
            vec![]
        };

        tokio::spawn(async move {
            let turn_state = Arc::new(std::sync::Mutex::new(TurnStatus::Running));
            let emit: EventEmitFn = {
                let engine_emit = engine.clone();
                let store = store.clone();
                let out_tx = out_tx_c.clone();
                let cid_emit = connection_id.clone();
                let tid = thread_id_owned.clone();
                let tuid = turn_id_owned.clone();
                let turn_state = turn_state.clone();
                Arc::new(move |ev_type: &str, payload: Value| {
                    let cur = *turn_state.lock().unwrap();
                    if !matches!(transition_turn(cur, TurnStatus::Running), TurnStatus::Running) {
                        return;
                    }
                    if let Ok(ev) = store.append_event(&tid, &tuid, ev_type, payload) {
                        engine_emit.emit_turn_event(&cid_emit, &tid, &ev, Some(&out_tx));
                    }
                })
            };

            let run_res = if is_existing {
                // Pre-existing local thread turn (authorized by `permit` above).
                let _ = permit.action();
                send_to_existing_thread(&thread_id_owned, &content, cancel_rx)
                    .await
                    .map(|reply| {
                        if !reply.is_empty() {
                            emit("text.delta", json!({ "delta": reply }));
                        }
                        reply
                    })
            } else {
                let thread = created_thread.unwrap();
                let thread_owner = thread.owner_local_id;
                let history = store.prior_turns_context(&thread_id_owned, &turn_id_owned, 16_000);
                let active_session = if grant_allow_tools {
                    Some(&session_c)
                } else {
                    None
                };
                let dispatch_tool = engine.make_tool_dispatcher(
                    connection_id.clone(),
                    presented_gen,
                    Some(thread_owner),
                    thread_id_owned.clone(),
                    turn_id_owned.clone(),
                    &frozen_tools,
                    active_session,
                    true,
                );

                let on_native_thread_id: Option<Arc<dyn Fn(String) + Send + Sync>> = {
                    let store = store.clone();
                    let tid = thread_id_owned.clone();
                    Some(Arc::new(move |native_id: String| {
                        let _ = store.set_native_thread_id(&tid, &native_id);
                    }))
                };

                run_provider_turn(TurnRunContext {
                    provider_id: thread.provider_id,
                    model: thread.model,
                    prompt: content,
                    history,
                    native_thread_id: thread.native_thread_id,
                    workspace_root: thread.workspace_root.map(Into::into),
                    on_native_thread_id,
                    tools: frozen_tools,
                    dispatch_tool,
                    emit: emit.clone(),
                    cancel_rx,
                })
                .await
            };

            let target_status = match &run_res {
                Ok(_) => TurnStatus::Completed,
                Err(err) if err.to_string() == "cancelled" => TurnStatus::Cancelled,
                Err(_) => TurnStatus::Failed,
            };
            let should_emit_terminal = {
                let mut st = turn_state.lock().unwrap();
                let prev = *st;
                let next = transition_turn(prev, target_status);
                *st = next;
                !turn_is_terminal(prev) && !matches!(next, TurnStatus::Running) && next == target_status
            };
            let _ = store.update_turn_status(&turn_id_owned, target_status);
            if should_emit_terminal {
                let (ev_type, payload) = match run_res {
                    Ok(final_text) => ("turn.completed", json!({ "text": final_text })),
                    Err(err) if err.to_string() == "cancelled" => ("turn.cancelled", json!({})),
                    Err(err) => ("turn.failed", json!({ "error": err.to_string() })),
                };
                if let Ok(ev) = store.append_event(&thread_id_owned, &turn_id_owned, ev_type, payload) {
                    engine.emit_turn_event(&connection_id, &thread_id_owned, &ev, Some(&out_tx_c));
                }
            }

            running_c.lock().await.remove(&turn_id_owned);
            counter_c.fetch_sub(1, Ordering::SeqCst);
        });

        Ok(resp)
    }

    async fn handle_turn_cancel(
        &self,
        grant: &StoredGrant,
        presented_gen: u64,
        params: &Value,
        running_turns: &Arc<Mutex<HashMap<String, RunningTurn>>>,
    ) -> Result<Value, RpcError> {
        let thread_id = params
            .get("threadId")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim();
        let turn_id = params.get("turnId").and_then(|v| v.as_str()).unwrap_or("");
        let _ = self
            .authorize_thread_access(grant, presented_gen, thread_id, ActionKind::CancelTurn)
            .await?;
        if let Some(t) = running_turns.lock().await.get(turn_id) {
            let _ = t.cancel_tx.send(true);
            Ok(json!({ "cancelled": true }))
        } else {
            Ok(json!({ "cancelled": false }))
        }
    }

    async fn handle_thread_subscribe(
        &self,
        grant: &StoredGrant,
        presented_gen: u64,
        params: &Value,
        session: &RpcSessionCtx,
    ) -> Result<Value, RpcError> {
        let thread_id = params
            .get("threadId")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim();
        let after_seq = params.get("afterSeq").and_then(|v| v.as_u64()).unwrap_or(0);
        let _ = self
            .authorize_thread_access(grant, presented_gen, thread_id, ActionKind::ReadHistory)
            .await?;
        session
            .subscribed_threads
            .lock()
            .unwrap()
            .insert(thread_id.to_string());
        let events = self
            .store
            .events_after(thread_id, after_seq)
            .map_err(|e| RpcError::new(-32000, e.to_string()))?;
        Ok(json!({ "events": events, "subscribed": true }))
    }

    /// Builds a `ToolDispatchFn` that strictly re-authorizes every `consumer.tool.call`
    /// through the Lean 4–verified `policy-kernel` (`ActionKind::InvokeConsumerTool`)
    /// before dispatching over the active WebSocket session.
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn make_tool_dispatcher(
        &self,
        connection_id: String,
        presented_gen: u64,
        thread_owner: Option<u64>,
        thread_id: String,
        turn_id: String,
        frozen_tools: &[ToolSpec],
        session: Option<&RpcSessionCtx>,
        emit_turn_events: bool,
    ) -> ToolDispatchFn {
        let engine = self.clone();
        let store = self.store.clone();
        let out_tx = session.map(|s| s.out_tx.clone());
        let pending = session.map(|s| s.pending_tool_calls.clone());
        let frozen_names: Vec<String> = frozen_tools.iter().map(|t| t.name.clone()).collect();

        Arc::new(move |tool_name: String, args: Value| {
            let engine = engine.clone();
            let store = store.clone();
            let out_tx = out_tx.clone();
            let pending = pending.clone();
            let cid = connection_id.clone();
            let tid = thread_id.clone();
            let tuid = turn_id.clone();
            let frozen_names = frozen_names.clone();
            Box::pin(async move {
                let call_id = format!("call_{}", uuid::Uuid::new_v4().simple());
                let live_grant = match store.get_grant(&cid) {
                    Ok(Some(g)) => g,
                    _ => return json!({ "ok": false, "error": "grant_not_found" }),
                };
                if live_grant.is_local_companion() {
                    if let Ok(Some(t)) = store.get_thread(&tid) {
                        if !t.shared {
                            return json!({ "ok": false, "error": "policy_denied: thread_not_allowed" });
                        }
                    }
                }
                let tool_is_frozen = frozen_names.iter().any(|n| n == &tool_name);
                if let Err(err) = engine
                    .authorize_action(
                        &live_grant,
                        presented_gen,
                        ActionKind::InvokeConsumerTool,
                        thread_owner,
                        false,
                        false,
                        None,
                        tool_is_frozen,
                    )
                    .await
                {
                    return json!({ "ok": false, "error": err.message });
                }

                let (Some(out_tx), Some(pending)) = (out_tx, pending) else {
                    return json!({ "ok": false, "error": "no_active_companion_session" });
                };

                if emit_turn_events {
                    if let Ok(ev) = store.append_event(
                        &tid,
                        &tuid,
                        "tool.start",
                        json!({ "callId": call_id, "tool": tool_name, "arguments": args }),
                    ) {
                        engine.emit_turn_event(&cid, &tid, &ev, Some(&out_tx));
                    }
                }

                let (tx, rx) = oneshot::channel();
                pending.lock().await.insert(call_id.clone(), tx);
                let rpc = json!({
                    "jsonrpc": "2.0",
                    "id": call_id,
                    "method": "consumer.tool.call",
                    "params": {
                        "callId": call_id,
                        "threadId": tid,
                        "turnId": tuid,
                        "tool": tool_name,
                        "arguments": args
                    }
                });
                if out_tx.send(rpc.to_string()).await.is_err() {
                    pending.lock().await.remove(&call_id);
                    let out =
                        json!({ "ok": false, "error": "bridge_disconnected_outcome_unknown" });
                    if emit_turn_events {
                        if let Ok(ev) = store.append_event(
                            &tid,
                            &tuid,
                            "tool.end",
                            json!({ "callId": call_id, "ok": false, "error": "bridge_disconnected_outcome_unknown" }),
                        ) {
                            engine.emit_turn_event(&cid, &tid, &ev, Some(&out_tx));
                        }
                    }
                    return out;
                }

                let res = match tokio::time::timeout(std::time::Duration::from_secs(45), rx).await {
                    Ok(Ok(val)) => val,
                    Ok(Err(_)) => json!({ "ok": false, "error": "tool_channel_closed" }),
                    Err(_) => {
                        pending.lock().await.remove(&call_id);
                        json!({ "ok": false, "error": "tool_timeout" })
                    }
                };
                if emit_turn_events {
                    let ok = res.get("ok").and_then(|v| v.as_bool()).unwrap_or(false);
                    let result_payload = res.get("result").unwrap_or(&res);
                    if let Ok(ev) = store.append_event(
                        &tid,
                        &tuid,
                        "tool.end",
                        json!({
                            "callId": call_id,
                            "ok": ok,
                            "result": result_payload,
                            "error": res.get("error")
                        }),
                    ) {
                        engine.emit_turn_event(&cid, &tid, &ev, Some(&out_tx));
                    }
                }
                res
            })
        })
    }

    /// Dispatches a browser user-script event notification through the `local-browser-companion`
    /// Grant and the Lean 4–verified `policy-kernel` (never bypassing `authorize()`).
    /// Requires the target thread to be either an owner-shared local chat or an explicitly
    /// exposed pre-existing local thread.
    pub async fn dispatch_companion_notification(
        &self,
        _target_kind: &str,
        thread_id: &str,
        _provider_id: &str,
        _model: &str,
        prompt: &str,
        companion_session: Option<Arc<RpcSessionCtx>>,
    ) -> Result<String, RpcError> {
        let grant = self
            .store
            .ensure_local_companion_grant()
            .map_err(|e| RpcError::new(-32000, e.to_string()))?;
        let gen = grant.grant_generation;
        let trimmed_tid = thread_id.trim();

        let (created_thread, _permit) = self
            .authorize_thread_access(&grant, gen, trimmed_tid, ActionKind::StartTurn)
            .await?;

        // 1. Owner-shared local chat: preserve full history, native thread ID,
        //    persisted turn events, and cancellation handle.
        if let Some(aslan_thread) = created_thread {
            let turn_id = format!("notify_{}", uuid::Uuid::new_v4().simple());
            self.store
                .insert_turn(
                    &turn_id,
                    &aslan_thread.thread_id,
                    &grant.connection_id,
                    TurnStatus::Running,
                )
                .map_err(|e| RpcError::new(-32000, e.to_string()))?;

            let stream_tx = if let Some(ref sess) = companion_session {
                if sess.is_subscribed(&aslan_thread.thread_id).await {
                    Some(sess.out_tx.clone())
                } else {
                    None
                }
            } else {
                None
            };

            let started_ev = self
                .store
                .append_event(
                    &aslan_thread.thread_id,
                    &turn_id,
                    "turn.started",
                    json!({ "content": prompt }),
                )
                .map_err(|e| RpcError::new(-32000, e.to_string()))?;
            self.emit_turn_event(
                &grant.connection_id,
                &aslan_thread.thread_id,
                &started_ev,
                stream_tx.as_ref(),
            );

            let (cancel_tx, cancel_rx) = watch::channel(false);
            if let Some(ref sess) = companion_session {
                sess.running_turns.lock().await.insert(
                    turn_id.clone(),
                    RunningTurn {
                        cancel_tx,
                        grant_generation: gen,
                    },
                );
                sess.active_turns_counter.fetch_add(1, Ordering::SeqCst);
            }

            let (frozen_tools, active_session) = if grant.allow_consumer_tools {
                if let Some(ref sess) = companion_session {
                    (sess.consumer_tools.lock().await.clone(), Some(sess.as_ref()))
                } else {
                    (vec![], None)
                }
            } else {
                (vec![], None)
            };

            let history = self
                .store
                .prior_turns_context(&aslan_thread.thread_id, &turn_id, 16_000);
            let dispatch_tool = self.make_tool_dispatcher(
                grant.connection_id.clone(),
                gen,
                Some(aslan_thread.owner_local_id),
                aslan_thread.thread_id.clone(),
                turn_id.clone(),
                &frozen_tools,
                active_session,
                true,
            );
            let on_native_thread_id: Option<Arc<dyn Fn(String) + Send + Sync>> = {
                let store = self.store.clone();
                let tid = aslan_thread.thread_id.clone();
                Some(Arc::new(move |native_id: String| {
                    let _ = store.set_native_thread_id(&tid, &native_id);
                }))
            };

            let turn_state = Arc::new(std::sync::Mutex::new(TurnStatus::Running));
            let emit: EventEmitFn = {
                let engine_emit = self.clone();
                let store = self.store.clone();
                let cid_emit = grant.connection_id.clone();
                let tid = aslan_thread.thread_id.clone();
                let tuid = turn_id.clone();
                let turn_state = turn_state.clone();
                let stream_tx = stream_tx.clone();
                Arc::new(move |ev_type: &str, payload: Value| {
                    let cur = *turn_state.lock().unwrap();
                    if !matches!(transition_turn(cur, TurnStatus::Running), TurnStatus::Running) {
                        return;
                    }
                    if let Ok(ev) = store.append_event(&tid, &tuid, ev_type, payload) {
                        engine_emit.emit_turn_event(&cid_emit, &tid, &ev, stream_tx.as_ref());
                    }
                })
            };

            let run_res = run_provider_turn(TurnRunContext {
                provider_id: aslan_thread.provider_id,
                model: aslan_thread.model,
                prompt: prompt.to_string(),
                history,
                native_thread_id: aslan_thread.native_thread_id,
                workspace_root: aslan_thread.workspace_root.map(Into::into),
                on_native_thread_id,
                tools: frozen_tools,
                dispatch_tool,
                emit,
                cancel_rx,
            })
            .await;

            if let Some(ref sess) = companion_session {
                sess.running_turns.lock().await.remove(&turn_id);
                sess.active_turns_counter.fetch_sub(1, Ordering::SeqCst);
            }

            let target_status = match &run_res {
                Ok(_) => TurnStatus::Completed,
                Err(err) if err.to_string() == "cancelled" => TurnStatus::Cancelled,
                Err(_) => TurnStatus::Failed,
            };
            let should_emit_terminal = {
                let mut st = turn_state.lock().unwrap();
                let prev = *st;
                let next = transition_turn(prev, target_status);
                *st = next;
                !turn_is_terminal(prev)
                    && !matches!(next, TurnStatus::Running)
                    && next == target_status
            };
            let _ = self.store.update_turn_status(&turn_id, target_status);
            if should_emit_terminal {
                let (ev_type, payload) = match &run_res {
                    Ok(final_text) => ("turn.completed", json!({ "text": final_text })),
                    Err(err) if err.to_string() == "cancelled" => ("turn.cancelled", json!({})),
                    Err(err) => ("turn.failed", json!({ "error": err.to_string() })),
                };
                if let Ok(ev) =
                    self.store
                        .append_event(&aslan_thread.thread_id, &turn_id, ev_type, payload)
                {
                    self.emit_turn_event(
                        &grant.connection_id,
                        &aslan_thread.thread_id,
                        &ev,
                        stream_tx.as_ref(),
                    );
                }
            }

            return run_res
                .map_err(|e| RpcError::new(rpc_error::TURN_EXECUTION_FAILED, e.to_string()));
        }

        // 2. Explicitly exposed pre-existing local thread (already authorized above).
        let turn_id = format!("notify_{}", uuid::Uuid::new_v4().simple());
        let (cancel_tx, cancel_rx) = watch::channel(false);
        if let Some(ref sess) = companion_session {
            sess.running_turns.lock().await.insert(
                turn_id.clone(),
                RunningTurn {
                    cancel_tx,
                    grant_generation: gen,
                },
            );
            sess.active_turns_counter.fetch_add(1, Ordering::SeqCst);
        }
        let res = send_to_existing_thread(trimmed_tid, prompt, cancel_rx).await;
        if let Some(ref sess) = companion_session {
            sess.running_turns.lock().await.remove(&turn_id);
            sess.active_turns_counter.fetch_sub(1, Ordering::SeqCst);
        }
        res.map_err(|e| RpcError::new(rpc_error::TURN_EXECUTION_FAILED, e.to_string()))
    }
}

pub fn turn_event_frame(ev: &StoredEvent) -> Value {
    json!({
        "jsonrpc": "2.0",
        "method": "turn.event",
        "params": ev
    })
}

pub async fn send_rpc_response(
    out_tx: &mpsc::Sender<String>,
    id: Option<Value>,
    res: Result<Value, RpcError>,
) {
    let Some(id) = id else {
        return;
    };
    let frame = match res {
        Ok(val) => json!({ "jsonrpc": "2.0", "id": id, "result": val }),
        Err(err) => json!({ "jsonrpc": "2.0", "id": id, "error": err.to_json() }),
    };
    let _ = out_tx.send(frame.to_string()).await;
}

pub(crate) fn sha256_hex(input: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(input.as_bytes());
    hex::encode(hasher.finalize())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::platform::create_private_temp_dir;
    use aslan_protocol::{ModelInfo, ProviderInfo};

    async fn setup_engine() -> (std::path::PathBuf, RpcEngine, StoredGrant, RpcSessionCtx) {
        let dir = create_private_temp_dir("aslan-rpc-test").unwrap();
        let store = StateStore::open(&dir).unwrap();
        let engine = RpcEngine::new(store.clone());
        engine
            .set_providers_for_test(vec![
                DiscoveredProvider {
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
                },
                DiscoveredProvider {
                    info: ProviderInfo {
                        id: "t3:codex".into(),
                        driver: "t3-codex".into(),
                        display_name: "T3 Codex".into(),
                        isolation_tier: IsolationTier::ControlsHost,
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
                },
            ])
            .await;

        let mut grant = StoredGrant {
            local_id: 0,
            connection_id: "conn_test".into(),
            origin: "https://app.example".into(),
            ws_url: "wss://app.example/aslan/ws".into(),
            app_name: "Test Consumer".into(),
            account_subject: "alice@example.com".into(),
            bridge_name: "Dev".into(),
            status: "active".into(),
            grant_generation: 1,
            max_isolation_tier: IsolationTier::ToolsOnly,
            allowed_providers: vec!["codex".into(), "t3:codex".into()],
            allowed_models: vec!["*".into()],
            allowed_threads: vec![],
            allow_consumer_tools: true,
            created_at: now_ms(),
            expires_at: None,
        };
        grant.local_id = store.insert_grant(&grant).unwrap();
        let (tx, _rx) = mpsc::channel(32);
        let session = RpcSessionCtx::new(
            grant.connection_id.clone(),
            tx,
            Arc::new(AtomicU64::new(0)),
        );
        (dir, engine, grant, session)
    }

    #[tokio::test]
    async fn starting_folder_is_local_and_persists_per_thread() {
        let (dir, engine, remote, _) = setup_engine().await;
        let local = engine.store.ensure_local_companion_grant().unwrap();
        let remote_provs = engine.providers_json_for_grant(&remote).await;
        assert!(remote_provs.iter().all(|p| p.get("supportsStartingFolder").is_none()));
        let local_provs = engine.providers_json_for_grant(&local).await;
        assert_eq!(local_provs[0]["supportsStartingFolder"], json!(true));
        assert!(!supports_starting_folder(&local, "ollama"));
        assert!(!supports_starting_folder(&remote, "codex"));

        // Local companion cannot call `thread.create` directly; remote cannot set workspaceRoot.
        assert_eq!(
            engine
                .handle_thread_create(
                    &local,
                    local.grant_generation,
                    &json!({"providerId":"codex", "model":"gpt-5.4", "clientRequestId":"denied"}),
                )
                .await
                .unwrap_err()
                .code,
            rpc_error::FORBIDDEN
        );
        let remote_args = json!({"providerId":"codex", "model":"gpt-5.4", "clientRequestId":"folder", "workspaceRoot":dir});
        assert!(engine.handle_thread_create(&remote, 1, &remote_args).await.is_err());

        // Owner local chat creation supports optional folder and persists canonical workspace_root.
        let optional = engine
            .create_owner_local_chat("codex", "gpt-5.4", "Optional Folder", None)
            .await
            .unwrap();
        assert!(optional.workspace_root.is_none());
        assert!(optional.shared);

        let blank_folder = engine
            .create_owner_local_chat("codex", "gpt-5.4", "Blank Folder", Some(&json!("   ")))
            .await
            .unwrap();
        assert!(blank_folder.workspace_root.is_none());

        let with_dir = engine
            .create_owner_local_chat("codex", "gpt-5.4", "With Dir", Some(&json!(dir)))
            .await
            .unwrap();
        let saved = engine.store.get_thread(&with_dir.thread_id).unwrap().unwrap();
        assert_eq!(
            saved.workspace_root.as_deref(),
            clean_canonical_path(dir.canonicalize().unwrap()).to_str()
        );
        assert!(saved.shared);

        for bad_path in [json!("relative"), json!(dir.join("missing")), json!(false)] {
            assert_eq!(
                engine
                    .create_owner_local_chat("codex", "gpt-5.4", "Invalid", Some(&bad_path))
                    .await
                    .unwrap_err()
                    .code,
                rpc_error::INVALID_PARAMS
            );
        }
        if let Some(home) = user_home_dir().filter(|p| p.is_dir()) {
            let tilde = engine
                .create_owner_local_chat("codex", "gpt-5.4", "Tilde", Some(&json!("~")))
                .await
                .unwrap();
            assert_eq!(
                tilde.workspace_root.as_deref(),
                clean_canonical_path(home.canonicalize().unwrap()).to_str()
            );
        }
        let missing_ctx = crate::adapters::TurnRunContext {
            provider_id: "codex".into(),
            model: "gpt-5.4".into(),
            prompt: "hi".into(),
            history: vec![],
            native_thread_id: None,
            workspace_root: Some(dir.join("removed-folder")),
            on_native_thread_id: None,
            tools: vec![],
            dispatch_tool: Arc::new(|_, _| Box::pin(async { json!({}) })),
            emit: Arc::new(|_, _| {}),
            cancel_rx: tokio::sync::watch::channel(false).1,
        };
        let err = crate::adapters::run_provider_turn(missing_ctx).await.unwrap_err();
        assert!(err.to_string().contains("no longer available"));
        drop(engine);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn tools_only_grant_filters_out_controls_host_and_denies_thread_create() {
        let (dir, engine, grant, session) = setup_engine().await;

        let provs = engine.filtered_providers_for_grant(&grant).await;
        assert_eq!(provs.len(), 1);
        assert_eq!(provs[0].id, "codex");

        let denied = engine
            .handle_request(
                &grant,
                1,
                "thread.create",
                &json!({ "providerId": "t3:codex", "model": "gpt-5.4", "clientRequestId": "r1" }),
                &session,
            )
            .await;
        assert_eq!(denied.unwrap_err().code, rpc_error::PROVIDER_OR_MODEL_NOT_ALLOWED);

        let ok = engine
            .handle_request(
                &grant,
                1,
                "thread.create",
                &json!({ "providerId": "codex", "model": "gpt-5.4", "clientRequestId": "r2" }),
                &session,
            )
            .await
            .unwrap();
        assert!(ok.get("threadId").and_then(|v| v.as_str()).is_some());

        // Reusing clientRequestId with different payload triggers idempotency conflict.
        let conflict = engine
            .handle_request(
                &grant,
                1,
                "thread.create",
                &json!({ "providerId": "codex", "model": "gpt-5.4", "title": "Different", "clientRequestId": "r2" }),
                &session,
            )
            .await;
        assert_eq!(conflict.unwrap_err().code, rpc_error::IDEMPOTENCY_CONFLICT);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn existing_threads_are_denied_by_default_until_explicitly_exposed() {
        let (dir, engine, grant, session) = setup_engine().await;

        let err = engine
            .handle_request(
                &grant,
                1,
                "turn.start",
                &json!({ "threadId": "ext-thread-999", "content": "hi", "clientRequestId": "t1" }),
                &session,
            )
            .await
            .unwrap_err();
        assert_eq!(err.code, rpc_error::THREAD_NOT_ALLOWED);

        let sub_err = engine
            .handle_request(
                &grant,
                1,
                "thread.subscribe",
                &json!({ "threadId": "ext-thread-999", "afterSeq": 0 }),
                &session,
            )
            .await
            .unwrap_err();
        assert_eq!(sub_err.code, rpc_error::THREAD_NOT_ALLOWED);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn cross_connection_and_forbidden_escalations_are_denied() {
        let (dir, engine, grant1, session) = setup_engine().await;

        let created = engine
            .handle_request(
                &grant1,
                1,
                "thread.create",
                &json!({ "providerId": "codex", "model": "gpt-5.4", "clientRequestId": "c1" }),
                &session,
            )
            .await
            .unwrap();
        let tid = created["threadId"].as_str().unwrap();

        let mut grant2 = grant1.clone();
        grant2.connection_id = "conn_other".into();
        grant2.local_id = engine.store().insert_grant(&grant2).unwrap();

        // Grant 2 cannot subscribe to Grant 1's thread.
        let cross = engine
            .handle_request(
                &grant2,
                1,
                "thread.subscribe",
                &json!({ "threadId": tid, "afterSeq": 0 }),
                &session,
            )
            .await
            .unwrap_err();
        assert_eq!(cross.code, rpc_error::FORBIDDEN);

        // Stale generation is rejected.
        let stale = engine
            .handle_request(&grant1, 99, "thread.list", &json!({}), &session)
            .await
            .unwrap_err();
        assert_eq!(stale.code, rpc_error::STALE_GENERATION);

        // Forbidden remote escalations are unconditionally denied.
        for method in ["permission.approve", "policy.widen"] {
            let esc = engine
                .handle_request(&grant1, 1, method, &json!({}), &session)
                .await
                .unwrap_err();
            assert_eq!(esc.code, rpc_error::FORBIDDEN);
        }

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn tool_dispatcher_authorizes_through_policy_kernel_and_denies_when_disabled() {
        let dir = create_private_temp_dir("aslan-rpc-tool-test").unwrap();
        let store = StateStore::open(&dir).unwrap();
        let engine = RpcEngine::new(store.clone());
        let grant = store.ensure_local_companion_grant().unwrap();

        let (tx, mut rx) = mpsc::channel::<String>(16);
        let session = RpcSessionCtx::new(
            grant.connection_id.clone(),
            tx,
            Arc::new(AtomicU64::new(0)),
        );
        let tools = vec![ToolSpec {
            name: "browser_list_tabs".into(),
            description: "List open browser tabs".into(),
            access: "read".into(),
            input_schema: json!({ "type": "object", "properties": {} }),
        }];
        *session.consumer_tools.lock().await = tools.clone();

        // 1. With allow_consumer_tools = true and registered tool, dispatches `consumer.tool.call`.
        let dispatch = engine.make_tool_dispatcher(
            grant.connection_id.clone(),
            grant.grant_generation,
            None,
            "local-companion-notify".into(),
            "notify_1".into(),
            &tools,
            Some(&session),
            false,
        );
        let pending_clone = session.pending_tool_calls.clone();
        let responder = tokio::spawn(async move {
            let raw = rx.recv().await.expect("expected consumer.tool.call frame");
            let frame: Value = serde_json::from_str(&raw).unwrap();
            assert_eq!(frame["method"], "consumer.tool.call");
            assert_eq!(frame["params"]["tool"], "browser_list_tabs");
            let call_id = frame["id"].as_str().unwrap().to_string();
            let tx_resp = pending_clone
                .lock()
                .await
                .remove(&call_id)
                .expect("pending call_id");
            let _ = tx_resp.send(json!({ "ok": true, "result": { "tabs": [1, 2] } }));
        });
        let res = (dispatch)("browser_list_tabs".into(), json!({})).await;
        responder.await.unwrap();
        assert_eq!(res["ok"], true);
        assert_eq!(res["result"]["tabs"], json!([1, 2]));

        // 2. Unregistered tool is denied by Lean 4 policy-kernel.
        let unreg = (dispatch)("browser_unknown".into(), json!({})).await;
        assert_eq!(unreg["ok"], false);
        assert!(unreg["error"]
            .as_str()
            .unwrap_or("")
            .contains("tool_not_allowed"));

        // 3. Disabling allow_consumer_tools on the grant causes policy-kernel to deny calls.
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
        let dispatch_disabled = engine.make_tool_dispatcher(
            updated.connection_id.clone(),
            updated.grant_generation,
            None,
            "local-companion-notify".into(),
            "notify_2".into(),
            &tools,
            Some(&session),
            false,
        );
        let denied = (dispatch_disabled)("browser_list_tabs".into(), json!({})).await;
        assert_eq!(denied["ok"], false);
        assert!(denied["error"]
            .as_str()
            .unwrap_or("")
            .contains("tool_not_allowed"));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn authorized_existing_thread_allowed_under_tools_only_while_host_providers_stay_denied() {
        let (dir, engine, _grant, _session) = setup_engine().await;
        let _ = engine.store().ensure_local_companion_grant().unwrap();
        engine.store().allow_ext_thread("ext-allowed-1").unwrap();
        let companion = engine
            .store()
            .get_grant(crate::store::LOCAL_COMPANION_CONNECTION_ID)
            .unwrap()
            .unwrap();
        assert_eq!(companion.max_isolation_tier, IsolationTier::ToolsOnly);

        // Authorized existing thread is allowed even while max_isolation_tier is ToolsOnly.
        let allowed_ok = engine
            .authorize_action(
                &companion,
                companion.grant_generation,
                ActionKind::StartTurn,
                None,
                true,
                companion.is_existing_thread_allowed("ext-allowed-1"),
                None,
                false,
            )
            .await;
        assert!(allowed_ok.is_ok());

        // Unexposed existing thread is still denied.
        let unexposed_err = engine
            .authorize_action(
                &companion,
                companion.grant_generation,
                ActionKind::StartTurn,
                None,
                true,
                companion.is_existing_thread_allowed("ext-unexposed-2"),
                None,
                false,
            )
            .await
            .err()
            .expect("expected unexposed existing thread to be denied");
        assert_eq!(unexposed_err.code, rpc_error::THREAD_NOT_ALLOWED);

        // New-thread controls_host provider (`t3:codex`) is STILL denied under ToolsOnly.
        let host_err = engine
            .authorize_action(
                &companion,
                companion.grant_generation,
                ActionKind::CreateThread,
                None,
                false,
                false,
                Some(("t3:codex", "gpt-5.4")),
                false,
            )
            .await
            .err()
            .expect("expected controls_host provider to be denied under ToolsOnly");
        assert_eq!(host_err.code, rpc_error::PROVIDER_OR_MODEL_NOT_ALLOWED);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn dispatch_companion_notification_preserves_history_on_aslan_thread() {
        use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
        use tokio::net::TcpListener;

        let dir = create_private_temp_dir("aslan-rpc-notify-hist-test").unwrap();
        let store = StateStore::open(&dir).unwrap();
        let engine = RpcEngine::new(store.clone());
        engine
            .set_providers_for_test(vec![DiscoveredProvider {
                info: ProviderInfo {
                    id: "ollama".into(),
                    driver: "ollama".into(),
                    display_name: "Ollama".into(),
                    isolation_tier: IsolationTier::ToolsOnly,
                    disclosures: vec![],
                    models: vec![ModelInfo {
                        id: "llama3.2".into(),
                        label: "Llama 3.2".into(),
                        options: None,
                    }],
                },
                available: true,
                ready: true,
                status_detail: "ready".into(),
                binary_path: None,
            }])
            .await;

        // Spin up a local mock Ollama server that captures the incoming `messages` payload.
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let captured = Arc::new(Mutex::new(Value::Null));
        let captured_srv = captured.clone();
        let server = tokio::spawn(async move {
            if let Ok((mut stream, _)) = listener.accept().await {
                let mut reader = BufReader::new(&mut stream);
                let mut content_len: usize = 0;
                loop {
                    let mut line = String::new();
                    if reader.read_line(&mut line).await.unwrap_or(0) == 0 {
                        break;
                    }
                    let t = line.trim();
                    if t.is_empty() {
                        break;
                    }
                    if let Some((k, v)) = t.split_once(':') {
                        if k.trim().eq_ignore_ascii_case("content-length") {
                            content_len = v.trim().parse().unwrap_or(0);
                        }
                    }
                }
                let mut body = vec![0u8; content_len];
                reader.read_exact(&mut body).await.unwrap();
                let parsed: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
                *captured_srv.lock().await = parsed;
                let resp = serde_json::to_vec(&json!({
                    "message": { "role": "assistant", "content": "Noted with context!" }
                }))
                .unwrap();
                let head = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    resp.len()
                );
                let stream = reader.into_inner();
                let _ = stream.write_all(head.as_bytes()).await;
                let _ = stream.write_all(&resp).await;
                let _ = stream.flush().await;
            }
        });

        std::env::set_var("ASLAN_OLLAMA_URL", format!("http://127.0.0.1:{port}"));

        let companion = store.ensure_local_companion_grant().unwrap();
        let (tx, mut rx) = mpsc::channel::<String>(32);
        let session = Arc::new(RpcSessionCtx::new(
            companion.connection_id.clone(),
            tx,
            Arc::new(AtomicU64::new(0)),
        ));

        // Owner creates a shared local chat and seeds turn 1 history.
        let created = engine
            .create_owner_local_chat("ollama", "llama3.2", "Notify Thread", None)
            .await
            .unwrap();
        let tid = created.thread_id.clone();
        store
            .append_event(&tid, "turn_prev", "turn.started", json!({ "content": "Earlier user msg" }))
            .unwrap();
        store
            .append_event(&tid, "turn_prev", "text.delta", json!({ "delta": "Earlier assistant reply" }))
            .unwrap();
        store
            .append_event(&tid, "turn_prev", "turn.completed", json!({ "text": "Earlier assistant reply" }))
            .unwrap();

        // Subscribe session so live turn events are streamed as well.
        let sub = engine
            .handle_request(
                &companion,
                companion.grant_generation,
                "thread.subscribe",
                &json!({ "threadId": tid, "afterSeq": 0 }),
                &session,
            )
            .await
            .unwrap();
        assert_eq!(sub["subscribed"], true);
        assert!(session.is_subscribed(&tid).await);

        let reply = engine
            .dispatch_companion_notification(
                "aslan",
                &tid,
                "",
                "",
                "New browser event!",
                Some(session.clone()),
            )
            .await
            .unwrap();
        server.await.unwrap();
        std::env::remove_var("ASLAN_OLLAMA_URL");

        assert_eq!(reply, "Noted with context!");

        // Verify mock Ollama received the prior turn history AND the new prompt.
        let sent = captured.lock().await.clone();
        let msgs = sent["messages"].as_array().unwrap();
        assert!(msgs
            .iter()
            .any(|m| m["role"] == "user" && m["content"] == "Earlier user msg"));
        assert!(msgs
            .iter()
            .any(|m| m["role"] == "assistant" && m["content"] == "Earlier assistant reply"));
        assert!(msgs
            .iter()
            .any(|m| m["role"] == "user" && m["content"] == "New browser event!"));

        // Verify turn.started (with `content`), text.delta, and turn.completed were persisted on the thread.
        let all_events = store.events_after(&tid, 3).unwrap();
        assert_eq!(all_events.len(), 3);
        assert_eq!(all_events[0].event_type, "turn.started");
        assert_eq!(all_events[0].payload["content"], "New browser event!");
        assert_eq!(all_events[1].event_type, "text.delta");
        assert_eq!(all_events[1].payload["delta"], "Noted with context!");
        assert_eq!(all_events[2].event_type, "turn.completed");
        assert_eq!(all_events[2].payload["text"], "Noted with context!");

        // Verify subscribed session received the streamed frames.
        let f1: Value = serde_json::from_str(&rx.try_recv().unwrap()).unwrap();
        let f2: Value = serde_json::from_str(&rx.try_recv().unwrap()).unwrap();
        let f3: Value = serde_json::from_str(&rx.try_recv().unwrap()).unwrap();
        assert_eq!(f1["params"]["type"], "turn.started");
        assert_eq!(f2["params"]["type"], "text.delta");
        assert_eq!(f3["params"]["type"], "turn.completed");

        // Revoking the chat blocks subsequent companion notifications immediately.
        store.set_local_chat_shared(&tid, false).unwrap();
        let revoked_err = engine
            .dispatch_companion_notification(
                "aslan",
                &tid,
                "",
                "",
                "Should be blocked after revoke",
                Some(session.clone()),
            )
            .await
            .unwrap_err();
        assert_eq!(revoked_err.code, rpc_error::THREAD_NOT_ALLOWED);

        // Ephemeral notifications without a shared chat or exposed external thread are denied.
        let ephemeral_err = engine
            .dispatch_companion_notification(
                "aslan",
                "",
                "ollama",
                "llama3.2",
                "Should not run unbound",
                Some(session.clone()),
            )
            .await
            .unwrap_err();
        assert_eq!(ephemeral_err.code, rpc_error::THREAD_NOT_ALLOWED);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn local_companion_enforces_shared_chats_and_preserves_external_and_remote_grants() {
        let (dir, engine, remote, remote_session) = setup_engine().await;
        let companion = engine.store().ensure_local_companion_grant().unwrap();
        let (tx, mut rx) = mpsc::channel::<String>(32);
        let comp_session = Arc::new(RpcSessionCtx::new(
            companion.connection_id.clone(),
            tx,
            Arc::new(AtomicU64::new(0)),
        ));
        engine.register_session(&comp_session).await;

        // 1. Remote consumer still creates, lists, and subscribes to its own thread.
        let remote_created = engine
            .handle_request(
                &remote,
                remote.grant_generation,
                "thread.create",
                &json!({ "providerId": "codex", "model": "gpt-5.4", "title": "Remote Thread", "clientRequestId": "rem-1" }),
                &remote_session,
            )
            .await
            .unwrap();
        let remote_tid = remote_created["threadId"].as_str().unwrap().to_string();
        let remote_list = engine
            .handle_request(&remote, remote.grant_generation, "thread.list", &json!({}), &remote_session)
            .await
            .unwrap();
        assert_eq!(remote_list["threads"].as_array().unwrap().len(), 1);
        assert_eq!(remote_list["threads"][0]["threadId"], remote_tid);

        // Local companion cannot access remote consumer's thread (CrossConnection -> FORBIDDEN).
        for (method, params) in [
            ("thread.subscribe", json!({ "threadId": remote_tid, "afterSeq": 0 })),
            ("turn.start", json!({ "threadId": remote_tid, "content": "hi" })),
            ("turn.cancel", json!({ "threadId": remote_tid, "turnId": "t1" })),
        ] {
            let err = engine
                .handle_request(&companion, companion.grant_generation, method, &params, &comp_session)
                .await
                .unwrap_err();
            assert_eq!(err.code, rpc_error::FORBIDDEN, "expected FORBIDDEN on {method}");
        }

        // 2. Local companion cannot call `thread.create`.
        let create_err = engine
            .handle_request(
                &companion,
                companion.grant_generation,
                "thread.create",
                &json!({ "providerId": "codex", "model": "gpt-5.4", "title": "Blocked" }),
                &comp_session,
            )
            .await
            .unwrap_err();
        assert_eq!(create_err.code, rpc_error::FORBIDDEN);

        // 3. Old private Chrome-created thread (`shared = false`) is hidden and denied across all calls.
        let old_tid = "thr_legacy_private";
        engine
            .store()
            .insert_thread(&StoredThread {
                thread_id: old_tid.into(),
                owner_local_id: companion.local_id,
                connection_id: LOCAL_COMPANION_CONNECTION_ID.into(),
                provider_id: "codex".into(),
                model: "gpt-5.4".into(),
                title: "Legacy Private".into(),
                created_at: now_ms(),
                native_thread_id: None,
                workspace_root: None,
                shared: false,
            })
            .unwrap();
        let list0 = engine
            .handle_request(&companion, companion.grant_generation, "thread.list", &json!({}), &comp_session)
            .await
            .unwrap();
        assert!(list0["threads"].as_array().unwrap().is_empty());
        for (method, params) in [
            ("thread.subscribe", json!({ "threadId": old_tid, "afterSeq": 0 })),
            ("turn.start", json!({ "threadId": old_tid, "content": "hi" })),
            ("turn.cancel", json!({ "threadId": old_tid, "turnId": "t1" })),
        ] {
            let err = engine
                .handle_request(&companion, companion.grant_generation, method, &params, &comp_session)
                .await
                .unwrap_err();
            assert_eq!(err.code, rpc_error::THREAD_NOT_ALLOWED, "expected THREAD_NOT_ALLOWED on {method}");
        }

        // Even adding the local thread ID to `ext_allowed_threads` cannot bypass `threads.shared`.
        engine.store().allow_ext_thread(old_tid).unwrap();
        let companion = engine.store().ensure_local_companion_grant().unwrap();
        let bypass_err = engine
            .handle_request(
                &companion,
                companion.grant_generation,
                "thread.subscribe",
                &json!({ "threadId": old_tid, "afterSeq": 0 }),
                &comp_session,
            )
            .await
            .unwrap_err();
        assert_eq!(bypass_err.code, rpc_error::THREAD_NOT_ALLOWED);

        // 4. Owner shares the old thread -> visible, subscribable, cancellable.
        engine.store().set_local_chat_shared(old_tid, true).unwrap();
        let list1 = engine
            .handle_request(&companion, companion.grant_generation, "thread.list", &json!({}), &comp_session)
            .await
            .unwrap();
        assert_eq!(list1["threads"].as_array().unwrap().len(), 1);
        assert_eq!(list1["threads"][0]["threadId"], old_tid);
        let sub1 = engine
            .handle_request(
                &companion,
                companion.grant_generation,
                "thread.subscribe",
                &json!({ "threadId": old_tid, "afterSeq": 0 }),
                &comp_session,
            )
            .await
            .unwrap();
        assert_eq!(sub1["subscribed"], true);

        // 5. Owner revokes -> generation bumped, event fan-out suppressed, tool dispatch denied, all calls denied.
        let prev_gen = companion.grant_generation;
        engine.store().set_local_chat_shared(old_tid, false).unwrap();
        let companion = engine.store().ensure_local_companion_grant().unwrap();
        assert_eq!(companion.grant_generation, prev_gen + 1);

        let ev = engine
            .store()
            .append_event(old_tid, "turn_x", "text.delta", json!({ "delta": "secret" }))
            .unwrap();
        engine.emit_turn_event(LOCAL_COMPANION_CONNECTION_ID, old_tid, &ev, Some(&comp_session.out_tx));
        assert!(rx.try_recv().is_err(), "revoked chat events must never be emitted to companion");

        let tools = vec![ToolSpec {
            name: "browser_list_tabs".into(),
            description: "List".into(),
            access: "read".into(),
            input_schema: json!({}),
        }];
        let tool_disp = engine.make_tool_dispatcher(
            LOCAL_COMPANION_CONNECTION_ID.into(),
            companion.grant_generation,
            Some(companion.local_id),
            old_tid.into(),
            "turn_x".into(),
            &tools,
            Some(comp_session.as_ref()),
            false,
        );
        let tool_res = (tool_disp)("browser_list_tabs".into(), json!({})).await;
        assert_eq!(tool_res["ok"], false);
        assert!(tool_res["error"].as_str().unwrap().contains("thread_not_allowed"));

        // 6. Explicit external thread grant still works independently.
        engine.store().allow_ext_thread("ext-native-42").unwrap();
        let companion = engine.store().ensure_local_companion_grant().unwrap();
        let ext_ok = engine
            .authorize_thread_access(
                &companion,
                companion.grant_generation,
                "ext-native-42",
                ActionKind::StartTurn,
            )
            .await;
        assert!(ext_ok.is_ok());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn concurrent_thread_create_and_turn_start_produce_zero_duplicates() {
        let dir = create_private_temp_dir("aslan-rpc-concurrent-idem-test").unwrap();
        let store = StateStore::open(&dir).unwrap();
        let engine = RpcEngine::new(store.clone());
        engine
            .set_providers_for_test(vec![DiscoveredProvider {
                info: ProviderInfo {
                    id: "mock-fast".into(),
                    driver: "mock-fast".into(),
                    display_name: "Mock Fast".into(),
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

        let mut grant = StoredGrant {
            local_id: 0,
            connection_id: "conn_conc".into(),
            origin: "https://app.example".into(),
            ws_url: "wss://app.example/aslan/ws".into(),
            app_name: "Concurrent Test".into(),
            account_subject: "alice@example.com".into(),
            bridge_name: "Dev".into(),
            status: "active".into(),
            grant_generation: 1,
            max_isolation_tier: IsolationTier::ToolsOnly,
            allowed_providers: vec!["mock-fast".into()],
            allowed_models: vec!["*".into()],
            allowed_threads: vec![],
            allow_consumer_tools: true,
            created_at: now_ms(),
            expires_at: None,
        };
        grant.local_id = store.insert_grant(&grant).unwrap();

        // 1. 50 concurrent identical `thread.create` requests must produce 0 duplicates.
        let barrier_thr = Arc::new(tokio::sync::Barrier::new(50));
        let mut thr_handles = Vec::with_capacity(50);
        for _ in 0..50 {
            let eng = engine.clone();
            let g = grant.clone();
            let b = barrier_thr.clone();
            thr_handles.push(tokio::spawn(async move {
                let (tx, _rx) = mpsc::channel(16);
                let sess = RpcSessionCtx::new(g.connection_id.clone(), tx, Arc::new(AtomicU64::new(0)));
                b.wait().await;
                eng.handle_request(
                    &g,
                    1,
                    "thread.create",
                    &json!({
                        "providerId": "mock-fast",
                        "model": "m1",
                        "title": "Race Thread",
                        "clientRequestId": "idem-thr-50"
                    }),
                    &sess,
                )
                .await
                .unwrap()
            }));
        }
        let mut thread_ids = HashSet::new();
        for h in thr_handles {
            let res = h.await.unwrap();
            let tid = res["threadId"].as_str().unwrap().to_string();
            thread_ids.insert(tid);
        }
        assert_eq!(thread_ids.len(), 1, "50 concurrent thread.create must yield exactly 1 threadId");
        let shared_tid = thread_ids.into_iter().next().unwrap();
        assert_eq!(
            store.list_threads_for_connection(&grant.connection_id).unwrap().len(),
            1,
            "SQLite threads table must contain exactly 1 row"
        );

        // 2. 30 concurrent identical `turn.start` requests must produce 0 duplicates.
        let barrier_turn = Arc::new(tokio::sync::Barrier::new(30));
        let mut turn_handles = Vec::with_capacity(30);
        for _ in 0..30 {
            let eng = engine.clone();
            let g = grant.clone();
            let tid = shared_tid.clone();
            let b = barrier_turn.clone();
            turn_handles.push(tokio::spawn(async move {
                let (tx, _rx) = mpsc::channel(32);
                let sess = RpcSessionCtx::new(g.connection_id.clone(), tx, Arc::new(AtomicU64::new(0)));
                b.wait().await;
                eng.handle_request(
                    &g,
                    1,
                    "turn.start",
                    &json!({
                        "threadId": tid,
                        "content": "hello concurrently",
                        "clientRequestId": "idem-turn-30"
                    }),
                    &sess,
                )
                .await
                .unwrap()
            }));
        }
        let mut turn_ids = HashSet::new();
        for h in turn_handles {
            let res = h.await.unwrap();
            let tuid = res["turnId"].as_str().unwrap().to_string();
            turn_ids.insert(tuid);
        }
        assert_eq!(turn_ids.len(), 1, "30 concurrent turn.start must yield exactly 1 turnId");
        // Let the single background mock-fast turn settle.
        tokio::time::sleep(std::time::Duration::from_millis(40)).await;
        let events = store.events_after(&shared_tid, 0).unwrap();
        let started_count = events.iter().filter(|e| e.event_type == "turn.started").count();
        assert_eq!(started_count, 1, "SQLite turn_events must contain exactly 1 turn.started event");

        let _ = std::fs::remove_dir_all(&dir);
    }
}

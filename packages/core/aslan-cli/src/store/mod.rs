//! Durable SQLite WAL state store for grants, Ed25519 keys, threads, turn events,
//! idempotency records, and local browser companion user scripts.

mod chrome;

use anyhow::{Context, Result};
use aslan_protocol::IsolationTier;
use ed25519_dalek::{SigningKey, VerifyingKey};
use policy_kernel::{transition_turn, ConnectionStatus, GrantRecord, TurnStatus};
use rand::rngs::OsRng;
use rusqlite::{params, Connection, TransactionBehavior};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use crate::platform::{
    default_bridge_name, ensure_private_dir, restrict_private_file, write_private_file,
};

/// Reserved Grant connection ID for the first-party local browser companion
/// (e.g. Aslan Chrome extension) connecting over `ws://127.0.0.1:<port>/aslan/ws`.
pub const LOCAL_COMPANION_CONNECTION_ID: &str = "local-browser-companion";

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StoredGrant {
    pub local_id: u64,
    pub connection_id: String,
    pub origin: String,
    pub ws_url: String,
    pub app_name: String,
    pub account_subject: String,
    pub bridge_name: String,
    pub status: String, // "active" | "paused" | "revoked" | "expired"
    pub grant_generation: u64,
    pub max_isolation_tier: IsolationTier,
    pub allowed_providers: Vec<String>,
    pub allowed_models: Vec<String>, // "provider/model" or "*"
    #[serde(default)]
    pub allowed_threads: Vec<String>, // explicit existing thread IDs; default empty (deny all)
    pub allow_consumer_tools: bool,
    pub created_at: i64,
    #[serde(default)]
    pub expires_at: Option<i64>,
}

impl StoredGrant {
    pub fn kernel_status(&self) -> ConnectionStatus {
        match self.status.as_str() {
            "active" => ConnectionStatus::Active,
            "paused" => ConnectionStatus::Paused,
            "revoked" | "expired" => ConnectionStatus::Revoked,
            _ => ConnectionStatus::Pending,
        }
    }

    pub fn to_kernel_record(&self) -> GrantRecord {
        GrantRecord {
            connection_id: self.local_id,
            status: self.kernel_status(),
            grant_generation: self.grant_generation,
            max_profile: self.max_isolation_tier.as_profile(),
            allow_consumer_tools: self.allow_consumer_tools,
            allow_existing_threads: !self.allowed_threads.is_empty(),
        }
    }

    pub fn is_provider_allowed(&self, provider_id: &str) -> bool {
        self.allowed_providers
            .iter()
            .any(|p| p == "*" || p == provider_id)
    }

    pub fn is_model_allowed(&self, provider_id: &str, model_id: &str) -> bool {
        let full = format!("{provider_id}/{model_id}");
        self.allowed_models.iter().any(|m| {
            m == "*" || m == &format!("{provider_id}/*") || m == &full || m == model_id
        })
    }

    pub fn is_existing_thread_allowed(&self, thread_id: &str) -> bool {
        let trimmed = thread_id.trim();
        !trimmed.is_empty() && self.allowed_threads.iter().any(|id| id == trimmed)
    }

    pub fn is_local_companion(&self) -> bool {
        self.connection_id == LOCAL_COMPANION_CONNECTION_ID
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StoredThread {
    pub thread_id: String,
    pub owner_local_id: u64,
    pub connection_id: String,
    pub provider_id: String,
    pub model: String,
    pub title: String,
    pub created_at: i64,
    #[serde(default)]
    pub native_thread_id: Option<String>,
    #[serde(default)]
    pub workspace_root: Option<String>,
    #[serde(default)]
    pub shared: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredEvent {
    pub thread_id: String,
    pub turn_id: String,
    pub seq: u64,
    #[serde(rename = "type")]
    pub event_type: String,
    pub ts: i64,
    pub payload: Value,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredExtScript {
    pub id: String,
    pub name: String,
    pub matches: Vec<String>,
    pub world: String, // "USER_SCRIPT" | "MAIN"
    pub code: String,
    pub enabled: bool,
    pub auto_send: bool,
    pub target_kind: String, // "existing" | "t3" | "aslan"
    pub thread_id: String,
    pub provider_id: String,
    pub model: String,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredExtEvent {
    pub id: String,
    pub script_id: String,
    pub script_name: String,
    pub event: String,
    pub url: String,
    pub title: String,
    pub payload: Value,
    pub status: String, // "pending" | "sent" | "dismissed" | "failed"
    pub thread_id: String,
    pub reply: String,
    pub error: String,
    pub created_at: i64,
}

#[derive(Debug, Clone)]
pub enum AdmitThreadResult {
    Created(StoredThread),
    Replayed(Value),
    Conflict,
}

#[derive(Debug, Clone)]
pub enum AdmitTurnResult {
    Admitted(StoredEvent),
    Replayed(Value),
    Conflict,
}

#[derive(Clone)]
pub struct StateStore {
    home: PathBuf,
    conn: Arc<Mutex<Connection>>,
}

impl StateStore {
    pub fn open(home: &Path) -> Result<Self> {
        ensure_private_dir(home)?;
        let db_path = home.join("state.db");
        let conn = Connection::open(&db_path)
            .with_context(|| format!("failed to open SQLite DB at {}", db_path.display()))?;
        let _ = restrict_private_file(&db_path);
        conn.execute_batch(
            "PRAGMA journal_mode = WAL;
             PRAGMA synchronous = NORMAL;
             PRAGMA foreign_keys = ON;
             PRAGMA busy_timeout = 5000;
             CREATE TABLE IF NOT EXISTS chrome_pairing (
               slot INTEGER PRIMARY KEY, digest TEXT NOT NULL, expires INTEGER NOT NULL
             );
             CREATE TABLE IF NOT EXISTS chrome_devices (
               id TEXT PRIMARY KEY, digest TEXT UNIQUE NOT NULL, created INTEGER NOT NULL, native_token TEXT
             );
             CREATE TABLE IF NOT EXISTS config (
               key TEXT PRIMARY KEY,
               value TEXT NOT NULL
             );
             CREATE TABLE IF NOT EXISTS grants (
               local_id INTEGER PRIMARY KEY AUTOINCREMENT,
               connection_id TEXT NOT NULL UNIQUE,
               origin TEXT NOT NULL,
               ws_url TEXT NOT NULL,
               app_name TEXT NOT NULL,
               account_subject TEXT NOT NULL,
               bridge_name TEXT NOT NULL,
               status TEXT NOT NULL,
               grant_generation INTEGER NOT NULL DEFAULT 1,
               max_isolation_tier TEXT NOT NULL,
               allowed_providers TEXT NOT NULL,
               allowed_models TEXT NOT NULL,
               allow_consumer_tools INTEGER NOT NULL DEFAULT 1,
               created_at INTEGER NOT NULL
             );
             CREATE TABLE IF NOT EXISTS threads (
               thread_id TEXT PRIMARY KEY,
               owner_local_id INTEGER NOT NULL,
               connection_id TEXT NOT NULL,
               provider_id TEXT NOT NULL,
               model TEXT NOT NULL,
               title TEXT NOT NULL,
               created_at INTEGER NOT NULL
             );
             CREATE TABLE IF NOT EXISTS turn_events (
               thread_id TEXT NOT NULL,
               seq INTEGER NOT NULL,
               turn_id TEXT NOT NULL,
               event_type TEXT NOT NULL,
               ts INTEGER NOT NULL,
               payload TEXT NOT NULL,
               PRIMARY KEY (thread_id, seq)
             );
             CREATE TABLE IF NOT EXISTS turns (
               turn_id TEXT PRIMARY KEY,
               thread_id TEXT NOT NULL,
               connection_id TEXT NOT NULL,
               status TEXT NOT NULL,
               created_at INTEGER NOT NULL,
               updated_at INTEGER NOT NULL
             );
             CREATE TABLE IF NOT EXISTS idempotency (
               connection_id TEXT NOT NULL,
               method TEXT NOT NULL,
               client_request_id TEXT NOT NULL,
               payload_hash TEXT NOT NULL,
               response_json TEXT NOT NULL,
               PRIMARY KEY (connection_id, method, client_request_id)
             );
             CREATE TABLE IF NOT EXISTS ext_scripts (
               id TEXT PRIMARY KEY,
               name TEXT NOT NULL,
               matches_json TEXT NOT NULL,
               world TEXT NOT NULL DEFAULT 'USER_SCRIPT',
               code TEXT NOT NULL,
               enabled INTEGER NOT NULL DEFAULT 1,
               auto_send INTEGER NOT NULL DEFAULT 0,
               target_kind TEXT NOT NULL DEFAULT 'existing',
               thread_id TEXT NOT NULL DEFAULT '',
               provider_id TEXT NOT NULL DEFAULT '',
               model TEXT NOT NULL DEFAULT '',
               created_at INTEGER NOT NULL,
               updated_at INTEGER NOT NULL
             );
             CREATE TABLE IF NOT EXISTS ext_events (
               id TEXT PRIMARY KEY,
               script_id TEXT NOT NULL,
               script_name TEXT NOT NULL,
               event TEXT NOT NULL,
               url TEXT NOT NULL,
               title TEXT NOT NULL,
               payload_json TEXT NOT NULL,
               status TEXT NOT NULL,
               thread_id TEXT NOT NULL DEFAULT '',
               reply TEXT NOT NULL DEFAULT '',
               error TEXT NOT NULL DEFAULT '',
               created_at INTEGER NOT NULL
             );",
        )?;
        if !conn.prepare("SELECT * FROM threads")?.column_names().contains(&"workspace_root") {
            conn.execute("ALTER TABLE threads ADD COLUMN workspace_root TEXT", [])?;
        }
        if !conn.prepare("SELECT * FROM threads")?.column_names().contains(&"shared") {
            // Existing Chrome-created threads default to private (`0`) until explicitly shared by the owner.
            conn.execute("ALTER TABLE threads ADD COLUMN shared INTEGER NOT NULL DEFAULT 0", [])?;
        }
        // Safe migrations for existing SQLite databases.
        let _ = conn.execute("ALTER TABLE threads ADD COLUMN native_thread_id TEXT", []);
        let _ = conn.execute(
            "ALTER TABLE grants ADD COLUMN allowed_threads TEXT NOT NULL DEFAULT '[]'",
            [],
        );
        let _ = conn.execute("ALTER TABLE grants ADD COLUMN expires_at INTEGER", []);
        let store = Self {
            home: home.to_path_buf(),
            conn: Arc::new(Mutex::new(conn)),
        };
        store.migrate_legacy_companion_tier()?;
        Ok(store)
    }

    /// One-time idempotent migration for databases upgraded from pre-fix builds where
    /// `local-browser-companion` had been implicitly bumped to `controls_host` at
    /// `grant_generation == 1`. Leaves explicitly edited grants (`grant_generation > 1`)
    /// completely untouched.
    fn migrate_legacy_companion_tier(&self) -> Result<()> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let already_done: Option<String> = {
            let mut stmt =
                tx.prepare("SELECT value FROM config WHERE key = 'migrated_companion_tier_v1'")?;
            let mut rows = stmt.query([])?;
            if let Some(r) = rows.next()? {
                Some(r.get(0)?)
            } else {
                None
            }
        };
        if already_done.is_some() {
            return Ok(());
        }
        let existing: Option<(i64, String)> = {
            let mut stmt = tx.prepare(
                "SELECT grant_generation, max_isolation_tier FROM grants WHERE connection_id = ?1",
            )?;
            let mut rows = stmt.query(params![LOCAL_COMPANION_CONNECTION_ID])?;
            if let Some(r) = rows.next()? {
                Some((r.get(0)?, r.get(1)?))
            } else {
                None
            }
        };
        let Some((gen, tier_s)) = existing else {
            return Ok(());
        };
        let tier: IsolationTier =
            serde_json::from_str(&tier_s).unwrap_or(IsolationTier::ToolsOnly);
        if gen == 1 && tier == IsolationTier::ControlsHost {
            let tools_only_json = serde_json::to_string(&IsolationTier::ToolsOnly)?;
            tx.execute(
                "UPDATE grants SET max_isolation_tier = ?1, grant_generation = 2 WHERE connection_id = ?2",
                params![tools_only_json, LOCAL_COMPANION_CONNECTION_ID],
            )?;
        }
        tx.execute(
            "INSERT INTO config (key, value) VALUES ('migrated_companion_tier_v1', '1')
             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            [],
        )?;
        tx.commit()?;
        Ok(())
    }

    pub fn home(&self) -> &Path {
        &self.home
    }

    pub fn get_config(&self, key: &str) -> Result<Option<String>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare("SELECT value FROM config WHERE key = ?1")?;
        let mut rows = stmt.query(params![key])?;
        if let Some(row) = rows.next()? {
            Ok(Some(row.get(0)?))
        } else {
            Ok(None)
        }
    }

    pub fn set_config(&self, key: &str, value: &str) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO config (key, value) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            params![key, value],
        )?;
        Ok(())
    }

    pub fn generate_keypair(&self) -> (SigningKey, VerifyingKey) {
        let signing = SigningKey::generate(&mut OsRng);
        let verifying = signing.verifying_key();
        (signing, verifying)
    }

    pub fn save_signing_key(&self, connection_id: &str, signing: &SigningKey) -> Result<()> {
        let key_path = self.home.join("keys").join(format!("{connection_id}.key"));
        write_private_file(&key_path, &signing.to_bytes())
    }

    pub fn load_signing_key(&self, connection_id: &str) -> Result<SigningKey> {
        let key_path = self.home.join("keys").join(format!("{connection_id}.key"));
        let bytes = std::fs::read(&key_path)
            .with_context(|| format!("missing key file {}", key_path.display()))?;
        let arr: [u8; 32] = bytes
            .try_into()
            .map_err(|_| anyhow::anyhow!("corrupt Ed25519 key length"))?;
        Ok(SigningKey::from_bytes(&arr))
    }

    pub fn delete_signing_key(&self, connection_id: &str) {
        let key_path = self.home.join("keys").join(format!("{connection_id}.key"));
        let _ = std::fs::remove_file(key_path);
    }

    /// Ensures the first-party local browser companion Grant exists in `grants` so the
    /// Chrome extension speaks the exact same Aslan JSON-RPC 2.0 protocol and is governed
    /// by the exact same Lean 4–verified `policy-kernel` as remote web consumers.
    pub fn ensure_local_companion_grant(&self) -> Result<StoredGrant> {
        self.migrate_legacy_companion_tier()?;
        let allowed_threads = self.ext_allowed_threads()?;
        if let Some(mut existing) = self.get_grant(LOCAL_COMPANION_CONNECTION_ID)? {
            if existing.allowed_threads != allowed_threads {
                let next_gen = self
                    .update_grant_allowed_threads(LOCAL_COMPANION_CONNECTION_ID, &allowed_threads)?;
                existing.allowed_threads = allowed_threads;
                if let Some(g) = next_gen {
                    existing.grant_generation = g;
                }
            }
            return Ok(existing);
        }
        let bridge_name = self
            .get_config("bridge_name")?
            .unwrap_or_else(default_bridge_name);
        let mut grant = StoredGrant {
            local_id: 0,
            connection_id: LOCAL_COMPANION_CONNECTION_ID.to_string(),
            origin: "chrome-extension://local".to_string(),
            ws_url: String::new(),
            app_name: "Aslan Browser Companion".to_string(),
            account_subject: "local-owner".to_string(),
            bridge_name,
            status: "active".to_string(),
            grant_generation: 1,
            max_isolation_tier: IsolationTier::ToolsOnly,
            allowed_providers: vec!["*".to_string()],
            allowed_models: vec!["*".to_string()],
            allowed_threads,
            allow_consumer_tools: true,
            created_at: now_ms(),
            expires_at: None,
        };
        let id = self.insert_grant(&grant)?;
        grant.local_id = id;
        let _ = self.set_config("migrated_companion_tier_v1", "1");
        Ok(grant)
    }

    pub fn insert_grant(&self, grant: &StoredGrant) -> Result<u64> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO grants (connection_id, origin, ws_url, app_name, account_subject, bridge_name, status, grant_generation, max_isolation_tier, allowed_providers, allowed_models, allowed_threads, allow_consumer_tools, created_at, expires_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15)",
            params![
                grant.connection_id,
                grant.origin,
                grant.ws_url,
                grant.app_name,
                grant.account_subject,
                grant.bridge_name,
                grant.status,
                grant.grant_generation as i64,
                serde_json::to_string(&grant.max_isolation_tier)?,
                serde_json::to_string(&grant.allowed_providers)?,
                serde_json::to_string(&grant.allowed_models)?,
                serde_json::to_string(&grant.allowed_threads)?,
                if grant.allow_consumer_tools { 1 } else { 0 },
                grant.created_at,
                grant.expires_at
            ],
        )?;
        Ok(conn.last_insert_rowid() as u64)
    }

    pub fn list_grants(&self) -> Result<Vec<StoredGrant>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT local_id, connection_id, origin, ws_url, app_name, account_subject, bridge_name, status, grant_generation, max_isolation_tier, allowed_providers, allowed_models, allowed_threads, allow_consumer_tools, created_at, expires_at
             FROM grants ORDER BY created_at DESC",
        )?;
        let rows = stmt.query_map([], |r| {
            let tier_s: String = r.get(9)?;
            let prov_s: String = r.get(10)?;
            let mod_s: String = r.get(11)?;
            let thr_s: String = r.get(12)?;
            Ok(StoredGrant {
                local_id: r.get::<_, i64>(0)? as u64,
                connection_id: r.get(1)?,
                origin: r.get(2)?,
                ws_url: r.get(3)?,
                app_name: r.get(4)?,
                account_subject: r.get(5)?,
                bridge_name: r.get(6)?,
                status: r.get(7)?,
                grant_generation: r.get::<_, i64>(8)? as u64,
                max_isolation_tier: serde_json::from_str(&tier_s).unwrap_or(IsolationTier::ToolsOnly),
                allowed_providers: serde_json::from_str(&prov_s).unwrap_or_default(),
                allowed_models: serde_json::from_str(&mod_s).unwrap_or_default(),
                allowed_threads: serde_json::from_str(&thr_s).unwrap_or_default(),
                allow_consumer_tools: r.get::<_, i64>(13)? != 0,
                created_at: r.get(14)?,
                expires_at: r.get(15)?,
            })
        })?;
        let mut out = Vec::new();
        for item in rows {
            out.push(item?);
        }
        Ok(out)
    }

    pub fn list_remote_grants(&self) -> Result<Vec<StoredGrant>> {
        Ok(self
            .list_grants()?
            .into_iter()
            .filter(|g| !g.is_local_companion() && !g.ws_url.is_empty())
            .collect())
    }

    pub fn get_grant(&self, connection_id: &str) -> Result<Option<StoredGrant>> {
        Ok(self
            .list_grants()?
            .into_iter()
            .find(|g| g.connection_id == connection_id))
    }

    pub fn revoke_grant(&self, query: &str) -> Result<Option<StoredGrant>> {
        let grants = self.list_grants()?;
        let found = grants.into_iter().find(|g| {
            g.connection_id == query
                || g.origin == query
                || g.app_name.eq_ignore_ascii_case(query)
        });
        let Some(mut g) = found else {
            return Ok(None);
        };
        let next_gen = g.grant_generation + 1;
        {
            let conn = self.conn.lock().unwrap();
            conn.execute(
                "UPDATE grants SET status = 'revoked', grant_generation = ?1 WHERE connection_id = ?2",
                params![next_gen as i64, g.connection_id],
            )?;
        }
        self.delete_signing_key(&g.connection_id);
        g.status = "revoked".into();
        g.grant_generation = next_gen;
        Ok(Some(g))
    }

    /// Marks a grant terminally expired (TTL elapsed or consumer reported `connection_expired`),
    /// increments `grant_generation`, and wipes its Ed25519 signing key.
    pub fn mark_grant_expired(&self, connection_id: &str) -> Result<Option<StoredGrant>> {
        let Some(mut g) = self.get_grant(connection_id)? else {
            return Ok(None);
        };
        let next_gen = g.grant_generation + 1;
        {
            let conn = self.conn.lock().unwrap();
            conn.execute(
                "UPDATE grants SET status = 'expired', grant_generation = ?1 WHERE connection_id = ?2",
                params![next_gen as i64, g.connection_id],
            )?;
        }
        self.delete_signing_key(&g.connection_id);
        g.status = "expired".into();
        g.grant_generation = next_gen;
        Ok(Some(g))
    }

    /// Marks a grant terminally revoked after unilateral consumer revocation (`connection_revoked` / 4003),
    /// increments `grant_generation`, and wipes its Ed25519 signing key.
    pub fn mark_grant_revoked_by_consumer(
        &self,
        connection_id: &str,
    ) -> Result<Option<StoredGrant>> {
        let Some(mut g) = self.get_grant(connection_id)? else {
            return Ok(None);
        };
        let next_gen = g.grant_generation + 1;
        {
            let conn = self.conn.lock().unwrap();
            conn.execute(
                "UPDATE grants SET status = 'revoked', grant_generation = ?1 WHERE connection_id = ?2",
                params![next_gen as i64, g.connection_id],
            )?;
        }
        self.delete_signing_key(&g.connection_id);
        g.status = "revoked".into();
        g.grant_generation = next_gen;
        Ok(Some(g))
    }

    /// Permanently removes a single *revoked* or *expired* grant and its associated threads/events/turns/idempotency.
    /// Refuses to delete active or paused grants (must be revoked or expired first).
    pub fn delete_revoked_grant(&self, connection_id: &str) -> Result<bool> {
        let Some(g) = self.get_grant(connection_id)? else {
            return Ok(false);
        };
        if g.status != "revoked" && g.status != "expired" {
            anyhow::bail!("grant must be revoked or expired before it can be removed");
        }
        let conn = self.conn.lock().unwrap();
        let _ = conn.execute(
            "DELETE FROM turn_events WHERE thread_id IN (SELECT thread_id FROM threads WHERE connection_id = ?1)",
            params![connection_id],
        );
        let _ = conn.execute("DELETE FROM turns WHERE connection_id = ?1", params![connection_id]);
        let _ = conn.execute("DELETE FROM threads WHERE connection_id = ?1", params![connection_id]);
        let _ = conn.execute("DELETE FROM idempotency WHERE connection_id = ?1", params![connection_id]);
        let n = conn.execute(
            "DELETE FROM grants WHERE connection_id = ?1 AND status IN ('revoked', 'expired')",
            params![connection_id],
        )?;
        Ok(n > 0)
    }

    /// Permanently removes all revoked and expired grants and their associated records.
    pub fn clear_revoked_grants(&self) -> Result<usize> {
        let dead_ids: Vec<String> = self
            .list_grants()?
            .into_iter()
            .filter(|g| g.status == "revoked" || g.status == "expired")
            .map(|g| g.connection_id)
            .collect();
        let mut removed = 0;
        for cid in dead_ids {
            if self.delete_revoked_grant(&cid)? {
                removed += 1;
            }
        }
        Ok(removed)
    }

    pub fn set_all_paused(&self, paused: bool) -> Result<usize> {
        let conn = self.conn.lock().unwrap();
        let (from, to) = if paused {
            ("active", "paused")
        } else {
            ("paused", "active")
        };
        let n = conn.execute(
            "UPDATE grants SET status = ?1 WHERE status = ?2 AND connection_id != ?3",
            params![to, from, LOCAL_COMPANION_CONNECTION_ID],
        )?;
        Ok(n)
    }

    pub fn set_grant_paused(&self, connection_id: &str, paused: bool) -> Result<bool> {
        let conn = self.conn.lock().unwrap();
        let (from, to) = if paused {
            ("active", "paused")
        } else {
            ("paused", "active")
        };
        let n = conn.execute(
            "UPDATE grants SET status = ?1 WHERE connection_id = ?2 AND status = ?3",
            params![to, connection_id, from],
        )?;
        Ok(n > 0)
    }

    pub fn update_grant_allowed_threads(
        &self,
        connection_id: &str,
        allowed_threads: &[String],
    ) -> Result<Option<u64>> {
        let conn = self.conn.lock().unwrap();
        let changed = conn.execute(
            "UPDATE grants SET allowed_threads = ?1, grant_generation = grant_generation + 1 WHERE connection_id = ?2",
            params![serde_json::to_string(allowed_threads)?, connection_id],
        )?;
        if changed == 0 {
            return Ok(None);
        }
        let gen: i64 = conn.query_row(
            "SELECT grant_generation FROM grants WHERE connection_id = ?1",
            params![connection_id],
            |r| r.get(0),
        )?;
        Ok(Some(gen as u64))
    }

    pub fn update_grant_policy(
        &self,
        connection_id: &str,
        allowed_providers: &[String],
        allowed_models: &[String],
        allow_consumer_tools: bool,
        max_isolation_tier: Option<IsolationTier>,
    ) -> Result<Option<StoredGrant>> {
        let Some(mut g) = self.get_grant(connection_id)? else {
            return Ok(None);
        };
        if g.status == "revoked" || g.status == "expired" {
            anyhow::bail!("cannot edit a {} grant", g.status);
        }
        let next_gen = g.grant_generation + 1;
        let next_tier = max_isolation_tier.unwrap_or(g.max_isolation_tier);
        {
            let conn = self.conn.lock().unwrap();
            conn.execute(
                "UPDATE grants SET allowed_providers = ?1, allowed_models = ?2, allow_consumer_tools = ?3, max_isolation_tier = ?4, grant_generation = ?5 WHERE connection_id = ?6",
                params![
                    serde_json::to_string(allowed_providers)?,
                    serde_json::to_string(allowed_models)?,
                    if allow_consumer_tools { 1 } else { 0 },
                    serde_json::to_string(&next_tier)?,
                    next_gen as i64,
                    connection_id
                ],
            )?;
        }
        g.allowed_providers = allowed_providers.to_vec();
        g.allowed_models = allowed_models.to_vec();
        g.allow_consumer_tools = allow_consumer_tools;
        g.max_isolation_tier = next_tier;
        g.grant_generation = next_gen;
        Ok(Some(g))
    }

    pub fn insert_thread(&self, t: &StoredThread) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO threads (thread_id, owner_local_id, connection_id, provider_id, model, title, created_at, native_thread_id, workspace_root, shared)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
            params![
                t.thread_id,
                t.owner_local_id as i64,
                t.connection_id,
                t.provider_id,
                t.model,
                t.title,
                t.created_at,
                t.native_thread_id,
                t.workspace_root,
                if t.shared { 1 } else { 0 }
            ],
        )?;
        Ok(())
    }

    pub fn set_native_thread_id(&self, thread_id: &str, native_thread_id: &str) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "UPDATE threads SET native_thread_id = ?1 WHERE thread_id = ?2",
            params![native_thread_id, thread_id],
        )?;
        Ok(())
    }

    /// Shares or revokes a local companion chat owned by `local-browser-companion`.
    /// Never modifies remote consumer threads. Revoking atomically bumps the local
    /// companion `grant_generation` so active sockets and in-flight turns are fenced.
    pub fn set_local_chat_shared(&self, thread_id: &str, shared: bool) -> Result<Option<StoredThread>> {
        let trimmed = thread_id.trim();
        if trimmed.is_empty() {
            return Ok(None);
        }
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let changed = tx.execute(
            "UPDATE threads SET shared = ?1 WHERE thread_id = ?2 AND connection_id = ?3",
            params![if shared { 1 } else { 0 }, trimmed, LOCAL_COMPANION_CONNECTION_ID],
        )?;
        if changed == 0 {
            return Ok(None);
        }
        if !shared {
            tx.execute(
                "UPDATE grants SET grant_generation = grant_generation + 1 WHERE connection_id = ?1",
                params![LOCAL_COMPANION_CONNECTION_ID],
            )?;
        }
        let updated = {
            let mut stmt = tx.prepare(
                "SELECT thread_id, owner_local_id, connection_id, provider_id, model, title, created_at, native_thread_id, workspace_root, shared FROM threads WHERE thread_id = ?1 AND connection_id = ?2",
            )?;
            let mut rows = stmt.query(params![trimmed, LOCAL_COMPANION_CONNECTION_ID])?;
            if let Some(r) = rows.next()? {
                Some(StoredThread {
                    thread_id: r.get(0)?,
                    owner_local_id: r.get::<_, i64>(1)? as u64,
                    connection_id: r.get(2)?,
                    provider_id: r.get(3)?,
                    model: r.get(4)?,
                    title: r.get(5)?,
                    created_at: r.get(6)?,
                    native_thread_id: r.get(7)?,
                    workspace_root: r.get(8)?,
                    shared: r.get::<_, i64>(9)? != 0,
                })
            } else {
                None
            }
        };
        tx.commit()?;
        Ok(updated)
    }

    pub fn get_thread(&self, thread_id: &str) -> Result<Option<StoredThread>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT thread_id, owner_local_id, connection_id, provider_id, model, title, created_at, native_thread_id, workspace_root, shared FROM threads WHERE thread_id = ?1",
        )?;
        let mut rows = stmt.query(params![thread_id])?;
        if let Some(r) = rows.next()? {
            Ok(Some(StoredThread {
                thread_id: r.get(0)?,
                owner_local_id: r.get::<_, i64>(1)? as u64,
                connection_id: r.get(2)?,
                provider_id: r.get(3)?,
                model: r.get(4)?,
                title: r.get(5)?,
                created_at: r.get(6)?,
                native_thread_id: r.get(7)?,
                workspace_root: r.get(8)?,
                shared: r.get::<_, i64>(9)? != 0,
            }))
        } else {
            Ok(None)
        }
    }

    pub fn list_threads_for_connection(&self, connection_id: &str) -> Result<Vec<StoredThread>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT thread_id, owner_local_id, connection_id, provider_id, model, title, created_at, native_thread_id, workspace_root, shared FROM threads WHERE connection_id = ?1 ORDER BY created_at DESC",
        )?;
        let rows = stmt.query_map(params![connection_id], |r| {
            Ok(StoredThread {
                thread_id: r.get(0)?,
                owner_local_id: r.get::<_, i64>(1)? as u64,
                connection_id: r.get(2)?,
                provider_id: r.get(3)?,
                model: r.get(4)?,
                title: r.get(5)?,
                created_at: r.get(6)?,
                native_thread_id: r.get(7)?,
                workspace_root: r.get(8)?,
                shared: r.get::<_, i64>(9)? != 0,
            })
        })?;
        let mut out = Vec::new();
        for item in rows {
            out.push(item?);
        }
        Ok(out)
    }

    /// Reconstructs prior user/assistant turns for a thread so stateless single-turn CLI
    /// invocations preserve conversation continuity across turns.
    pub fn prior_turns_context(
        &self,
        thread_id: &str,
        exclude_turn_id: &str,
        max_chars: usize,
    ) -> Vec<(String, String)> {
        let Ok(events) = self.events_after(thread_id, 0) else {
            return Vec::new();
        };
        let mut turns: Vec<(String, String, String)> = Vec::new();
        for ev in events {
            if ev.turn_id == exclude_turn_id {
                continue;
            }
            if turns.last().map(|t| t.0.as_str()) != Some(ev.turn_id.as_str()) {
                turns.push((ev.turn_id.clone(), String::new(), String::new()));
            }
            let cur = turns.last_mut().unwrap();
            match ev.event_type.as_str() {
                "turn.started" => {
                    if let Some(p) = ev
                        .payload
                        .get("prompt")
                        .or_else(|| ev.payload.get("content"))
                        .and_then(|v| v.as_str())
                    {
                        cur.1 = p.to_string();
                    }
                }
                "text.delta" => {
                    if let Some(d) = ev.payload.get("delta").and_then(|v| v.as_str()) {
                        cur.2.push_str(d);
                    }
                }
                _ => {}
            }
        }
        let mut out = Vec::new();
        let mut budget = max_chars;
        for (_, u, a) in turns.into_iter().rev() {
            if u.is_empty() && a.is_empty() {
                continue;
            }
            let cost = u.len() + a.len();
            if cost > budget && !out.is_empty() {
                break;
            }
            budget = budget.saturating_sub(cost);
            out.push((u, a));
        }
        out.reverse();
        out
    }

    pub fn append_event(
        &self,
        thread_id: &str,
        turn_id: &str,
        event_type: &str,
        payload: Value,
    ) -> Result<StoredEvent> {
        let conn = self.conn.lock().unwrap();
        let max_seq: i64 = conn.query_row(
            "SELECT COALESCE(MAX(seq), 0) FROM turn_events WHERE thread_id = ?1",
            params![thread_id],
            |r| r.get(0),
        )?;
        let seq = (max_seq + 1) as u64;
        let ts = now_ms();
        conn.execute(
            "INSERT INTO turn_events (thread_id, seq, turn_id, event_type, ts, payload) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![
                thread_id,
                seq as i64,
                turn_id,
                event_type,
                ts,
                serde_json::to_string(&payload)?
            ],
        )?;
        Ok(StoredEvent {
            thread_id: thread_id.to_string(),
            turn_id: turn_id.to_string(),
            seq,
            event_type: event_type.to_string(),
            ts,
            payload,
        })
    }

    pub fn events_after(&self, thread_id: &str, after_seq: u64) -> Result<Vec<StoredEvent>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT thread_id, turn_id, seq, event_type, ts, payload FROM turn_events WHERE thread_id = ?1 AND seq > ?2 ORDER BY seq ASC",
        )?;
        let rows = stmt.query_map(params![thread_id, after_seq as i64], |r| {
            let p_str: String = r.get(5)?;
            Ok(StoredEvent {
                thread_id: r.get(0)?,
                turn_id: r.get(1)?,
                seq: r.get::<_, i64>(2)? as u64,
                event_type: r.get(3)?,
                ts: r.get(4)?,
                payload: serde_json::from_str(&p_str).unwrap_or(Value::Null),
            })
        })?;
        let mut out = Vec::new();
        for item in rows {
            out.push(item?);
        }
        Ok(out)
    }

    // ---- Durable Turn Lifecycle & Startup Recovery (`policy_kernel::transition_turn`) ----

    pub fn insert_turn(
        &self,
        turn_id: &str,
        thread_id: &str,
        connection_id: &str,
        status: TurnStatus,
    ) -> Result<()> {
        let now = now_ms();
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO turns (turn_id, thread_id, connection_id, status, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![
                turn_id,
                thread_id,
                connection_id,
                turn_status_as_str(status),
                now,
                now
            ],
        )?;
        Ok(())
    }

    #[allow(dead_code)]
    pub fn get_turn_status(&self, turn_id: &str) -> Result<Option<TurnStatus>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare("SELECT status FROM turns WHERE turn_id = ?1")?;
        let mut rows = stmt.query(params![turn_id])?;
        if let Some(r) = rows.next()? {
            let raw: String = r.get(0)?;
            Ok(Some(parse_turn_status(&raw)))
        } else {
            Ok(None)
        }
    }

    /// Transitions a turn record via the Lean 4–verified `policy_kernel::transition_turn`.
    /// Terminal states absorb late transitions and remain unchanged.
    pub fn update_turn_status(
        &self,
        turn_id: &str,
        target: TurnStatus,
    ) -> Result<Option<TurnStatus>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare("SELECT status FROM turns WHERE turn_id = ?1")?;
        let mut rows = stmt.query(params![turn_id])?;
        let Some(row) = rows.next()? else {
            return Ok(None);
        };
        let raw: String = row.get(0)?;
        drop(rows);
        drop(stmt);

        let current = parse_turn_status(&raw);
        let next = transition_turn(current, target);
        if next != current {
            conn.execute(
                "UPDATE turns SET status = ?1, updated_at = ?2 WHERE turn_id = ?3",
                params![turn_status_as_str(next), now_ms(), turn_id],
            )?;
        }
        Ok(Some(next))
    }

    /// Called on daemon startup to recover any turns left in `running` state after a crash
    /// or forced restart, transitioning each via `policy_kernel::transition_turn` to
    /// `Interrupted` and appending a `turn.interrupted` event.
    pub fn recover_interrupted_turns(&self) -> Result<usize> {
        let running: Vec<(String, String)> = {
            let conn = self.conn.lock().unwrap();
            let mut stmt = conn.prepare(
                "SELECT turn_id, thread_id FROM turns WHERE status = 'running' ORDER BY created_at ASC",
            )?;
            let rows = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?;
            let mut out = Vec::new();
            for item in rows {
                out.push(item?);
            }
            out
        };

        let mut recovered = 0;
        for (turn_id, thread_id) in running {
            let next = transition_turn(TurnStatus::Running, TurnStatus::Interrupted);
            if next == TurnStatus::Interrupted {
                {
                    let conn = self.conn.lock().unwrap();
                    conn.execute(
                        "UPDATE turns SET status = ?1, updated_at = ?2 WHERE turn_id = ?3 AND status = 'running'",
                        params![turn_status_as_str(next), now_ms(), turn_id],
                    )?;
                }
                self.append_event(
                    &thread_id,
                    &turn_id,
                    "turn.interrupted",
                    json!({ "reason": "daemon_restart" }),
                )?;
                recovered += 1;
            }
        }
        Ok(recovered)
    }

    /// Atomically checks idempotency, inserts a new thread, and records the idempotency
    /// key inside a single `BEGIN IMMEDIATE` transaction so concurrent duplicate requests
    /// can never create duplicate threads.
    pub fn admit_thread_create(
        &self,
        connection_id: &str,
        idempotency_key: Option<&str>,
        payload_hash: &str,
        thread: &StoredThread,
        response_if_created: &Value,
    ) -> Result<AdmitThreadResult> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let key = idempotency_key.filter(|k| !k.is_empty());

        if let Some(k) = key {
            let existing: Option<(String, String)> = {
                let mut stmt = tx.prepare(
                    "SELECT payload_hash, response_json FROM idempotency WHERE connection_id = ?1 AND method = 'thread.create' AND client_request_id = ?2",
                )?;
                let mut rows = stmt.query(params![connection_id, k])?;
                if let Some(r) = rows.next()? {
                    Some((r.get(0)?, r.get(1)?))
                } else {
                    None
                }
            };
            if let Some((stored_hash, resp_s)) = existing {
                if stored_hash != payload_hash {
                    return Ok(AdmitThreadResult::Conflict);
                }
                let val: Value = serde_json::from_str(&resp_s)?;
                return Ok(AdmitThreadResult::Replayed(val));
            }
        }

        tx.execute(
            "INSERT INTO threads (thread_id, owner_local_id, connection_id, provider_id, model, title, created_at, native_thread_id, workspace_root, shared)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
            params![
                thread.thread_id,
                thread.owner_local_id as i64,
                thread.connection_id,
                thread.provider_id,
                thread.model,
                thread.title,
                thread.created_at,
                thread.native_thread_id,
                thread.workspace_root,
                if thread.shared { 1 } else { 0 }
            ],
        )?;

        if let Some(k) = key {
            tx.execute(
                "INSERT INTO idempotency (connection_id, method, client_request_id, payload_hash, response_json)
                 VALUES (?1, 'thread.create', ?2, ?3, ?4)",
                params![
                    connection_id,
                    k,
                    payload_hash,
                    serde_json::to_string(response_if_created)?
                ],
            )?;
        }

        tx.commit()?;
        Ok(AdmitThreadResult::Created(thread.clone()))
    }

    /// Atomically checks idempotency, inserts the `running` turn record, appends the
    /// initial `turn.started` event, and records the idempotency key inside a single
    /// `BEGIN IMMEDIATE` transaction so concurrent duplicate `turn.start` requests can
    /// never spawn duplicate turns.
    #[allow(clippy::too_many_arguments)]
    pub fn admit_turn_start(
        &self,
        connection_id: &str,
        idempotency_key: Option<&str>,
        payload_hash: &str,
        turn_id: &str,
        thread_id: &str,
        content: &str,
        response_if_created: &Value,
    ) -> Result<AdmitTurnResult> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let key = idempotency_key.filter(|k| !k.is_empty());

        if let Some(k) = key {
            let existing: Option<(String, String)> = {
                let mut stmt = tx.prepare(
                    "SELECT payload_hash, response_json FROM idempotency WHERE connection_id = ?1 AND method = 'turn.start' AND client_request_id = ?2",
                )?;
                let mut rows = stmt.query(params![connection_id, k])?;
                if let Some(r) = rows.next()? {
                    Some((r.get(0)?, r.get(1)?))
                } else {
                    None
                }
            };
            if let Some((stored_hash, resp_s)) = existing {
                if stored_hash != payload_hash {
                    return Ok(AdmitTurnResult::Conflict);
                }
                let mut resp: Value = serde_json::from_str(&resp_s)?;
                if let Some(prev_turn_id) = resp
                    .get("turnId")
                    .and_then(|v| v.as_str())
                    .map(String::from)
                {
                    let live_raw: Option<String> = {
                        let mut tstmt = tx.prepare("SELECT status FROM turns WHERE turn_id = ?1")?;
                        let mut trows = tstmt.query(params![prev_turn_id])?;
                        if let Some(tr) = trows.next()? {
                            Some(tr.get(0)?)
                        } else {
                            None
                        }
                    };
                    if let Some(raw) = live_raw {
                        let live_status = parse_turn_status(&raw);
                        if let Some(obj) = resp.as_object_mut() {
                            obj.insert("status".into(), json!(turn_status_as_str(live_status)));
                        }
                    }
                }
                return Ok(AdmitTurnResult::Replayed(resp));
            }
        }

        let now = now_ms();
        tx.execute(
            "INSERT INTO turns (turn_id, thread_id, connection_id, status, created_at, updated_at)
             VALUES (?1, ?2, ?3, 'running', ?4, ?5)",
            params![turn_id, thread_id, connection_id, now, now],
        )?;

        let max_seq: i64 = tx.query_row(
            "SELECT COALESCE(MAX(seq), 0) FROM turn_events WHERE thread_id = ?1",
            params![thread_id],
            |r| r.get(0),
        )?;
        let seq = (max_seq + 1) as u64;
        let payload = json!({ "content": content });
        tx.execute(
            "INSERT INTO turn_events (thread_id, seq, turn_id, event_type, ts, payload)
             VALUES (?1, ?2, ?3, 'turn.started', ?4, ?5)",
            params![
                thread_id,
                seq as i64,
                turn_id,
                now,
                serde_json::to_string(&payload)?
            ],
        )?;

        if let Some(k) = key {
            tx.execute(
                "INSERT INTO idempotency (connection_id, method, client_request_id, payload_hash, response_json)
                 VALUES (?1, 'turn.start', ?2, ?3, ?4)",
                params![
                    connection_id,
                    k,
                    payload_hash,
                    serde_json::to_string(response_if_created)?
                ],
            )?;
        }

        tx.commit()?;
        Ok(AdmitTurnResult::Admitted(StoredEvent {
            thread_id: thread_id.to_string(),
            turn_id: turn_id.to_string(),
            seq,
            event_type: "turn.started".to_string(),
            ts: now,
            payload,
        }))
    }

    #[allow(dead_code)]
    pub fn check_idempotency(
        &self,
        connection_id: &str,
        method: &str,
        client_request_id: &str,
        payload_hash: &str,
    ) -> Result<Option<Result<Value, String>>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT payload_hash, response_json FROM idempotency WHERE connection_id = ?1 AND method = ?2 AND client_request_id = ?3",
        )?;
        let mut rows = stmt.query(params![connection_id, method, client_request_id])?;
        if let Some(r) = rows.next()? {
            let stored_hash: String = r.get(0)?;
            let resp_s: String = r.get(1)?;
            if stored_hash != payload_hash {
                return Ok(Some(Err(
                    "clientRequestId reused with different payload".into(),
                )));
            }
            let val: Value = serde_json::from_str(&resp_s)?;
            return Ok(Some(Ok(val)));
        }
        Ok(None)
    }

    #[allow(dead_code)]
    pub fn record_idempotency(
        &self,
        connection_id: &str,
        method: &str,
        client_request_id: &str,
        payload_hash: &str,
        response: &Value,
    ) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT OR IGNORE INTO idempotency (connection_id, method, client_request_id, payload_hash, response_json)
             VALUES (?1, ?2, ?3, ?4, ?5)",
            params![
                connection_id,
                method,
                client_request_id,
                payload_hash,
                serde_json::to_string(response)?
            ],
        )?;
        Ok(())
    }

    // ---- Generic Browser Companion User Scripts & Notification Events ----

    pub fn ext_scripts_revision(&self) -> Result<u64> {
        let rev_str = self
            .get_config("ext_scripts_revision")?
            .unwrap_or_else(|| "1".into());
        Ok(rev_str.parse::<u64>().unwrap_or(1))
    }

    fn bump_ext_scripts_revision(&self) -> Result<u64> {
        let next = self.ext_scripts_revision()? + 1;
        self.set_config("ext_scripts_revision", &next.to_string())?;
        Ok(next)
    }

    pub fn list_ext_scripts(&self) -> Result<Vec<StoredExtScript>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT id, name, matches_json, world, code, enabled, auto_send, target_kind, thread_id, provider_id, model, created_at, updated_at
             FROM ext_scripts ORDER BY updated_at DESC",
        )?;
        let rows = stmt.query_map([], |r| {
            let matches_s: String = r.get(2)?;
            Ok(StoredExtScript {
                id: r.get(0)?,
                name: r.get(1)?,
                matches: serde_json::from_str(&matches_s).unwrap_or_default(),
                world: r.get(3)?,
                code: r.get(4)?,
                enabled: r.get::<_, i64>(5)? != 0,
                auto_send: r.get::<_, i64>(6)? != 0,
                target_kind: r.get(7)?,
                thread_id: r.get(8)?,
                provider_id: r.get(9)?,
                model: r.get(10)?,
                created_at: r.get(11)?,
                updated_at: r.get(12)?,
            })
        })?;
        let mut out = Vec::new();
        for item in rows {
            out.push(item?);
        }
        Ok(out)
    }

    pub fn get_ext_script(&self, id: &str) -> Result<Option<StoredExtScript>> {
        Ok(self.list_ext_scripts()?.into_iter().find(|s| s.id == id))
    }

    pub fn upsert_ext_script(&self, script: &StoredExtScript) -> Result<StoredExtScript> {
        let now = now_ms();
        let created = self
            .get_ext_script(&script.id)?
            .map(|existing| existing.created_at)
            .unwrap_or(if script.created_at > 0 {
                script.created_at
            } else {
                now
            });
        let saved = StoredExtScript {
            created_at: created,
            updated_at: now,
            ..script.clone()
        };
        {
            let conn = self.conn.lock().unwrap();
            conn.execute(
                "INSERT INTO ext_scripts (id, name, matches_json, world, code, enabled, auto_send, target_kind, thread_id, provider_id, model, created_at, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)
                 ON CONFLICT(id) DO UPDATE SET
                   name = excluded.name,
                   matches_json = excluded.matches_json,
                   world = excluded.world,
                   code = excluded.code,
                   enabled = excluded.enabled,
                   auto_send = excluded.auto_send,
                   target_kind = excluded.target_kind,
                   thread_id = excluded.thread_id,
                   provider_id = excluded.provider_id,
                   model = excluded.model,
                   updated_at = excluded.updated_at",
                params![
                    saved.id,
                    saved.name,
                    serde_json::to_string(&saved.matches)?,
                    saved.world,
                    saved.code,
                    if saved.enabled { 1 } else { 0 },
                    if saved.auto_send { 1 } else { 0 },
                    saved.target_kind,
                    saved.thread_id,
                    saved.provider_id,
                    saved.model,
                    saved.created_at,
                    saved.updated_at
                ],
            )?;
        }
        let _ = self.bump_ext_scripts_revision();
        Ok(saved)
    }

    pub fn toggle_ext_script(
        &self,
        id: &str,
        enabled: Option<bool>,
        auto_send: Option<bool>,
    ) -> Result<Option<StoredExtScript>> {
        let Some(mut s) = self.get_ext_script(id)? else {
            return Ok(None);
        };
        if let Some(e) = enabled {
            s.enabled = e;
        }
        if let Some(a) = auto_send {
            s.auto_send = a;
        }
        Ok(Some(self.upsert_ext_script(&s)?))
    }

    pub fn delete_ext_script(&self, id: &str) -> Result<bool> {
        let n = {
            let conn = self.conn.lock().unwrap();
            conn.execute("DELETE FROM ext_scripts WHERE id = ?1", params![id])?
        };
        if n > 0 {
            let _ = self.bump_ext_scripts_revision();
        }
        Ok(n > 0)
    }

    pub fn insert_ext_event(&self, ev: &StoredExtEvent) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO ext_events (id, script_id, script_name, event, url, title, payload_json, status, thread_id, reply, error, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)",
            params![
                ev.id,
                ev.script_id,
                ev.script_name,
                ev.event,
                ev.url,
                ev.title,
                serde_json::to_string(&ev.payload)?,
                ev.status,
                ev.thread_id,
                ev.reply,
                ev.error,
                ev.created_at
            ],
        )?;
        let _ = conn.execute(
            "DELETE FROM ext_events WHERE id NOT IN (SELECT id FROM ext_events ORDER BY created_at DESC LIMIT 200)",
            [],
        );
        Ok(())
    }

    pub fn list_ext_events(&self, limit: usize) -> Result<Vec<StoredExtEvent>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT id, script_id, script_name, event, url, title, payload_json, status, thread_id, reply, error, created_at
             FROM ext_events ORDER BY created_at DESC LIMIT ?1",
        )?;
        let rows = stmt.query_map(params![limit as i64], |r| {
            let p_str: String = r.get(6)?;
            Ok(StoredExtEvent {
                id: r.get(0)?,
                script_id: r.get(1)?,
                script_name: r.get(2)?,
                event: r.get(3)?,
                url: r.get(4)?,
                title: r.get(5)?,
                payload: serde_json::from_str(&p_str).unwrap_or(Value::Null),
                status: r.get(7)?,
                thread_id: r.get(8)?,
                reply: r.get(9)?,
                error: r.get(10)?,
                created_at: r.get(11)?,
            })
        })?;
        let mut out = Vec::new();
        for item in rows {
            out.push(item?);
        }
        Ok(out)
    }

    pub fn get_ext_event(&self, id: &str) -> Result<Option<StoredExtEvent>> {
        Ok(self.list_ext_events(200)?.into_iter().find(|e| e.id == id))
    }

    pub fn update_ext_event_status(
        &self,
        id: &str,
        status: &str,
        reply: &str,
        error: &str,
    ) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "UPDATE ext_events SET status = ?1, reply = ?2, error = ?3 WHERE id = ?4",
            params![status, reply, error, id],
        )?;
        Ok(())
    }

    // ---- Default-Deny Allowed Existing Threads (synced with local companion Grant) ----

    pub fn ext_allowed_threads(&self) -> Result<Vec<String>> {
        let raw = self.get_config("ext_allowed_threads")?;
        let Some(json_str) = raw else {
            return Ok(Vec::new());
        };
        Ok(serde_json::from_str(&json_str).unwrap_or_default())
    }

    pub fn set_ext_allowed_threads(&self, ids: &[String]) -> Result<Vec<String>> {
        let mut clean: Vec<String> = Vec::new();
        for id in ids {
            let trimmed = id.trim();
            if !trimmed.is_empty() && !clean.iter().any(|x| x == trimmed) {
                clean.push(trimmed.to_string());
            }
        }
        let encoded = serde_json::to_string(&clean)?;
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        tx.execute(
            "INSERT INTO config (key, value) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            params!["ext_allowed_threads", &encoded],
        )?;
        tx.execute(
            "UPDATE grants SET allowed_threads = ?1, grant_generation = grant_generation + 1 WHERE connection_id = ?2",
            params![&encoded, LOCAL_COMPANION_CONNECTION_ID],
        )?;
        tx.commit()?;
        Ok(clean)
    }

    pub fn allow_ext_thread(&self, thread_id: &str) -> Result<Vec<String>> {
        let mut list = self.ext_allowed_threads()?;
        let trimmed = thread_id.trim();
        if !trimmed.is_empty() && !list.iter().any(|x| x == trimmed) {
            list.push(trimmed.to_string());
        }
        self.set_ext_allowed_threads(&list)
    }

    pub fn disallow_ext_thread(&self, thread_id: &str) -> Result<Vec<String>> {
        let trimmed = thread_id.trim();
        let list: Vec<String> = self
            .ext_allowed_threads()?
            .into_iter()
            .filter(|x| x != trimmed)
            .collect();
        self.set_ext_allowed_threads(&list)
    }
}

pub fn turn_status_as_str(status: TurnStatus) -> &'static str {
    match status {
        TurnStatus::Queued => "queued",
        TurnStatus::Running => "running",
        TurnStatus::WaitingInput => "waiting_input",
        TurnStatus::Completed => "completed",
        TurnStatus::Failed => "failed",
        TurnStatus::Cancelled => "cancelled",
        TurnStatus::Interrupted => "interrupted",
    }
}

pub fn parse_turn_status(raw: &str) -> TurnStatus {
    match raw {
        "queued" => TurnStatus::Queued,
        "running" => TurnStatus::Running,
        "waiting_input" => TurnStatus::WaitingInput,
        "completed" => TurnStatus::Completed,
        "failed" => TurnStatus::Failed,
        "cancelled" => TurnStatus::Cancelled,
        "interrupted" => TurnStatus::Interrupted,
        _ => TurnStatus::Failed,
    }
}

pub fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::platform::create_private_temp_dir;
    use serde_json::json;

    fn temp_store() -> (PathBuf, StateStore) {
        let dir = create_private_temp_dir("aslan-store-test").unwrap();
        let store = StateStore::open(&dir).unwrap();
        (dir, store)
    }

    #[test]
    fn grant_lifecycle_revocation_and_key_cleanup() {
        let (dir, store) = temp_store();
        let (sk, _) = store.generate_keypair();
        store.save_signing_key("conn_1", &sk).unwrap();
        assert!(store.load_signing_key("conn_1").is_ok());

        let grant = StoredGrant {
            local_id: 0,
            connection_id: "conn_1".into(),
            origin: "https://app.example".into(),
            ws_url: "wss://app.example/aslan/ws".into(),
            app_name: "Example App".into(),
            account_subject: "alice@example.com".into(),
            bridge_name: "Dev".into(),
            status: "active".into(),
            grant_generation: 1,
            max_isolation_tier: IsolationTier::ToolsOnly,
            allowed_providers: vec!["codex".into()],
            allowed_models: vec!["codex/*".into()],
            allowed_threads: vec![],
            allow_consumer_tools: true,
            created_at: now_ms(),
            expires_at: None,
        };
        store.insert_grant(&grant).unwrap();

        let loaded = store.get_grant("conn_1").unwrap().unwrap();
        assert_eq!(loaded.grant_generation, 1);
        assert!(!loaded.to_kernel_record().allow_existing_threads);
        assert!(loaded.is_provider_allowed("codex"));
        assert!(!loaded.is_provider_allowed("claude"));
        assert!(loaded.is_model_allowed("codex", "gpt-5.4"));
        assert!(!loaded.is_model_allowed("claude", "sonnet"));

        // Update policy bumps grant_generation.
        let updated = store
            .update_grant_policy("conn_1", &["codex".into()], &["codex/gpt-5.4".into()], false, None)
            .unwrap()
            .unwrap();
        assert_eq!(updated.grant_generation, 2);
        assert!(!updated.allow_consumer_tools);

        // Revoke bumps generation again and deletes private key.
        let revoked = store.revoke_grant("conn_1").unwrap().unwrap();
        assert_eq!(revoked.status, "revoked");
        assert_eq!(revoked.grant_generation, 3);
        assert!(store.load_signing_key("conn_1").is_err());

        // Revoked grant can be permanently deleted; active grants cannot.
        assert_eq!(store.delete_revoked_grant("conn_1").unwrap(), true);
        assert!(store.get_grant("conn_1").unwrap().is_none());

        drop(store);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn local_companion_grant_syncs_default_deny_allowed_threads_without_tier_escalation() {
        let (dir, store) = temp_store();
        let g0 = store.ensure_local_companion_grant().unwrap();
        assert!(g0.allowed_threads.is_empty());
        assert_eq!(g0.max_isolation_tier, IsolationTier::ToolsOnly);
        assert_eq!(g0.grant_generation, 1);
        assert!(!g0.to_kernel_record().allow_existing_threads);
        assert!(!g0.is_existing_thread_allowed("thr_abc"));

        store.allow_ext_thread("thr_abc").unwrap();
        let g1 = store.get_grant(LOCAL_COMPANION_CONNECTION_ID).unwrap().unwrap();
        assert_eq!(g1.allowed_threads, vec!["thr_abc".to_string()]);
        assert_eq!(
            g1.max_isolation_tier,
            IsolationTier::ToolsOnly,
            "exposing an existing thread must never escalate max_isolation_tier"
        );
        assert_eq!(g1.grant_generation, 2);
        assert!(g1.to_kernel_record().allow_existing_threads);
        assert!(g1.is_existing_thread_allowed("thr_abc"));
        assert!(!g1.is_existing_thread_allowed("thr_other"));

        store.disallow_ext_thread("thr_abc").unwrap();
        let g2 = store.get_grant(LOCAL_COMPANION_CONNECTION_ID).unwrap().unwrap();
        assert!(g2.allowed_threads.is_empty());
        assert_eq!(g2.max_isolation_tier, IsolationTier::ToolsOnly);
        assert_eq!(g2.grant_generation, 3);
        assert!(!g2.to_kernel_record().allow_existing_threads);

        drop(store);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn mark_grant_expired_and_recover_interrupted_turns_work() {
        let (dir, store) = temp_store();
        let (sk, _) = store.generate_keypair();
        store.save_signing_key("conn_exp", &sk).unwrap();
        let exp_ts = now_ms() + 60_000;
        let grant = StoredGrant {
            local_id: 0,
            connection_id: "conn_exp".into(),
            origin: "https://app.example".into(),
            ws_url: "wss://app.example/aslan/ws".into(),
            app_name: "Expiring App".into(),
            account_subject: "alice@example.com".into(),
            bridge_name: "Dev".into(),
            status: "active".into(),
            grant_generation: 1,
            max_isolation_tier: IsolationTier::ToolsOnly,
            allowed_providers: vec!["codex".into()],
            allowed_models: vec!["*".into()],
            allowed_threads: vec![],
            allow_consumer_tools: true,
            created_at: now_ms(),
            expires_at: Some(exp_ts),
        };
        store.insert_grant(&grant).unwrap();
        assert_eq!(
            store.get_grant("conn_exp").unwrap().unwrap().expires_at,
            Some(exp_ts)
        );

        let expired = store.mark_grant_expired("conn_exp").unwrap().unwrap();
        assert_eq!(expired.status, "expired");
        assert_eq!(expired.grant_generation, 2);
        assert!(expired.kernel_status() == ConnectionStatus::Revoked);
        assert!(store.load_signing_key("conn_exp").is_err());

        // Insert a running turn and a completed turn, then run startup recovery.
        store
            .insert_turn("turn_run", "thr_rec", "conn_exp", TurnStatus::Running)
            .unwrap();
        store
            .insert_turn("turn_done", "thr_rec", "conn_exp", TurnStatus::Completed)
            .unwrap();

        let count = store.recover_interrupted_turns().unwrap();
        assert_eq!(count, 1);
        assert!(store.get_turn_status("turn_run").unwrap() == Some(TurnStatus::Interrupted));
        assert!(store.get_turn_status("turn_done").unwrap() == Some(TurnStatus::Completed));
        // Terminal-state absorption: late completion cannot overwrite Interrupted.
        assert!(
            store
                .update_turn_status("turn_run", TurnStatus::Completed)
                .unwrap()
                == Some(TurnStatus::Interrupted)
        );

        let evs = store.events_after("thr_rec", 0).unwrap();
        assert_eq!(evs.len(), 1);
        assert_eq!(evs[0].turn_id, "turn_run");
        assert_eq!(evs[0].event_type, "turn.interrupted");

        // Expired grant can be cleared via clear_revoked_grants.
        assert_eq!(store.clear_revoked_grants().unwrap(), 1);
        assert!(store.get_grant("conn_exp").unwrap().is_none());

        drop(store);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn idempotency_detects_replay_and_payload_conflict() {
        let (dir, store) = temp_store();
        let resp = json!({ "threadId": "thr_1" });
        store
            .record_idempotency("conn_1", "thread.create", "req_1", "hash_a", &resp)
            .unwrap();

        let same = store
            .check_idempotency("conn_1", "thread.create", "req_1", "hash_a")
            .unwrap()
            .unwrap();
        assert_eq!(same.unwrap(), resp);

        let conflict = store
            .check_idempotency("conn_1", "thread.create", "req_1", "hash_b")
            .unwrap()
            .unwrap();
        assert!(conflict.is_err());

        drop(store);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn events_sequence_monotonically_and_reconstruct_context() {
        let (dir, store) = temp_store();
        let e1 = store
            .append_event("thr_1", "turn_1", "turn.started", json!({ "prompt": "Hello" }))
            .unwrap();
        let e2 = store
            .append_event("thr_1", "turn_1", "text.delta", json!({ "delta": "Hi " }))
            .unwrap();
        let e3 = store
            .append_event("thr_1", "turn_1", "text.delta", json!({ "delta": "there" }))
            .unwrap();
        assert_eq!((e1.seq, e2.seq, e3.seq), (1, 2, 3));

        let after1 = store.events_after("thr_1", 1).unwrap();
        assert_eq!(after1.len(), 2);

        let ctx = store.prior_turns_context("thr_1", "turn_2", 4096);
        assert_eq!(ctx, vec![("Hello".to_string(), "Hi there".to_string())]);

        drop(store);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn legacy_companion_tier_migration_downgrades_gen1_controls_host_and_preserves_explicit_gen2() {
        // Case 1: Legacy DB with local-browser-companion at gen 1 and controls_host migrates to tools_only at gen 2.
        let dir1 = create_private_temp_dir("aslan-migrate-legacy-test").unwrap();
        {
            let store = StateStore::open(&dir1).unwrap();
            store
                .insert_grant(&StoredGrant {
                    local_id: 0,
                    connection_id: LOCAL_COMPANION_CONNECTION_ID.into(),
                    origin: "chrome-extension://local".into(),
                    ws_url: String::new(),
                    app_name: "Aslan Browser Companion".into(),
                    account_subject: "local-owner".into(),
                    bridge_name: "Dev".into(),
                    status: "active".into(),
                    grant_generation: 1,
                    max_isolation_tier: IsolationTier::ControlsHost,
                    allowed_providers: vec!["*".into()],
                    allowed_models: vec!["*".into()],
                    allowed_threads: vec![],
                    allow_consumer_tools: true,
                    created_at: now_ms(),
                    expires_at: None,
                })
                .unwrap();
        }
        // Reopening triggers the one-time idempotent migration.
        let reopened = StateStore::open(&dir1).unwrap();
        let migrated = reopened.ensure_local_companion_grant().unwrap();
        assert_eq!(migrated.max_isolation_tier, IsolationTier::ToolsOnly);
        assert_eq!(migrated.grant_generation, 2);
        assert_eq!(
            reopened.get_config("migrated_companion_tier_v1").unwrap().as_deref(),
            Some("1")
        );
        // Calling ensure_local_companion_grant again is a no-op.
        let again = reopened.ensure_local_companion_grant().unwrap();
        assert_eq!(again.max_isolation_tier, IsolationTier::ToolsOnly);
        assert_eq!(again.grant_generation, 2);
        drop(reopened);
        let _ = std::fs::remove_dir_all(&dir1);

        // Case 2: Explicitly edited grant at gen 2 with controls_host is preserved untouched.
        let dir2 = create_private_temp_dir("aslan-migrate-explicit-test").unwrap();
        {
            let store = StateStore::open(&dir2).unwrap();
            store
                .insert_grant(&StoredGrant {
                    local_id: 0,
                    connection_id: LOCAL_COMPANION_CONNECTION_ID.into(),
                    origin: "chrome-extension://local".into(),
                    ws_url: String::new(),
                    app_name: "Aslan Browser Companion".into(),
                    account_subject: "local-owner".into(),
                    bridge_name: "Dev".into(),
                    status: "active".into(),
                    grant_generation: 2,
                    max_isolation_tier: IsolationTier::ControlsHost,
                    allowed_providers: vec!["*".into()],
                    allowed_models: vec!["*".into()],
                    allowed_threads: vec![],
                    allow_consumer_tools: true,
                    created_at: now_ms(),
                    expires_at: None,
                })
                .unwrap();
        }
        let reopened2 = StateStore::open(&dir2).unwrap();
        let preserved = reopened2.ensure_local_companion_grant().unwrap();
        assert_eq!(preserved.max_isolation_tier, IsolationTier::ControlsHost);
        assert_eq!(preserved.grant_generation, 2);
        assert_eq!(
            reopened2.get_config("migrated_companion_tier_v1").unwrap().as_deref(),
            Some("1")
        );
        drop(reopened2);
        let _ = std::fs::remove_dir_all(&dir2);
    }

    #[test]
    fn legacy_chrome_threads_migrate_to_private_until_reshared_and_remote_threads_stay_isolated() {
        let dir = create_private_temp_dir("aslan-migrate-shared-test").unwrap();
        let db_path = dir.join("state.db");
        {
            // Simulate a pre-migration database without the `shared` column on `threads`.
            let conn = Connection::open(&db_path).unwrap();
            conn.execute_batch(
                "CREATE TABLE threads (
                   thread_id TEXT PRIMARY KEY,
                   owner_local_id INTEGER NOT NULL,
                   connection_id TEXT NOT NULL,
                   provider_id TEXT NOT NULL,
                   model TEXT NOT NULL,
                   title TEXT NOT NULL,
                   created_at INTEGER NOT NULL,
                   native_thread_id TEXT,
                   workspace_root TEXT
                 );",
            )
            .unwrap();
            conn.execute(
                "INSERT INTO threads (thread_id, owner_local_id, connection_id, provider_id, model, title, created_at)
                 VALUES ('thr_old_chrome', 1, 'local-browser-companion', 'codex', 'gpt-5.4', 'Old Chrome Chat', 1000)",
                [],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO threads (thread_id, owner_local_id, connection_id, provider_id, model, title, created_at)
                 VALUES ('thr_remote', 2, 'conn_remote', 'codex', 'gpt-5.4', 'Remote Chat', 1001)",
                [],
            )
            .unwrap();
        }

        let store = StateStore::open(&dir).unwrap();
        let g0 = store.ensure_local_companion_grant().unwrap();
        let old = store.get_thread("thr_old_chrome").unwrap().unwrap();
        assert!(!old.shared, "old Chrome-created thread must default to private (shared=false)");

        // Remote consumer threads cannot be shared/revoked via local chat helpers.
        assert!(store.set_local_chat_shared("thr_remote", true).unwrap().is_none());
        assert!(store.set_local_chat_shared("thr_remote", false).unwrap().is_none());
        assert_eq!(
            store
                .get_grant(LOCAL_COMPANION_CONNECTION_ID)
                .unwrap()
                .unwrap()
                .grant_generation,
            g0.grant_generation
        );

        // Sharing old local chat sets shared=true without bumping grant_generation.
        let shared = store
            .set_local_chat_shared("thr_old_chrome", true)
            .unwrap()
            .unwrap();
        assert!(shared.shared);
        assert_eq!(
            store
                .get_grant(LOCAL_COMPANION_CONNECTION_ID)
                .unwrap()
                .unwrap()
                .grant_generation,
            g0.grant_generation
        );

        // Revoking sets shared=false and atomically bumps grant_generation.
        let revoked = store
            .set_local_chat_shared("thr_old_chrome", false)
            .unwrap()
            .unwrap();
        assert!(!revoked.shared);
        assert_eq!(
            store
                .get_grant(LOCAL_COMPANION_CONNECTION_ID)
                .unwrap()
                .unwrap()
                .grant_generation,
            g0.grant_generation + 1
        );

        drop(store);
        let _ = std::fs::remove_dir_all(&dir);
    }
}

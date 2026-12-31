//! Provider adapter registry: discovery, optional pre-existing local thread listing,
//! and turn execution across local AI harnesses and HTTP model endpoints.
//!
//! Each concrete provider lives in its own focused submodule so provider-specific
//! details never leak into the protocol engine, daemon, or local Control Panel.

mod agy;
mod agy_threads;
mod claude;
mod claude_threads;
mod codex;
mod codex_threads;
mod ollama;
mod pi;
mod pi_threads;
mod t3;

use anyhow::Result;
use aslan_protocol::{ExistingThreadInfo, ProviderInfo, ToolSpec};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::process::Command;
use std::sync::Arc;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpListener;
use tokio::sync::watch;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscoveredProvider {
    pub info: ProviderInfo,
    pub available: bool,
    pub ready: bool,
    pub status_detail: String,
    pub binary_path: Option<String>,
}

/// Callback invoked by any adapter when the model calls a consumer-registered tool.
/// Goes through `policy-kernel` authorization + JSON-RPC `consumer.tool.call`.
pub type ToolDispatchFn =
    Arc<dyn Fn(String, Value) -> Pin<Box<dyn Future<Output = Value> + Send>> + Send + Sync>;

/// Callback invoked by any adapter to emit a persisted `turn.event`.
pub type EventEmitFn = Arc<dyn Fn(&str, Value) + Send + Sync>;

pub struct TurnRunContext {
    pub provider_id: String,
    pub model: String,
    pub prompt: String,
    pub history: Vec<(String, String)>,
    pub native_thread_id: Option<String>,
    pub workspace_root: Option<PathBuf>,
    pub on_native_thread_id: Option<Arc<dyn Fn(String) + Send + Sync>>,
    pub tools: Vec<ToolSpec>,
    pub dispatch_tool: ToolDispatchFn,
    pub emit: EventEmitFn,
    pub cancel_rx: watch::Receiver<bool>,
}

/// Discovers all installed local providers & harnesses across every registered adapter.
pub async fn discover_all_providers() -> Vec<DiscoveredProvider> {
    let mut out = Vec::new();
    if let Some(p) = codex::discover() {
        out.push(p);
    }
    if let Some(p) = claude::discover() {
        out.push(p);
    }
    let direct_pi = pi::discover_ready();
    let has_direct_pi = direct_pi.is_some();
    if let Some(p) = direct_pi {
        out.push(p);
    }
    let direct_agy = agy::discover_ready().await;
    let has_direct_agy = direct_agy.is_some();
    if let Some(p) = direct_agy {
        out.push(p);
    }

    let t3_providers = t3::discover().await;
    let has_t3_pi = t3_providers.iter().any(|p| p.info.driver == "t3-pi");
    let has_t3_agy = t3_providers
        .iter()
        .any(|p| p.info.driver == "t3-antigravity");
    out.extend(t3_providers);

    out.extend(ollama::discover().await);

    if !has_direct_pi && !has_t3_pi {
        if let Some(p) = pi::discover_unauthenticated() {
            out.push(p);
        }
    }
    if !has_direct_agy && !has_t3_agy {
        if let Some(p) = agy::discover_unauthenticated() {
            out.push(p);
        }
    }

    out
}

/// Lists all active pre-existing local threads across every adapter that supports them.
pub async fn list_all_existing_threads() -> Vec<ExistingThreadInfo> {
    discover_threads(None).await
}

// Skip unrelated harnesses when a consumer refreshes its allowlist.
pub async fn list_shared_threads(ids: &[String]) -> Vec<ExistingThreadInfo> {
    discover_threads(Some(ids)).await
}

fn harness(id: &str) -> &'static str {
    match id.split_once(':').map(|(prefix, _)| prefix) {
        Some("codex") => "codex",
        Some("claude") => "claude",
        Some("pi") => "pi",
        Some("agy") => "agy",
        _ => "t3", // Preserve T3's opaque IDs, including delegated threads.
    }
}

async fn discover_threads(allowed: Option<&[String]>) -> Vec<ExistingThreadInfo> {
    let wanted = |name| allowed.is_none_or(|ids| ids.iter().any(|id| harness(id) == name));
    async fn list(
        enabled: bool,
        fetch: impl Future<Output = Vec<ExistingThreadInfo>>,
    ) -> Vec<ExistingThreadInfo> {
        if enabled {
            fetch.await
        } else {
            Vec::new()
        }
    }
    let (mut threads, codex, claude, pi, agy) = tokio::join!(
        list(wanted("t3"), t3::list_existing_threads()),
        list(
            wanted("codex"),
            codex_threads::list_existing_threads(allowed)
        ),
        list(
            wanted("claude"),
            claude_threads::list_existing_threads(allowed)
        ),
        list(wanted("pi"), pi_threads::list_existing_threads()),
        list(wanted("agy"), agy_threads::list_existing_threads()),
    );
    threads.retain(|t| harness(&t.id) == "t3");
    threads.extend(codex);
    threads.extend(claude);
    threads.extend(pi);
    threads.extend(agy);
    if let Some(ids) = allowed {
        threads.retain(|t| ids.contains(&t.id));
    }
    threads.sort_by(|a, b| {
        b.updated_at
            .cmp(&a.updated_at)
            .then_with(|| a.id.cmp(&b.id))
    });
    threads
}

/// Sends a message to an explicitly authorized pre-existing local thread.
pub async fn send_to_existing_thread(
    thread_id: &str,
    message: &str,
    cancel_rx: watch::Receiver<bool>,
) -> Result<String> {
    // Script notifications and interactive turns can race on the same session file.
    // Reject the second writer rather than queueing a prompt past revocation.
    use std::collections::HashSet;
    use std::sync::{LazyLock, Mutex};
    static BUSY: LazyLock<Mutex<HashSet<String>>> = LazyLock::new(Mutex::default);
    struct Active<'a>(&'a str);
    impl Drop for Active<'_> {
        fn drop(&mut self) {
            BUSY.lock().unwrap().remove(self.0);
        }
    }
    anyhow::ensure!(
        BUSY.lock().unwrap().insert(thread_id.to_owned()),
        "This conversation already has an Aslan turn in progress"
    );
    let _active = Active(thread_id);
    match harness(thread_id) {
        "codex" => codex_threads::send_to_existing_thread(thread_id, message, cancel_rx).await,
        "claude" => claude_threads::send_to_existing_thread(thread_id, message, cancel_rx).await,
        "pi" => pi_threads::send_to_existing_thread(thread_id, message, cancel_rx).await,
        "agy" => agy_threads::send_to_existing_thread(thread_id, message, cancel_rx).await,
        _ => t3::send_to_existing_thread(thread_id, message, cancel_rx).await,
    }
}

/// Dispatches a turn to the appropriate provider adapter.
pub async fn run_provider_turn(ctx: TurnRunContext) -> Result<String> {
    if let Some(path) = &ctx.workspace_root {
        anyhow::ensure!(path.is_dir(), "The starting folder is no longer available");
    }
    if let Some(instance_id) = ctx.provider_id.strip_prefix("t3:") {
        return t3::run_turn(instance_id.to_string(), ctx).await;
    }
    match ctx.provider_id.as_str() {
        "codex" => codex::run_turn(ctx).await,
        "claude" => claude::run_turn(ctx).await,
        "pi" => pi::run_turn(ctx).await,
        "agy" => agy::run_turn(ctx).await,
        "ollama" => ollama::run_ollama_turn(ctx).await,
        "openai-http" => ollama::run_openai_http_turn(ctx).await,
        other => anyhow::bail!("Unsupported provider: {other}"),
    }
}

pub(crate) fn find_in_path_or_local(name: &str) -> Option<PathBuf> {
    if let Ok(out) = Command::new("which").arg(name).output() {
        if out.status.success() {
            let s = String::from_utf8_lossy(&out.stdout).trim().to_string();
            if !s.is_empty() {
                return Some(PathBuf::from(s));
            }
        }
    }
    if let Ok(home) = std::env::var("HOME") {
        let local = PathBuf::from(&home).join(".local/bin").join(name);
        if local.exists() {
            return Some(local);
        }
    }
    None
}

pub(crate) fn cmd_stdout(bin: &PathBuf, args: &[&str]) -> Option<String> {
    let out = Command::new(bin).args(args).output().ok()?;
    if !out.status.success() {
        return None;
    }
    Some(String::from_utf8_lossy(&out.stdout).trim().to_string())
}

pub(crate) fn prettify_model_label(slug: &str) -> String {
    let short = slug.rsplit('/').next().unwrap_or(slug);
    short
        .split(['-', '_'])
        .filter(|s| !s.is_empty())
        .map(|part| {
            let lower = part.to_ascii_lowercase();
            match lower.as_str() {
                "gpt" => "GPT".to_string(),
                "glm" => "GLM".to_string(),
                "qwen" => "Qwen".to_string(),
                "deepseek" => "DeepSeek".to_string(),
                "kimi" => "Kimi".to_string(),
                "minimax" => "MiniMax".to_string(),
                "claude" => "Claude".to_string(),
                "gemini" => "Gemini".to_string(),
                "us" => "US".to_string(),
                "nvfp4" => "NVFP4".to_string(),
                _ => {
                    let mut chars = part.chars();
                    match chars.next() {
                        Some(first) => format!("{}{}", first.to_uppercase(), chars.as_str()),
                        None => String::new(),
                    }
                }
            }
        })
        .collect::<Vec<_>>()
        .join(" ")
}

pub(crate) fn format_prompt_with_history(
    history: &[(String, String)],
    current_prompt: &str,
) -> String {
    if history.is_empty() {
        return current_prompt.to_string();
    }
    let mut buf = String::from("Previous conversation turns for context:\n");
    for (u, a) in history {
        if !u.is_empty() {
            buf.push_str("User: ");
            buf.push_str(u);
            buf.push('\n');
        }
        if !a.is_empty() {
            buf.push_str("Assistant: ");
            buf.push_str(a);
            buf.push('\n');
        }
    }
    buf.push_str("\nCurrent user message:\n");
    buf.push_str(current_prompt);
    buf
}

pub(crate) async fn write_jsonl<W: AsyncWriteExt + Unpin>(
    writer: &mut W,
    value: &Value,
) -> Result<()> {
    let mut line = serde_json::to_string(value)?;
    line.push('\n');
    writer.write_all(line.as_bytes()).await?;
    writer.flush().await?;
    Ok(())
}

pub(crate) struct TempDirGuard(pub PathBuf);
impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

pub(crate) struct TempFileGuard(pub PathBuf);
impl Drop for TempFileGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

/// Resolves once `cancel_rx` observes `true`. If the sender is dropped without
/// signalling cancellation, pends forever so `tokio::select!` lets the main future finish.
pub(crate) async fn wait_cancelled(cancel_rx: &mut watch::Receiver<bool>) {
    if *cancel_rx.borrow() {
        return;
    }
    while cancel_rx.changed().await.is_ok() {
        if *cancel_rx.borrow() {
            return;
        }
    }
    std::future::pending::<()>().await;
}

fn shell_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "'\\''"))
}

/// Shared ephemeral loopback HTTP server + helper shell script used by CLI adapters
/// (`t3`, `agy`) that expose Aslan consumer tools via a per-turn bearer token.
pub(crate) struct EphemeralToolServer {
    pub prompt_prefix: String,
    _script_guard: TempFileGuard,
    server_task: tokio::task::JoinHandle<()>,
}

impl Drop for EphemeralToolServer {
    fn drop(&mut self) {
        self.server_task.abort();
    }
}

impl EphemeralToolServer {
    pub async fn start(
        script_dir: &Path,
        tools: &[ToolSpec],
        dispatch: ToolDispatchFn,
        intro: &str,
        trailing: &str,
    ) -> Result<Self> {
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let port = listener.local_addr()?.port();
        let turn_token = uuid::Uuid::new_v4().simple().to_string();
        let expected_token = turn_token.clone();

        let server_task = tokio::spawn(async move {
            while let Ok((mut stream, _)) = listener.accept().await {
                let dispatch = dispatch.clone();
                let expected_token = expected_token.clone();
                tokio::spawn(async move {
                    let mut reader = BufReader::new(&mut stream);
                    let mut req_line = String::new();
                    if reader.read_line(&mut req_line).await.unwrap_or(0) == 0 {
                        return;
                    }
                    let mut tok = String::new();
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
                            match k.trim().to_ascii_lowercase().as_str() {
                                "x-aslan-turn-token" => tok = v.trim().to_string(),
                                "content-length" => {
                                    content_len = v.trim().parse().unwrap_or(0).min(256 * 1024)
                                }
                                _ => {}
                            }
                        }
                    }
                    let mut body = vec![0u8; content_len];
                    if content_len > 0 && reader.read_exact(&mut body).await.is_err() {
                        return;
                    }
                    let stream = reader.into_inner();
                    let (status, resp_json) = if tok != expected_token {
                        (401, json!({ "ok": false, "error": "unauthorized" }))
                    } else if let Ok(v) = serde_json::from_slice::<Value>(&body) {
                        let name = v
                            .get("tool")
                            .and_then(|x| x.as_str())
                            .unwrap_or("")
                            .to_string();
                        let args = v.get("arguments").cloned().unwrap_or(json!({}));
                        (200, (dispatch)(name, args).await)
                    } else {
                        (400, json!({ "ok": false, "error": "invalid_json" }))
                    };
                    let payload = serde_json::to_vec(&resp_json).unwrap_or_default();
                    let head = format!(
                        "HTTP/1.1 {status} OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        payload.len()
                    );
                    let _ = stream.write_all(head.as_bytes()).await;
                    let _ = stream.write_all(&payload).await;
                    let _ = stream.flush().await;
                });
            }
        });

        let short_id = &uuid::Uuid::new_v4().simple().to_string()[..8];
        let script_name = format!("aslan-tool-{short_id}.sh");
        let script_path = script_dir.join(&script_name);
        let script_body = format!(
            "#!/bin/sh\nTOOL=\"$1\"\nARGS=\"$2\"\nif [ -z \"$ARGS\" ]; then ARGS='{{}}'; fi\nBODY=$(node -e 'console.log(JSON.stringify({{tool:process.argv[1],arguments:JSON.parse(process.argv[2])}}))' \"$TOOL\" \"$ARGS\")\ncurl -sS -X POST -H \"Content-Type: application/json\" -H \"X-Aslan-Turn-Token: {turn_token}\" -d \"$BODY\" http://127.0.0.1:{port}/tool\n"
        );
        std::fs::write(&script_path, script_body)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(&script_path, std::fs::Permissions::from_mode(0o700));
        }
        let script_path = script_path.canonicalize().unwrap_or(script_path);
        let helper_cmd = shell_quote(
            script_path
                .to_str()
                .ok_or_else(|| anyhow::anyhow!("tool helper path is not valid UTF-8"))?,
        );

        let mut prompt_prefix = format!(
            "[Aslan Consumer Tools]\n{intro}\n  {helper_cmd} <tool_name> '<json_arguments>'\nAvailable tools:\n"
        );
        for t in tools {
            prompt_prefix.push_str(&format!(
                "- {}: {} | schema: {}\n",
                t.name,
                t.description,
                serde_json::to_string(&t.input_schema).unwrap_or_else(|_| "{}".into())
            ));
        }
        prompt_prefix.push_str(trailing);

        Ok(Self {
            prompt_prefix,
            _script_guard: TempFileGuard(script_path),
            server_task,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::platform::create_private_temp_dir;

    #[test]
    fn prettifies_model_slugs_cleanly() {
        assert_eq!(prettify_model_label("gpt-5.4-mini"), "GPT 5.4 Mini");
        assert_eq!(
            prettify_model_label("accounts/fireworks/models/deepseek-v3p2"),
            "DeepSeek V3p2"
        );
    }

    #[test]
    fn formats_prompt_with_and_without_history() {
        assert_eq!(format_prompt_with_history(&[], "hi"), "hi");
        let with_hist = format_prompt_with_history(&[("q1".into(), "a1".into())], "q2");
        assert!(with_hist.contains("User: q1"));
        assert!(with_hist.contains("Assistant: a1"));
        assert!(with_hist.ends_with("Current user message:\nq2"));
    }

    #[test]
    fn shell_quote_handles_spaces_and_single_quotes() {
        assert_eq!(shell_quote("/tmp/simple/tool.sh"), "'/tmp/simple/tool.sh'");
        assert_eq!(
            shell_quote("/tmp/my dir/o'clock/tool.sh"),
            "'/tmp/my dir/o'\\''clock/tool.sh'"
        );
    }

    #[tokio::test]
    async fn ephemeral_tool_server_uses_quoted_absolute_path_from_other_cwd() {
        let root = TempDirGuard(create_private_temp_dir("aslan-tool-test").unwrap());
        let script_dir = root.0.join("helper's private dir");
        let other_cwd = root.0.join("user's project dir");
        std::fs::create_dir_all(&script_dir).unwrap();
        std::fs::create_dir_all(&other_cwd).unwrap();

        let tools = vec![ToolSpec {
            name: "browser_read_page".into(),
            description: "Read page".into(),
            access: "read".into(),
            input_schema: json!({"type":"object","properties":{"maxChars":{"type":"integer"}}}),
        }];
        let dispatch: ToolDispatchFn = Arc::new(|name, args| {
            Box::pin(async move { json!({"ok": true, "tool": name, "args": args}) })
        });

        let server = EphemeralToolServer::start(&script_dir, &tools, dispatch, "Run:", "\n")
            .await
            .unwrap();
        let cmd_line = server
            .prompt_prefix
            .lines()
            .find(|l| l.contains("aslan-tool-") && l.contains("<tool_name>"))
            .expect("helper command line in prompt_prefix");
        let helper_cmd = cmd_line.trim().strip_suffix(" <tool_name> '<json_arguments>'").unwrap();
        assert!(!helper_cmd.starts_with("./"));
        assert!(helper_cmd.contains("helper'\\''s private dir"));

        // Ensure script was written only in script_dir, never in other_cwd.
        assert_eq!(std::fs::read_dir(&other_cwd).unwrap().count(), 0);
        assert_eq!(std::fs::read_dir(&script_dir).unwrap().count(), 1);

        // Execute the exact advertised command from other_cwd via /bin/sh.
        let out = tokio::process::Command::new("/bin/sh")
            .args([
                "-c",
                &format!(r#"{helper_cmd} browser_read_page '{{"maxChars":42}}'"#),
            ])
            .current_dir(&other_cwd)
            .output()
            .await
            .unwrap();
        assert!(
            out.status.success(),
            "helper failed: {}",
            String::from_utf8_lossy(&out.stderr)
        );
        let resp: Value = serde_json::from_slice(&out.stdout).unwrap();
        assert_eq!(
            resp,
            json!({"ok": true, "tool": "browser_read_page", "args": {"maxChars": 42}})
        );

        drop(server);
        assert_eq!(std::fs::read_dir(&script_dir).unwrap().count(), 0);
    }
}

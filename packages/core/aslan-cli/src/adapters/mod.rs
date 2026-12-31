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

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;
#[cfg(windows)]
const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;

/// Resolves the current user's home directory (`HOME` on Unix; `USERPROFILE`, `HOME`,
/// or `HOMEDRIVE` + `HOMEPATH` on Windows).
pub(crate) fn user_home_dir() -> Option<PathBuf> {
    #[cfg(windows)]
    {
        if let Some(p) = std::env::var_os("USERPROFILE").filter(|v| !v.is_empty()) {
            return Some(PathBuf::from(p));
        }
        if let Some(p) = std::env::var_os("HOME").filter(|v| !v.is_empty()) {
            return Some(PathBuf::from(p));
        }
        if let (Some(drive), Some(path)) = (
            std::env::var_os("HOMEDRIVE").filter(|v| !v.is_empty()),
            std::env::var_os("HOMEPATH").filter(|v| !v.is_empty()),
        ) {
            let mut full = drive;
            full.push(path);
            return Some(PathBuf::from(full));
        }
        None
    }
    #[cfg(not(windows))]
    {
        std::env::var_os("HOME")
            .filter(|v| !v.is_empty())
            .map(PathBuf::from)
    }
}

/// Strips Windows extended-length verbatim path prefixes (`\\?\` and `\\?\UNC\`)
/// returned by `fs::canonicalize` so external CLIs and `cmd.exe` accept the path.
#[cfg_attr(not(windows), allow(dead_code))]
pub(crate) fn strip_verbatim_prefix(s: &str) -> String {
    if let Some(rest) = s.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{rest}")
    } else if let Some(rest) = s.strip_prefix(r"\\?\") {
        rest.to_string()
    } else {
        s.to_string()
    }
}

pub(crate) fn normalize_path(path: PathBuf) -> PathBuf {
    #[cfg(windows)]
    {
        if let Some(s) = path.to_str() {
            let stripped = strip_verbatim_prefix(s);
            if stripped != s {
                return PathBuf::from(stripped);
            }
        }
        path
    }
    #[cfg(not(windows))]
    {
        path
    }
}

/// Isolates a spawned CLI child into its own process group (Unix) or hidden process
/// group (Windows) so teardown kills descendants and background runs never flash consoles.
pub(crate) fn configure_background_command(cmd: &mut tokio::process::Command) {
    #[cfg(unix)]
    {
        cmd.process_group(0);
    }
    #[cfg(windows)]
    {
        cmd.creation_flags(CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP);
    }
}

pub(crate) fn configure_std_command(cmd: &mut Command) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    #[cfg(not(windows))]
    {
        let _ = cmd;
    }
}

#[cfg_attr(not(windows), allow(dead_code))]
fn windows_runnable_exts(pathext: Option<&str>) -> Vec<String> {
    const ALLOWED: &[&str] = &[".exe", ".com", ".cmd", ".bat"];
    let mut exts = Vec::new();
    if let Some(raw) = pathext {
        for part in raw.split(';') {
            let lower = part.trim().to_ascii_lowercase();
            if ALLOWED.contains(&lower.as_str()) && !exts.contains(&lower) {
                exts.push(lower);
            }
        }
    }
    // Prefer native executables over batch shims when PATHEXT omits entries.
    for fallback in ALLOWED {
        if !exts.iter().any(|e| e == fallback) {
            exts.push((*fallback).to_string());
        }
    }
    exts
}

#[cfg_attr(not(windows), allow(dead_code))]
pub(crate) fn find_in_dirs_with_exts(
    name: &str,
    dirs: &[PathBuf],
    exts: &[String],
) -> Option<PathBuf> {
    let lower_name = name.to_ascii_lowercase();
    let has_runnable_ext = exts.iter().any(|ext| lower_name.ends_with(ext.as_str()));
    for dir in dirs {
        if has_runnable_ext {
            let candidate = dir.join(name);
            if candidate.is_file() {
                return Some(candidate);
            }
            continue;
        }
        for ext in exts {
            let candidate = dir.join(format!("{name}{ext}"));
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    None
}

/// Parses a standard npm/pnpm `.cmd` wrapper and returns the underlying Node.js script
/// path when it forwards `%*` directly with no extra flags.
#[cfg_attr(not(windows), allow(dead_code))]
fn resolve_npm_cmd_shim(shim_path: &Path, shim_content: &str) -> Option<PathBuf> {
    let ext = shim_path
        .extension()
        .and_then(|e| e.to_str())
        .map(str::to_ascii_lowercase);
    if !matches!(ext.as_deref(), Some("cmd" | "bat")) {
        return None;
    }
    let looks_like_npm_shim = shim_content.contains(r#"SET "_prog=node""#)
        || shim_content.contains(r#"IF EXIST "%~dp0\node.exe""#)
        || shim_content.contains(r#"IF EXIST "%dp0%\node.exe""#);
    if !looks_like_npm_shim {
        return None;
    }
    let shim_dir = shim_path.parent()?;
    for line in shim_content.lines().rev() {
        let trimmed = line.trim();
        let Some(before_args) = trimmed.strip_suffix("%*") else {
            continue;
        };
        let before_args = before_args.trim_end();
        let Some(without_end_quote) = before_args.strip_suffix('"') else {
            continue;
        };
        let Some(start_quote) = without_end_quote.rfind('"') else {
            continue;
        };
        let raw_target = &without_end_quote[start_quote + 1..];
        let rel = raw_target
            .strip_prefix(r"%dp0%\")
            .or_else(|| raw_target.strip_prefix(r"%~dp0\"))
            .or_else(|| raw_target.strip_prefix("%dp0%/"))
            .or_else(|| raw_target.strip_prefix("%~dp0/"))?;
        let lower_rel = rel.to_ascii_lowercase();
        if !(lower_rel.ends_with(".js")
            || lower_rel.ends_with(".mjs")
            || lower_rel.ends_with(".cjs"))
        {
            continue;
        }
        let mut target = shim_dir.to_path_buf();
        for comp in rel.split(['\\', '/']).filter(|c| !c.is_empty()) {
            target.push(comp);
        }
        if target.is_file() {
            return Some(target);
        }
    }
    None
}

#[cfg(windows)]
fn resolve_windows_node_shim(bin: &Path) -> Option<(PathBuf, PathBuf)> {
    let content = std::fs::read_to_string(bin).ok()?;
    let script = resolve_npm_cmd_shim(bin, &content)?;
    let local_node = bin.parent().map(|d| d.join("node.exe")).filter(|p| p.is_file());
    let node = local_node.or_else(|| find_in_path_or_local("node"))?;
    Some((node, script))
}

/// Builds a `tokio::process::Command` for a discovered CLI binary. On Windows, unwraps
/// npm/pnpm `.cmd` shims to direct `node.exe <script>` invocations so multi-line arguments
/// and process-tree termination avoid `cmd.exe` batch-escaping limits.
pub(crate) fn command_for_bin(bin: &Path) -> tokio::process::Command {
    #[cfg(windows)]
    {
        if let Some((node, script)) = resolve_windows_node_shim(bin) {
            let mut cmd = tokio::process::Command::new(node);
            cmd.arg(script);
            return cmd;
        }
    }
    tokio::process::Command::new(bin)
}

pub(crate) fn std_command_for_bin(bin: &Path) -> Command {
    #[cfg(windows)]
    {
        if let Some((node, script)) = resolve_windows_node_shim(bin) {
            let mut cmd = Command::new(node);
            cmd.arg(script);
            return cmd;
        }
    }
    Command::new(bin)
}

#[cfg(windows)]
pub(crate) fn find_in_windows_dir(dir: &Path, name: &str) -> Option<PathBuf> {
    let pathext = std::env::var("PATHEXT").ok();
    let exts = windows_runnable_exts(pathext.as_deref());
    find_in_dirs_with_exts(name, &[dir.to_path_buf()], &exts)
}

pub(crate) fn find_in_path_or_local(name: &str) -> Option<PathBuf> {
    #[cfg(windows)]
    {
        let pathext = std::env::var("PATHEXT").ok();
        let exts = windows_runnable_exts(pathext.as_deref());
        let mut dirs: Vec<PathBuf> = std::env::var_os("PATH")
            .map(|p| std::env::split_paths(&p).collect())
            .unwrap_or_default();
        if let Some(home) = user_home_dir() {
            dirs.push(home.join(".local").join("bin"));
            dirs.push(home.join(".bun").join("bin"));
            dirs.push(home.join(".cargo").join("bin"));
            dirs.push(home.join("scoop").join("shims"));
        }
        if let Some(appdata) = std::env::var_os("APPDATA").filter(|v| !v.is_empty()) {
            dirs.push(PathBuf::from(appdata).join("npm"));
        }
        if let Some(local_appdata) = std::env::var_os("LOCALAPPDATA").filter(|v| !v.is_empty()) {
            let local = PathBuf::from(local_appdata);
            dirs.push(local.join("pnpm"));
            dirs.push(local.join("Microsoft").join("WinGet").join("Links"));
        }
        find_in_dirs_with_exts(name, &dirs, &exts)
    }
    #[cfg(not(windows))]
    {
        if let Ok(out) = Command::new("which").arg(name).output() {
            if out.status.success() {
                let s = String::from_utf8_lossy(&out.stdout).trim().to_string();
                if !s.is_empty() {
                    return Some(PathBuf::from(s));
                }
            }
        }
        if let Some(home) = user_home_dir() {
            let local = home.join(".local/bin").join(name);
            if local.exists() {
                return Some(local);
            }
        }
        None
    }
}

pub(crate) fn cmd_stdout(bin: &Path, args: &[&str]) -> Option<String> {
    let mut cmd = std_command_for_bin(bin);
    cmd.args(args);
    configure_std_command(&mut cmd);
    let out = cmd.output().ok()?;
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

#[cfg_attr(windows, allow(dead_code))]
fn shell_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "'\\''"))
}

#[cfg_attr(not(windows), allow(dead_code))]
fn windows_quote_path(s: &str) -> String {
    format!("\"{}\"", s.replace('"', "\\\""))
}

#[cfg_attr(not(windows), allow(dead_code))]
fn windows_tool_helper_script(port: u16, turn_token: &str) -> String {
    // Use CRLF line endings for cmd.exe label reliability, avoid parentheses around `%*`,
    // and prefer Node.js HTTP with a PowerShell fallback when Node is absent.
    format!(
        "@echo off\r\n\
setlocal\r\n\
where /q node 2>nul\r\n\
if errorlevel 1 goto :use_ps\r\n\
node -e \"const http=require('http');const tool=process.argv[1]||'';let raw=process.argv.slice(2).join(' ').trim()||'{{}}';let args;try{{args=JSON.parse(raw)}}catch(e){{const q=String.fromCharCode(39);if(raw.length>=2&&raw[0]===q&&raw[raw.length-1]===q)args=JSON.parse(raw.slice(1,-1));else throw e;}}const body=Buffer.from(JSON.stringify({{tool,arguments:args}}));const req=http.request({{host:'127.0.0.1',port:{port},path:'/tool',method:'POST',headers:{{'Content-Type':'application/json','Content-Length':body.length,'X-Aslan-Turn-Token':'{turn_token}'}}}},res=>{{let out='';res.setEncoding('utf8');res.on('data',c=>out+=c);res.on('end',()=>process.stdout.write(out));}});req.on('error',e=>{{process.stderr.write(String(e)+'\\n');process.exit(1);}});req.end(body);\" %*\r\n\
exit /b %errorlevel%\r\n\
:use_ps\r\n\
powershell.exe -NoProfile -NonInteractive -Command \"& {{ $t=$args[0]; $a=if($args.Length -gt 1){{($args[1..($args.Length-1)] -join ' ').Trim()}}else{{'{{}}'}}; if($a.Length -ge 2 -and $a[0] -eq [char]39 -and $a[$a.Length-1] -eq [char]39){{$a=$a.Substring(1,$a.Length-2)}}; $obj=$a|ConvertFrom-Json; $b=ConvertTo-Json -InputObject @{{tool=$t;arguments=$obj}} -Depth 100 -Compress; $r=Invoke-WebRequest -UseBasicParsing -Method Post -Uri 'http://127.0.0.1:{port}/tool' -Headers @{{'X-Aslan-Turn-Token'='{turn_token}'}} -ContentType 'application/json' -Body ([Text.Encoding]::UTF8.GetBytes($b)); [Console]::Out.Write($r.Content) }}\" %*\r\n\
exit /b %errorlevel%\r\n"
    )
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
        #[cfg(windows)]
        let (script_name, script_body) = (
            format!("aslan-tool-{short_id}.cmd"),
            windows_tool_helper_script(port, &turn_token),
        );
        #[cfg(not(windows))]
        let (script_name, script_body) = (
            format!("aslan-tool-{short_id}.sh"),
            format!(
                "#!/bin/sh\nTOOL=\"$1\"\nARGS=\"$2\"\nif [ -z \"$ARGS\" ]; then ARGS='{{}}'; fi\nBODY=$(node -e 'console.log(JSON.stringify({{tool:process.argv[1],arguments:JSON.parse(process.argv[2])}}))' \"$TOOL\" \"$ARGS\")\ncurl -sS -X POST -H \"Content-Type: application/json\" -H \"X-Aslan-Turn-Token: {turn_token}\" -d \"$BODY\" http://127.0.0.1:{port}/tool\n"
            ),
        );
        let script_path = script_dir.join(&script_name);
        std::fs::write(&script_path, script_body)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(&script_path, std::fs::Permissions::from_mode(0o700));
        }
        let script_path = normalize_path(script_path.canonicalize().unwrap_or(script_path));
        let script_str = script_path
            .to_str()
            .ok_or_else(|| anyhow::anyhow!("tool helper path is not valid UTF-8"))?;
        #[cfg(windows)]
        let (helper_cmd, invocation_usage) = (
            windows_quote_path(script_str),
            "<tool_name> \"<json_arguments>\"",
        );
        #[cfg(not(windows))]
        let (helper_cmd, invocation_usage) = (
            shell_quote(script_str),
            "<tool_name> '<json_arguments>'",
        );

        let mut prompt_prefix = format!(
            "[Aslan Consumer Tools]\n{intro}\n  {helper_cmd} {invocation_usage}\nAvailable tools:\n"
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
        assert_eq!(
            windows_quote_path(r"C:\my dir\o'clock\tool.cmd"),
            r#""C:\my dir\o'clock\tool.cmd""#
        );
    }

    #[test]
    fn strip_verbatim_prefix_normalizes_drive_and_unc_paths() {
        assert_eq!(
            strip_verbatim_prefix(r"\\?\C:\Users\alice\project"),
            r"C:\Users\alice\project"
        );
        assert_eq!(
            strip_verbatim_prefix(r"\\?\UNC\server\share\dir"),
            r"\\server\share\dir"
        );
        assert_eq!(strip_verbatim_prefix("/tmp/unix/path"), "/tmp/unix/path");
    }

    #[test]
    fn windows_executable_discovery_prefers_exe_and_skips_extensionless_shims() {
        let root = TempDirGuard(create_private_temp_dir("aslan-win-find").unwrap());
        let npm_dir = root.0.join("npm");
        let bin_dir = root.0.join("bin");
        std::fs::create_dir_all(&npm_dir).unwrap();
        std::fs::create_dir_all(&bin_dir).unwrap();

        // npm installs an extensionless POSIX shim alongside .cmd and .ps1.
        std::fs::write(npm_dir.join("claude"), "#!/bin/sh\n").unwrap();
        std::fs::write(npm_dir.join("claude.ps1"), "# ps1\n").unwrap();
        std::fs::write(npm_dir.join("claude.cmd"), "@echo off\r\n").unwrap();
        std::fs::write(bin_dir.join("codex.exe"), "mz").unwrap();
        std::fs::write(bin_dir.join("codex.cmd"), "@echo off\r\n").unwrap();

        let exts = windows_runnable_exts(Some(".COM;.EXE;.BAT;.CMD;.PS1;.VBS"));
        assert_eq!(exts, vec![".com", ".exe", ".bat", ".cmd"]);

        let found_claude =
            find_in_dirs_with_exts("claude", &[npm_dir.clone(), bin_dir.clone()], &exts);
        assert_eq!(found_claude, Some(npm_dir.join("claude.cmd")));

        let found_codex =
            find_in_dirs_with_exts("codex", &[npm_dir.clone(), bin_dir.clone()], &exts);
        assert_eq!(found_codex, Some(bin_dir.join("codex.exe")));

        let found_missing = find_in_dirs_with_exts("missing", &[npm_dir, bin_dir], &exts);
        assert_eq!(found_missing, None);
    }

    #[test]
    fn resolve_npm_cmd_shim_extracts_target_script_only_for_standard_shims() {
        let root = TempDirGuard(create_private_temp_dir("aslan-shim-test").unwrap());
        let script = root.0.join("node_modules/@pkg/cli/bin/cli.js");
        std::fs::create_dir_all(script.parent().unwrap()).unwrap();
        std::fs::write(&script, "console.log('ok');\n").unwrap();

        let shim = root.0.join("cli.cmd");
        let npm_body = "@ECHO off\r\n\
            IF EXIST \"%dp0%\\node.exe\" (\r\n\
              SET \"_prog=%dp0%\\node.exe\"\r\n\
            ) ELSE (\r\n\
              SET \"_prog=node\"\r\n\
            )\r\n\
            endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & \"%_prog%\"  \"%dp0%\\node_modules\\@pkg\\cli\\bin\\cli.js\" %*\r\n";
        assert_eq!(resolve_npm_cmd_shim(&shim, npm_body), Some(script));

        let custom_body = "@echo off\r\necho custom\r\n";
        assert_eq!(resolve_npm_cmd_shim(&shim, custom_body), None);
    }

    #[test]
    fn windows_tool_helper_script_formats_valid_cmd_with_crlf() {
        let body = windows_tool_helper_script(43210, "tok123");
        assert!(body.contains("\r\n"));
        assert!(body.contains("port:43210"));
        assert!(body.contains("'X-Aslan-Turn-Token':'tok123'"));
        assert!(body.contains("http://127.0.0.1:43210/tool"));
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
        #[cfg(windows)]
        let helper_cmd = cmd_line
            .trim()
            .strip_suffix(" <tool_name> \"<json_arguments>\"")
            .unwrap();
        #[cfg(not(windows))]
        let helper_cmd = cmd_line
            .trim()
            .strip_suffix(" <tool_name> '<json_arguments>'")
            .unwrap();

        assert!(!helper_cmd.starts_with("./") && !helper_cmd.starts_with(".\\"));
        #[cfg(windows)]
        assert!(helper_cmd.contains("helper's private dir"));
        #[cfg(not(windows))]
        assert!(helper_cmd.contains("helper'\\''s private dir"));

        // Ensure script was written only in script_dir, never in other_cwd.
        assert_eq!(std::fs::read_dir(&other_cwd).unwrap().count(), 0);
        assert_eq!(std::fs::read_dir(&script_dir).unwrap().count(), 1);

        // Execute the exact advertised command from other_cwd via the OS shell.
        #[cfg(windows)]
        let out = {
            let mut cmd = tokio::process::Command::new("cmd.exe");
            cmd.arg("/d")
                .arg("/s")
                .arg("/c")
                .raw_arg(format!(
                    r#""{helper_cmd} browser_read_page "{{\"maxChars\":42}}"""#
                ))
                .current_dir(&other_cwd);
            cmd.output().await.unwrap()
        };
        #[cfg(not(windows))]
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

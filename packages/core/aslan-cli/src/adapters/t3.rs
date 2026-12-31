//! Optional local T3 Code adapter (`t3:*` providers and existing local thread bridge).
//!
//! All T3-specific discovery, WebSocket catalog queries, and CLI invocations are
//! completely encapsulated inside this module — zero T3 specifics leak elsewhere.

use anyhow::{Context, Result};
use aslan_protocol::{ExistingThreadInfo, IsolationTier, ModelInfo, ProviderInfo};
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::sync::watch;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::Message;

use crate::adapters::{
    command_for_bin, configure_background_command, configure_std_command, find_in_path_or_local,
    prettify_model_label, std_command_for_bin, user_home_dir, DiscoveredProvider,
    EphemeralToolServer, TurnRunContext,
};
use crate::platform::{aslan_home, kill_process_group, write_private_file};

fn find_t3_bin() -> Option<PathBuf> {
    #[cfg(windows)]
    {
        if let Some(home) = user_home_dir() {
            let bin_dir = home.join(".t3").join("bin");
            if let Some(shim) = crate::adapters::find_in_windows_dir(&bin_dir, "t3") {
                return Some(shim);
            }
        }
        find_in_path_or_local("t3")
    }
    #[cfg(not(windows))]
    {
        if let Some(home) = user_home_dir() {
            let shim = home.join(".t3/bin/t3");
            if shim.exists() {
                return Some(shim);
            }
        }
        find_in_path_or_local("t3")
    }
}

fn ensure_read_token(t3_bin: &Path) -> Option<String> {
    let token_path = aslan_home().ok()?.join("t3-read-token");
    if let Ok(existing) = std::fs::read_to_string(&token_path) {
        let tok = existing.trim();
        if tok.len() >= 16 {
            return Some(tok.to_string());
        }
    }
    let mut cmd = std_command_for_bin(t3_bin);
    cmd.args([
        "auth",
        "session",
        "issue",
        "--scope",
        "orchestration:read",
        "--label",
        "aslan-discovery",
        "--ttl",
        "365d",
        "--token-only",
    ]);
    configure_std_command(&mut cmd);
    let out = cmd.output().ok()?;
    if !out.status.success() {
        return None;
    }
    let tok = String::from_utf8_lossy(&out.stdout)
        .lines()
        .map(str::trim)
        .rfind(|l| !l.is_empty())
        .unwrap_or("")
        .to_string();
    if tok.len() < 16 {
        return None;
    }
    let _ = write_private_file(&token_path, format!("{tok}\n").as_bytes());
    Some(tok)
}

fn read_runtime_meta() -> Option<(u64, String, PathBuf, String)> {
    let home = user_home_dir()?;
    let rt_path = home.join(".t3").join("userdata").join("server-runtime.json");
    let raw = std::fs::read_to_string(&rt_path).ok()?;
    let rt_json = serde_json::from_str::<Value>(&raw).ok()?;
    let port = rt_json.get("port").and_then(|v| v.as_u64()).unwrap_or(3773);
    let server_ver = rt_json
        .get("serverVersion")
        .and_then(|v| v.as_str())
        .unwrap_or("local")
        .to_string();
    let t3_bin = find_t3_bin()?;
    let token = ensure_read_token(&t3_bin)?;
    Some((port, server_ver, t3_bin, token))
}

pub async fn discover() -> Vec<DiscoveredProvider> {
    let Some((port, server_ver, t3_bin, token)) = read_runtime_meta() else {
        return Vec::new();
    };
    let ws_url = format!("ws://127.0.0.1:{port}/ws?orchestrationProtocol=2");
    let Ok(mut req) = ws_url.into_client_request() else {
        return Vec::new();
    };
    if let Ok(val) = format!("Bearer {token}").parse() {
        req.headers_mut().insert("Authorization", val);
    }
    let Ok(Ok((mut ws, _))) = tokio::time::timeout(
        std::time::Duration::from_secs(4),
        tokio_tungstenite::connect_async(req),
    )
    .await
    else {
        return Vec::new();
    };

    let sub_req = json!({
        "_tag": "Request",
        "id": "1",
        "tag": "subscribeServerConfig",
        "payload": {},
        "headers": []
    });
    if ws.send(Message::Text(sub_req.to_string().into())).await.is_err() {
        return Vec::new();
    }

    let mut providers_out = Vec::new();
    let read_fut = async {
        while let Some(Ok(msg)) = ws.next().await {
            if let Message::Text(txt) = msg {
                let Ok(val) = serde_json::from_str::<Value>(&txt) else { continue; };
                if val.get("_tag").and_then(|v| v.as_str()) != Some("Chunk") {
                    continue;
                }
                let Some(values) = val.get("values").and_then(|v| v.as_array()) else {
                    continue;
                };
                for entry in values {
                    if entry.get("type").and_then(|v| v.as_str()) != Some("snapshot") {
                        continue;
                    }
                    let Some(provs) = entry
                        .get("config")
                        .and_then(|c| c.get("providers"))
                        .and_then(|p| p.as_array())
                    else {
                        continue;
                    };
                    for p in provs {
                        if p.get("status").and_then(|v| v.as_str()) != Some("ready") {
                            continue;
                        }
                        let instance_id = p.get("instanceId").and_then(|v| v.as_str()).unwrap_or("");
                        if instance_id.is_empty() {
                            continue;
                        }
                        let driver = p.get("driver").and_then(|v| v.as_str()).unwrap_or(instance_id);
                        let raw_name = p
                            .get("displayName")
                            .and_then(|v| v.as_str())
                            .filter(|s| !s.is_empty())
                            .map(String::from)
                            .unwrap_or_else(|| match driver {
                                "antigravity" => "Antigravity".into(),
                                "claudeAgent" => "Claude Code".into(),
                                "codex" => "Codex".into(),
                                "pi" => "Pi".into(),
                                other => prettify_model_label(other),
                            });
                        let models: Vec<ModelInfo> = p
                            .get("models")
                            .and_then(|m| m.as_array())
                            .map(|arr| {
                                arr.iter()
                                    .filter_map(|m| {
                                        let slug = m
                                            .get("slug")
                                            .or_else(|| m.get("id"))
                                            .and_then(|v| v.as_str())?;
                                        if slug.is_empty() || slug == "default" {
                                            return None;
                                        }
                                        let label = m
                                            .get("name")
                                            .or_else(|| m.get("displayName"))
                                            .and_then(|v| v.as_str())
                                            .filter(|s| !s.is_empty())
                                            .map(String::from)
                                            .unwrap_or_else(|| prettify_model_label(slug));
                                        Some(ModelInfo {
                                            id: slug.to_string(),
                                            label,
                                            options: None,
                                        })
                                    })
                                    .collect()
                            })
                            .unwrap_or_default();
                        if models.is_empty() {
                            continue;
                        }
                        providers_out.push(DiscoveredProvider {
                            info: ProviderInfo {
                                id: format!("t3:{instance_id}"),
                                driver: format!("t3-{driver}"),
                                display_name: format!("T3 · {raw_name}"),
                                isolation_tier: IsolationTier::ControlsHost,
                                disclosures: vec![format!(
                                    "Runs via local T3 Code {server_ver} ({raw_name}) in the selected folder (default ~/.aslan/t3-workspace)."
                                )],
                                models,
                            },
                            available: true,
                            ready: true,
                            status_detail: format!(
                                "T3 {server_ver} · {raw_name} (ready on 127.0.0.1:{port})"
                            ),
                            binary_path: Some(t3_bin.display().to_string()),
                        });
                    }
                    return;
                }
            }
        }
    };
    let _ = tokio::time::timeout(std::time::Duration::from_secs(8), read_fut).await;
    let _ = ws.close(None).await;
    providers_out
}

pub async fn list_existing_threads() -> Vec<ExistingThreadInfo> {
    let Some((port, _, _, token)) = read_runtime_meta() else {
        return Vec::new();
    };
    let ws_url = format!("ws://127.0.0.1:{port}/ws?orchestrationProtocol=2");
    let Ok(mut req) = ws_url.into_client_request() else {
        return Vec::new();
    };
    if let Ok(val) = format!("Bearer {token}").parse() {
        req.headers_mut().insert("Authorization", val);
    }
    let Ok(Ok((mut ws, _))) = tokio::time::timeout(
        std::time::Duration::from_secs(4),
        tokio_tungstenite::connect_async(req),
    )
    .await
    else {
        return Vec::new();
    };

    let sub_req = json!({
        "_tag": "Request",
        "id": "1",
        "tag": "orchestration.subscribeShell",
        "payload": {},
        "headers": []
    });
    if ws.send(Message::Text(sub_req.to_string().into())).await.is_err() {
        return Vec::new();
    }

    let mut threads_out = Vec::new();
    let read_fut = async {
        while let Some(Ok(msg)) = ws.next().await {
            if let Message::Text(txt) = msg {
                let Ok(val) = serde_json::from_str::<Value>(&txt) else { continue; };
                if val.get("_tag").and_then(|v| v.as_str()) != Some("Chunk") {
                    continue;
                }
                let Some(values) = val.get("values").and_then(|v| v.as_array()) else {
                    continue;
                };
                for entry in values {
                    if entry.get("kind").and_then(|v| v.as_str()) != Some("snapshot") {
                        continue;
                    }
                    if entry.get("resolvedRepositoryIdentityRoots").is_some() {
                        continue;
                    }
                    let Some(snapshot) = entry.get("snapshot") else { continue; };
                    let mut project_map: HashMap<String, (String, String)> = HashMap::new();
                    if let Some(projects) = snapshot.get("projects").and_then(|p| p.as_array()) {
                        for p in projects {
                            let pid = p.get("id").and_then(|v| v.as_str()).unwrap_or("");
                            let title = p.get("title").and_then(|v| v.as_str()).unwrap_or("").to_string();
                            let root = p.get("workspaceRoot").and_then(|v| v.as_str()).unwrap_or("").to_string();
                            if !pid.is_empty() {
                                project_map.insert(pid.to_string(), (title, root));
                            }
                        }
                    }
                    if let Some(threads) = snapshot.get("threads").and_then(|t| t.as_array()) {
                        for t in threads {
                            if t.get("deletedAt").and_then(|v| v.as_str()).is_some()
                                || t.get("archivedAt").and_then(|v| v.as_str()).is_some()
                            {
                                continue;
                            }
                            if t.pointer("/lineage/parentThreadId")
                                .and_then(|v| v.as_str())
                                .is_some()
                            {
                                continue;
                            }
                            let id = t.get("id").and_then(|v| v.as_str()).unwrap_or("");
                            if id.is_empty() {
                                continue;
                            }
                            let title = t
                                .get("title")
                                .and_then(|v| v.as_str())
                                .filter(|s| !s.trim().is_empty())
                                .unwrap_or("Untitled thread")
                                .to_string();
                            let pid = t.get("projectId").and_then(|v| v.as_str()).unwrap_or("");
                            let (project_title, workspace_root) = project_map
                                .get(pid)
                                .cloned()
                                .unwrap_or_else(|| (String::new(), String::new()));
                            let instance = t
                                .get("providerInstanceId")
                                .and_then(|v| v.as_str())
                                .unwrap_or("");
                            let provider_id = if instance.is_empty() {
                                "t3".to_string()
                            } else {
                                format!("t3:{instance}")
                            };
                            let model = t
                                .pointer("/modelSelection/model")
                                .and_then(|v| v.as_str())
                                .unwrap_or("")
                                .to_string();
                            let status = t
                                .get("status")
                                .and_then(|v| v.as_str())
                                .unwrap_or("")
                                .to_string();
                            let updated_at = t
                                .get("updatedAt")
                                .or_else(|| t.get("createdAt"))
                                .and_then(|v| v.as_str())
                                .unwrap_or("")
                                .to_string();
                            threads_out.push(ExistingThreadInfo {
                                id: id.to_string(),
                                provider_id,
                                title,
                                model,
                                project_title,
                                workspace_root,
                                status,
                                updated_at,
                                isolation_tier: IsolationTier::ControlsHost,
                            });
                        }
                    }
                    return;
                }
            }
        }
    };
    let _ = tokio::time::timeout(std::time::Duration::from_secs(10), read_fut).await;
    let _ = ws.close(None).await;

    threads_out.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));
    threads_out
}

pub async fn send_to_existing_thread(
    thread_id: &str,
    message: &str,
    mut cancel_rx: watch::Receiver<bool>,
) -> Result<String> {
    if *cancel_rx.borrow() {
        anyhow::bail!("cancelled");
    }
    let t3_bin = find_t3_bin().context("local provider CLI not found")?;
    let mut cmd = command_for_bin(&t3_bin);
    cmd.args(["thread", "send", "--wait", "--json", thread_id, "-"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    configure_background_command(&mut cmd);
    let mut child = cmd
        .spawn()
        .context("failed to spawn existing-thread send")?;
    let pid = child.id().unwrap_or(0);
    if let Some(mut stdin) = child.stdin.take() {
        stdin.write_all(message.as_bytes()).await?;
        drop(stdin);
    }

    let stdout_pipe = child.stdout.take();
    let stderr_pipe = child.stderr.take();
    let stdout_task = tokio::spawn(async move {
        let mut buf = Vec::new();
        if let Some(mut s) = stdout_pipe {
            let _ = s.read_to_end(&mut buf).await;
        }
        buf
    });
    let stderr_task = tokio::spawn(async move {
        let mut buf = Vec::new();
        if let Some(mut s) = stderr_pipe {
            let _ = s.read_to_end(&mut buf).await;
        }
        buf
    });

    let status = tokio::select! {
        biased;
        _ = crate::adapters::wait_cancelled(&mut cancel_rx) => {
            if pid > 0 {
                kill_process_group(pid);
            }
            let _ = child.kill().await;
            let _ = child.wait().await;
            stdout_task.abort();
            stderr_task.abort();
            anyhow::bail!("cancelled");
        }
        res = child.wait() => res?,
    };

    let stdout_bytes = stdout_task.await.unwrap_or_default();
    let stderr_bytes = stderr_task.await.unwrap_or_default();
    let stdout_str = String::from_utf8_lossy(&stdout_bytes).trim().to_string();
    let stderr_str = String::from_utf8_lossy(&stderr_bytes).trim().to_string();

    if let Some(val) = stdout_str
        .lines()
        .rev()
        .find_map(|line| serde_json::from_str::<Value>(line.trim()).ok())
    {
        if let Some(err) = val.get("error").and_then(|v| v.as_str()) {
            anyhow::bail!("existing thread send failed: {err}");
        }
        return Ok(val
            .get("reply")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string());
    }
    if !status.success() {
        anyhow::bail!(
            "existing thread send exited with {}: {}",
            status,
            if !stderr_str.is_empty() { stderr_str } else { stdout_str }
        );
    }
    Ok(stdout_str)
}

pub async fn run_turn(instance_id: String, ctx: TurnRunContext) -> Result<String> {
    let t3_bin = find_t3_bin().context("local `t3` CLI not found (~/.t3/bin/t3)")?;
    let default_workspace = aslan_home()?.join("t3-workspace");
    run_turn_with_bin(&t3_bin, &default_workspace, instance_id, ctx).await
}

async fn run_turn_with_bin(
    t3_bin: &std::path::Path,
    default_workspace: &std::path::Path,
    instance_id: String,
    mut ctx: TurnRunContext,
) -> Result<String> {
    std::fs::create_dir_all(default_workspace)?;
    let workspace = ctx.workspace_root.as_deref().unwrap_or(default_workspace);

    if ctx.native_thread_id.is_none() {
        let mut add_cmd = command_for_bin(t3_bin);
        add_cmd.args(["project", "add"]);
        if ctx.workspace_root.is_none() {
            add_cmd.args(["--title", "Aslan Workspace"]);
        }
        add_cmd
            .arg(workspace)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        configure_background_command(&mut add_cmd);
        let _ = add_cmd.status().await;
    }

    let _tool_server = if !ctx.tools.is_empty() {
        Some(
            EphemeralToolServer::start(
                default_workspace,
                &ctx.tools,
                ctx.dispatch_tool.clone(),
                "You are chatting with a user inside a web app connected via Aslan. Whenever the user asks to inspect or update the web page, invoke the app's tools by running:",
                "\nBe concise and reply directly to the user after calling any needed tools.\n\nUser message:\n",
            )
            .await?,
        )
    } else {
        None
    };
    let tool_instructions = _tool_server
        .as_ref()
        .map(|s| s.prompt_prefix.as_str())
        .unwrap_or("");

    let prompt_to_send = format!("{tool_instructions}{}", ctx.prompt);
    let mut cmd = command_for_bin(t3_bin);
    if let Some(ref existing_tid) = ctx.native_thread_id {
        cmd.args(["thread", "send", "--wait", "--json", existing_tid, "-"]);
    } else {
        let title_seed: String = ctx
            .prompt
            .lines()
            .next()
            .unwrap_or("Aslan Chat")
            .trim_end_matches('\r')
            .chars()
            .take(60)
            .collect();
        cmd.args([
            "thread",
            "start",
            "--provider",
            &instance_id,
            "--model",
            &ctx.model,
            "--title",
            &format!("Aslan: {title_seed}"),
            "--wait",
            "--json",
        ])
        .arg(workspace)
        .arg("-");
    }
    cmd.stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    configure_background_command(&mut cmd);

    let mut child = cmd.spawn().context("failed to spawn `t3 thread`")?;
    let pid = child.id().unwrap_or(0);
    if let Some(mut stdin) = child.stdin.take() {
        stdin.write_all(prompt_to_send.as_bytes()).await?;
        drop(stdin);
    }

    let output = tokio::select! {
        _ = ctx.cancel_rx.changed() => {
            if pid > 0 { kill_process_group(pid); }
            drop(_tool_server);
            anyhow::bail!("cancelled");
        }
        res = child.wait_with_output() => res?,
    };

    drop(_tool_server);

    let stdout_str = String::from_utf8_lossy(&output.stdout).trim().to_string();
    let stderr_str = String::from_utf8_lossy(&output.stderr).trim().to_string();

    let parsed: Option<Value> = stdout_str
        .lines()
        .rev()
        .find_map(|line| serde_json::from_str::<Value>(line.trim()).ok());

    if let Some(val) = parsed {
        if let Some(tid) = val.get("threadId").and_then(|v| v.as_str()) {
            if let Some(ref cb) = ctx.on_native_thread_id {
                cb(tid.to_string());
            }
        }
        let status = val.get("status").and_then(|v| v.as_str()).unwrap_or("");
        if let Some(err) = val.get("error").and_then(|v| v.as_str()) {
            anyhow::bail!("T3 ({instance_id}/{}) failed: {err}", ctx.model);
        }
        if !output.status.success() && status != "completed" {
            anyhow::bail!(
                "T3 ({instance_id}/{}) exited with status {}: {}",
                ctx.model,
                output.status,
                if !stderr_str.is_empty() { stderr_str } else { stdout_str }
            );
        }
        let reply = val
            .get("reply")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        if !reply.is_empty() {
            (ctx.emit)("text.delta", json!({ "delta": reply }));
        }
        return Ok(reply);
    }

    if !output.status.success() {
        anyhow::bail!(
            "T3 ({instance_id}/{}) failed: {}",
            ctx.model,
            if !stderr_str.is_empty() { stderr_str } else { stdout_str }
        );
    }
    if !stdout_str.is_empty() {
        (ctx.emit)("text.delta", json!({ "delta": stdout_str }));
    }
    Ok(stdout_str)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::adapters::{normalize_path, TempDirGuard};
    use crate::platform::create_private_temp_dir;
    use aslan_protocol::ToolSpec;
    #[cfg(unix)]
    use std::os::unix::fs::PermissionsExt;
    use std::sync::{Arc, Mutex};

    #[tokio::test]
    async fn custom_workspace_runs_tools_on_first_and_second_turns_and_skips_project_add_on_resume() {
        let root = TempDirGuard(create_private_temp_dir("aslan-t3-test").unwrap());
        let default_ws = root.0.join("aslan's default ws");
        let user_ws = root.0.join("user's project dir");
        std::fs::create_dir_all(&user_ws).unwrap();
        let user_ws = normalize_path(user_ws.canonicalize().unwrap());
        let log_path = root.0.join("t3-invocations.jsonl");

        #[cfg(unix)]
        let t3_bin = {
            let t3_bin = root.0.join("t3");
            let log_quoted = format!("'{}'", log_path.to_str().unwrap().replace('\'', "'\\''"));
            let ws_quoted = format!("'{}'", user_ws.to_str().unwrap().replace('\'', "'\\''"));
            let stub = format!(
                r#"#!/bin/sh
set -eu
LOG={log_quoted}
WS={ws_quoted}
if [ "$1" = "project" ]; then
  node -e 'require("fs").appendFileSync(process.argv[1], JSON.stringify({{cmd:"project",args:process.argv.slice(2)}})+"\n")' "$LOG" "$@"
  exit 0
fi
STDIN=$(cat)
export QA_STDIN="$STDIN"
node -e '
const fs = require("fs");
const {{ execSync }} = require("child_process");
const logPath = process.argv[1];
const wsDir = process.argv[2];
const args = process.argv.slice(3);
const stdin = process.env.QA_STDIN || "";
const line = stdin.split("\n").find(l => l.includes("aslan-tool-") && l.includes("<tool_name>"));
let toolOut = null;
if (line) {{
  const helper = line.trim().replace(/ <tool_name> .*/, "");
  toolOut = execSync(`${{helper}} browser_read_page '\''{{"turn":"${{args[1]}}"}}'\''`, {{ cwd: wsDir, shell: "/bin/sh", encoding: "utf8" }}).trim();
}}
fs.appendFileSync(logPath, JSON.stringify({{ cmd: args.slice(0, 2).join(" "), args, toolOut }}) + "\n");
console.log(JSON.stringify({{ threadId: "t3-native-1", status: "completed", reply: toolOut || "no-tool" }}));
' "$LOG" "$WS" "$@"
"#
            );
            std::fs::write(&t3_bin, stub).unwrap();
            std::fs::set_permissions(&t3_bin, std::fs::Permissions::from_mode(0o700)).unwrap();
            t3_bin
        };
        #[cfg(windows)]
        let t3_bin = {
            let stub_js = root.0.join("t3-stub.js");
            let t3_bin = root.0.join("t3.cmd");
            let log_lit = serde_json::to_string(log_path.to_str().unwrap()).unwrap();
            let ws_lit = serde_json::to_string(user_ws.to_str().unwrap()).unwrap();
            let js = format!(
                r#"const fs = require("fs");
const {{ execSync }} = require("child_process");
const logPath = {log_lit};
const wsDir = {ws_lit};
const args = process.argv.slice(2);
if (args[0] === "project") {{
  fs.appendFileSync(logPath, JSON.stringify({{ cmd: "project", args }}) + "\n");
  process.exit(0);
}}
const stdin = fs.readFileSync(0, "utf8");
const line = stdin.split(/\r?\n/).find(l => l.includes("aslan-tool-") && l.includes("<tool_name>"));
let toolOut = null;
if (line) {{
  const helper = line.trim().replace(/ <tool_name> .*/, "");
  const jsonArg = JSON.stringify({{ turn: args[1] }}).replace(/"/g, '\\"');
  toolOut = execSync(`${{helper}} browser_read_page "${{jsonArg}}"`, {{ cwd: wsDir, shell: true, encoding: "utf8" }}).trim();
}}
fs.appendFileSync(logPath, JSON.stringify({{ cmd: args.slice(0, 2).join(" "), args, toolOut }}) + "\n");
console.log(JSON.stringify({{ threadId: "t3-native-1", status: "completed", reply: toolOut || "no-tool" }}));
"#
            );
            std::fs::write(&stub_js, js).unwrap();
            std::fs::write(&t3_bin, "@echo off\r\nnode \"%~dp0t3-stub.js\" %*\r\n").unwrap();
            t3_bin
        };

        let dispatched: Arc<Mutex<Vec<(String, Value)>>> = Arc::new(Mutex::new(Vec::new()));
        let dispatched_c = dispatched.clone();
        let dispatch: crate::adapters::ToolDispatchFn = Arc::new(move |name, args| {
            let dispatched_c = dispatched_c.clone();
            Box::pin(async move {
                dispatched_c.lock().unwrap().push((name.clone(), args.clone()));
                json!({ "ok": true, "tool": name, "args": args })
            })
        });
        let tools = vec![ToolSpec {
            name: "browser_read_page".into(),
            description: "Read tab".into(),
            access: "read".into(),
            input_schema: json!({"type":"object","properties":{}}),
        }];

        // Turn 1: starts thread in custom workspace, adds project once (without "Aslan Workspace" title), executes tool.
        let captured_native = Arc::new(Mutex::new(None));
        let captured_c = captured_native.clone();
        let (_tx1, rx1) = watch::channel(false);
        let reply1 = run_turn_with_bin(
            &t3_bin,
            &default_ws,
            "codex-1".into(),
            TurnRunContext {
                provider_id: "t3:codex-1".into(),
                model: "gpt-5.4".into(),
                prompt: "first turn".into(),
                history: vec![],
                native_thread_id: None,
                workspace_root: Some(user_ws.clone()),
                on_native_thread_id: Some(Arc::new(move |id| {
                    *captured_c.lock().unwrap() = Some(id);
                })),
                tools: tools.clone(),
                dispatch_tool: dispatch.clone(),
                emit: Arc::new(|_, _| {}),
                cancel_rx: rx1,
            },
        )
        .await
        .unwrap();

        let native_id = captured_native.lock().unwrap().clone().unwrap();
        assert_eq!(native_id, "t3-native-1");
        assert_eq!(
            serde_json::from_str::<Value>(&reply1).unwrap(),
            json!({ "ok": true, "tool": "browser_read_page", "args": { "turn": "start" } })
        );

        // Turn 2: resumes native thread, skips `t3 project add`, still executes tool from user_ws.
        let (_tx2, rx2) = watch::channel(false);
        let reply2 = run_turn_with_bin(
            &t3_bin,
            &default_ws,
            "codex-1".into(),
            TurnRunContext {
                provider_id: "t3:codex-1".into(),
                model: "gpt-5.4".into(),
                prompt: "second turn".into(),
                history: vec![("first turn".into(), reply1)],
                native_thread_id: Some(native_id),
                workspace_root: Some(user_ws.clone()),
                on_native_thread_id: None,
                tools,
                dispatch_tool: dispatch,
                emit: Arc::new(|_, _| {}),
                cancel_rx: rx2,
            },
        )
        .await
        .unwrap();

        assert_eq!(
            serde_json::from_str::<Value>(&reply2).unwrap(),
            json!({ "ok": true, "tool": "browser_read_page", "args": { "turn": "send" } })
        );

        // Verify invocations: project add ran ONCE (turn 1 only, no --title), then thread start, then thread send.
        let log_entries: Vec<Value> = std::fs::read_to_string(&log_path)
            .unwrap()
            .lines()
            .map(|l| serde_json::from_str(l).unwrap())
            .collect();
        assert_eq!(log_entries.len(), 3, "expected project add + thread start + thread send: {log_entries:?}");
        assert_eq!(log_entries[0]["cmd"], "project");
        assert_eq!(
            log_entries[0]["args"],
            json!(["project", "add", user_ws.to_str().unwrap()])
        );
        assert_eq!(log_entries[1]["cmd"], "thread start");
        assert_eq!(log_entries[2]["cmd"], "thread send");

        assert_eq!(dispatched.lock().unwrap().len(), 2);
        // Helper scripts were placed in default_ws and cleaned up; user_ws stayed untouched.
        assert_eq!(std::fs::read_dir(&user_ws).unwrap().count(), 0);
        assert_eq!(std::fs::read_dir(&default_ws).unwrap().count(), 0);
    }

    #[tokio::test]
    async fn default_workspace_keeps_aslan_workspace_title_on_first_turn_only() {
        let root = TempDirGuard(create_private_temp_dir("aslan-t3-default-test").unwrap());
        let default_ws = root.0.join("t3-workspace");
        let log_path = root.0.join("t3-default.jsonl");

        #[cfg(unix)]
        let t3_bin = {
            let t3_bin = root.0.join("t3");
            let log_quoted = format!("'{}'", log_path.to_str().unwrap().replace('\'', "'\\''"));
            let stub = format!(
                r#"#!/bin/sh
set -eu
LOG={log_quoted}
if [ "$1" = "project" ]; then
  node -e 'require("fs").appendFileSync(process.argv[1], JSON.stringify({{cmd:"project",args:process.argv.slice(2)}})+"\n")' "$LOG" "$@"
  exit 0
fi
cat >/dev/null
node -e 'require("fs").appendFileSync(process.argv[1], JSON.stringify({{cmd:process.argv.slice(2,4).join(" ")}})+"\n")' "$LOG" "$@"
echo '{{"threadId":"t3-def-1","status":"completed","reply":"ok"}}'
"#
            );
            std::fs::write(&t3_bin, stub).unwrap();
            std::fs::set_permissions(&t3_bin, std::fs::Permissions::from_mode(0o700)).unwrap();
            t3_bin
        };
        #[cfg(windows)]
        let t3_bin = {
            let stub_js = root.0.join("t3-default-stub.js");
            let t3_bin = root.0.join("t3.cmd");
            let log_lit = serde_json::to_string(log_path.to_str().unwrap()).unwrap();
            let js = format!(
                r#"const fs = require("fs");
const logPath = {log_lit};
const args = process.argv.slice(2);
if (args[0] === "project") {{
  fs.appendFileSync(logPath, JSON.stringify({{ cmd: "project", args }}) + "\n");
  process.exit(0);
}}
fs.readFileSync(0, "utf8");
fs.appendFileSync(logPath, JSON.stringify({{ cmd: args.slice(0, 2).join(" ") }}) + "\n");
console.log(JSON.stringify({{ threadId: "t3-def-1", status: "completed", reply: "ok" }}));
"#
            );
            std::fs::write(&stub_js, js).unwrap();
            std::fs::write(&t3_bin, "@echo off\r\nnode \"%~dp0t3-default-stub.js\" %*\r\n").unwrap();
            t3_bin
        };

        let dispatch: crate::adapters::ToolDispatchFn =
            Arc::new(|_, _| Box::pin(async { json!({"ok": true}) }));
        let (_tx1, rx1) = watch::channel(false);
        run_turn_with_bin(
            &t3_bin,
            &default_ws,
            "codex-1".into(),
            TurnRunContext {
                provider_id: "t3:codex-1".into(),
                model: "gpt-5.4".into(),
                prompt: "hi".into(),
                history: vec![],
                native_thread_id: None,
                workspace_root: None,
                on_native_thread_id: None,
                tools: vec![],
                dispatch_tool: dispatch.clone(),
                emit: Arc::new(|_, _| {}),
                cancel_rx: rx1,
            },
        )
        .await
        .unwrap();

        let (_tx2, rx2) = watch::channel(false);
        run_turn_with_bin(
            &t3_bin,
            &default_ws,
            "codex-1".into(),
            TurnRunContext {
                provider_id: "t3:codex-1".into(),
                model: "gpt-5.4".into(),
                prompt: "again".into(),
                history: vec![],
                native_thread_id: Some("t3-def-1".into()),
                workspace_root: None,
                on_native_thread_id: None,
                tools: vec![],
                dispatch_tool: dispatch,
                emit: Arc::new(|_, _| {}),
                cancel_rx: rx2,
            },
        )
        .await
        .unwrap();

        let log_entries: Vec<Value> = std::fs::read_to_string(&log_path)
            .unwrap()
            .lines()
            .map(|l| serde_json::from_str(l).unwrap())
            .collect();
        assert_eq!(log_entries.len(), 3);
        assert_eq!(
            log_entries[0]["args"],
            json!([
                "project",
                "add",
                "--title",
                "Aslan Workspace",
                default_ws.to_str().unwrap()
            ])
        );
        assert_eq!(log_entries[1]["cmd"], "thread start");
        assert_eq!(log_entries[2]["cmd"], "thread send");
    }
}

//! Direct Claude Code CLI adapter (`--restricted --tools ""` + `aslan mcp-stdio`)
//! with runtime `system/init` tool verification that terminates the child on any
//! unexpected tool or MCP server.

use anyhow::{Context, Result};
use aslan_protocol::{IsolationTier, ModelInfo, ProviderInfo};
use serde_json::{json, Value};
use std::process::Stdio;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::UnixListener;
use tokio::process::Command;

use crate::adapters::{
    cmd_stdout, find_in_path_or_local, format_prompt_with_history, write_jsonl,
    DiscoveredProvider, TempDirGuard, TurnRunContext,
};
use crate::platform::{create_private_temp_dir, kill_process_group};

pub fn discover() -> Option<DiscoveredProvider> {
    let bin = find_in_path_or_local("claude");
    #[cfg(target_os = "macos")]
    if bin.is_none() && (std::path::Path::new("/Applications/Claude.app").is_dir()
        || std::env::var_os("HOME").is_some_and(|h| std::path::PathBuf::from(h).join("Applications/Claude.app").is_dir()))
    {
        return Some(DiscoveredProvider {
            info: ProviderInfo {
                id: "claude".into(), driver: "claude".into(),
                display_name: "Claude Code".into(),
                isolation_tier: IsolationTier::ToolsOnly,
                disclosures: vec![], models: vec![],
            },
            available: false,
            ready: false,
            status_detail: "Claude Desktop detected. Install the Claude Code CLI from https://code.claude.com/docs/en/setup and run claude auth login.".into(),
            binary_path: None,
        });
    }
    let bin = bin?;
    let ver = cmd_stdout(&bin, &["--version"]).unwrap_or_else(|| "installed".into());
    let logged_in = cmd_stdout(&bin, &["auth", "status", "--json"])
        .and_then(|s| serde_json::from_str::<Value>(&s).ok())
        .and_then(|v| v.get("loggedIn").and_then(|b| b.as_bool()))
        .unwrap_or(false);
    Some(DiscoveredProvider {
        info: ProviderInfo {
            id: "claude".into(),
            driver: "claude".into(),
            display_name: "Claude Code (Direct)".into(),
            isolation_tier: IsolationTier::ToolsOnly,
            disclosures: vec![
                "Claude Code includes your Claude account email in model context.".into(),
            ],
            models: vec![
                ModelInfo { id: "claude-opus-5-6".into(), label: "Claude Opus 5.6".into(), options: None },
                ModelInfo { id: "claude-sonnet-5-6".into(), label: "Claude Sonnet 5.6".into(), options: None },
                ModelInfo { id: "claude-haiku-5-5".into(), label: "Claude Haiku 5.5".into(), options: None },
                ModelInfo { id: "claude-opus-5-5".into(), label: "Claude Opus 5.5".into(), options: None },
                ModelInfo { id: "claude-sonnet-5-5".into(), label: "Claude Sonnet 5.5".into(), options: None },
                ModelInfo { id: "claude-fable-5-2".into(), label: "Claude Fable 5.2".into(), options: None },
                ModelInfo { id: "claude-opus-4-6".into(), label: "Claude Opus 4.6".into(), options: None },
                ModelInfo { id: "claude-sonnet-4-6".into(), label: "Claude Sonnet 4.6".into(), options: None },
                ModelInfo { id: "claude-haiku-4-5".into(), label: "Claude Haiku 4.5".into(), options: None },
                ModelInfo { id: "haiku".into(), label: "Claude Haiku (alias)".into(), options: None },
                ModelInfo { id: "sonnet".into(), label: "Claude Sonnet (alias)".into(), options: None },
                ModelInfo { id: "opus".into(), label: "Claude Opus (alias)".into(), options: None },
            ],
        },
        available: true,
        ready: logged_in,
        status_detail: format!(
            "{ver} ({})",
            if logged_in { "signed in · tools_only" } else { "run claude auth login" }
        ),
        binary_path: Some(bin.display().to_string()),
    })
}

pub async fn run_turn(mut ctx: TurnRunContext) -> Result<String> {
    let temp_dir = create_private_temp_dir("aslan-cl")?;
    let _cleanup = TempDirGuard(temp_dir.clone());

    let ipc_sock = temp_dir.join("mcp.sock");
    let ipc_secret = uuid::Uuid::new_v4().to_string();
    let listener = UnixListener::bind(&ipc_sock)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&ipc_sock, std::fs::Permissions::from_mode(0o600));
    }

    let tools_clone = ctx.tools.clone();
    let dispatch_clone = ctx.dispatch_tool.clone();
    let secret_clone = ipc_secret.clone();
    let ipc_task = tokio::spawn(async move {
        while let Ok((stream, _)) = listener.accept().await {
            let tools = tools_clone.clone();
            let dispatch = dispatch_clone.clone();
            let expected_secret = secret_clone.clone();
            tokio::spawn(async move {
                let (reader, mut writer) = stream.into_split();
                let mut lines = BufReader::new(reader).lines();
                while let Ok(Some(line)) = lines.next_line().await {
                    let Ok(req) = serde_json::from_str::<Value>(&line) else { continue; };
                    if req.get("secret").and_then(|v| v.as_str()) != Some(expected_secret.as_str()) {
                        let _ = write_jsonl(&mut writer, &json!({ "ok": false, "error": "unauthorized" })).await;
                        break;
                    }
                    let op = req.get("op").and_then(|v| v.as_str()).unwrap_or("");
                    let resp = if op == "tools/list" {
                        json!({ "ok": true, "tools": tools })
                    } else if op == "tools/call" {
                        let name = req.get("tool").and_then(|v| v.as_str()).unwrap_or("").to_string();
                        let args = req.get("arguments").cloned().unwrap_or(json!({}));
                        (dispatch)(name, args).await
                    } else {
                        json!({ "ok": false, "error": "unknown_op" })
                    };
                    if write_jsonl(&mut writer, &resp).await.is_err() {
                        break;
                    }
                }
            });
        }
    });

    let self_exe = std::env::current_exe().context("cannot resolve aslan executable path")?;
    let mcp_cfg_path = temp_dir.join("mcp.json");
    let mcp_cfg = json!({
        "mcpServers": {
            "aslan": {
                "command": self_exe.display().to_string(),
                "args": ["mcp-stdio", "--socket", ipc_sock.display().to_string()],
                "env": { "ASLAN_MCP_SECRET": ipc_secret },
                "timeout": 120000
            }
        }
    });
    std::fs::write(&mcp_cfg_path, serde_json::to_vec(&mcp_cfg)?)?;

    let mut cmd = Command::new(find_in_path_or_local("claude").context("claude CLI not found")?);
    cmd.args([
        "--print",
        "--verbose",
        "--output-format",
        "stream-json",
        "--include-partial-messages",
        "--model",
        &ctx.model,
        "--no-session-persistence",
        "--restricted",
        "--tools",
        "",
        "--strict-mcp-config",
        "--mcp-config",
        &mcp_cfg_path.display().to_string(),
        "--allowedTools",
        "mcp__aslan__*",
        "--permission-prompts",
        "none",
        "--disable-slash-commands",
        "--system-prompt",
        "You are a helpful assistant connected through the Aslan local bridge. You only have the provided mcp__aslan__* tools and no local filesystem or shell access. Be concise and accurate.",
    ])
    .env("MCP_TOOL_TIMEOUT", "120000")
    .current_dir(ctx.workspace_root.as_deref().unwrap_or(&temp_dir))
    .stdin(Stdio::piped())
    .stdout(Stdio::piped())
    .stderr(Stdio::null());
    unsafe {
        cmd.pre_exec(|| {
            libc::setpgid(0, 0);
            Ok(())
        });
    }

    let mut child = cmd.spawn().context("failed to spawn `claude`")?;
    let pid = child.id().unwrap_or(0);
    let effective_prompt = format_prompt_with_history(&ctx.history, &ctx.prompt);
    if let Some(mut stdin) = child.stdin.take() {
        stdin.write_all(effective_prompt.as_bytes()).await?;
        drop(stdin);
    }
    let stdout = child.stdout.take().context("missing claude stdout")?;
    let mut lines = BufReader::new(stdout).lines();

    let mut full_text = String::new();
    let mut streamed_any = false;

    loop {
        tokio::select! {
            _ = ctx.cancel_rx.changed() => {
                if *ctx.cancel_rx.borrow() {
                    if pid > 0 { kill_process_group(pid); }
                    let _ = child.kill().await;
                    ipc_task.abort();
                    anyhow::bail!("cancelled");
                }
            }
            maybe_line = lines.next_line() => {
                let Some(line) = maybe_line? else { break; };
                let trimmed = line.trim();
                if trimmed.is_empty() { continue; }
                let Ok(msg) = serde_json::from_str::<Value>(trimmed) else { continue; };

                if msg.get("type").and_then(|v| v.as_str()) == Some("system")
                    && msg.get("subtype").and_then(|v| v.as_str()) == Some("init")
                {
                    if let Some(tools) = msg.get("tools").and_then(|v| v.as_array()) {
                        for t in tools {
                            let name = t.as_str().unwrap_or("");
                            if !name.starts_with("mcp__aslan__") {
                                if pid > 0 { kill_process_group(pid); }
                                let _ = child.kill().await;
                                ipc_task.abort();
                                anyhow::bail!("isolation_violation: claude exposed unexpected tool `{name}`");
                            }
                        }
                    }
                    if let Some(servers) = msg.get("mcp_servers").and_then(|v| v.as_array()) {
                        for s in servers {
                            let name = s.get("name").and_then(|v| v.as_str()).unwrap_or("");
                            if name != "aslan" {
                                if pid > 0 { kill_process_group(pid); }
                                let _ = child.kill().await;
                                ipc_task.abort();
                                anyhow::bail!("isolation_violation: claude connected unexpected MCP server `{name}`");
                            }
                        }
                    }
                } else if msg.get("type").and_then(|v| v.as_str()) == Some("stream_event") {
                    if let Some(delta) = msg.pointer("/event/delta/text").and_then(|v| v.as_str()) {
                        streamed_any = true;
                        full_text.push_str(delta);
                        (ctx.emit)("text.delta", json!({ "delta": delta }));
                    }
                } else if msg.get("type").and_then(|v| v.as_str()) == Some("result") {
                    let is_err = msg.get("is_error").and_then(|v| v.as_bool()).unwrap_or(false);
                    let res_text = msg.get("result").and_then(|v| v.as_str()).unwrap_or("").to_string();
                    if is_err {
                        if pid > 0 { kill_process_group(pid); }
                        ipc_task.abort();
                        anyhow::bail!("claude returned error: {res_text}");
                    }
                    if !streamed_any && !res_text.is_empty() {
                        full_text = res_text.clone();
                        (ctx.emit)("text.delta", json!({ "delta": res_text }));
                    }
                }
            }
        }
    }

    let status = child.wait().await?;
    ipc_task.abort();
    if !status.success() && full_text.is_empty() {
        anyhow::bail!("claude exited with status {status}");
    }
    Ok(full_text)
}

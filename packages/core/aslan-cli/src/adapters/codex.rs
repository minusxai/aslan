//! Direct Codex CLI adapter (`codex app-server` with `isolatedDynamicTools: true`).
//! Provides strict `tools_only` isolation with zero shell/FS tools or inherited context.

use anyhow::{Context, Result};
use aslan_protocol::{IsolationTier, ModelInfo, ProviderInfo};
use serde_json::{json, Value};
use std::path::PathBuf;
use std::process::Stdio;
use tokio::io::{AsyncBufReadExt, BufReader};

use crate::adapters::{
    cmd_stdout, command_for_bin, configure_background_command, find_in_path_or_local,
    format_prompt_with_history, normalize_path, prettify_model_label, user_home_dir, write_jsonl,
    DiscoveredProvider, TempDirGuard, TurnRunContext,
};
use crate::platform::{create_private_temp_dir, kill_process_group};

pub(super) fn executable() -> Option<PathBuf> {
    if let Some(bin) = find_in_path_or_local("codex") {
        return Some(bin);
    }
    #[cfg(target_os = "macos")]
    {
        use std::os::unix::fs::PermissionsExt;
        let home = std::env::var_os("HOME").map(|h| PathBuf::from(h).join("Applications"));
        for root in home.into_iter().chain([PathBuf::from("/Applications")]) {
            for app in ["Codex.app", "ChatGPT.app"] {
                let resources = root.join(app).join("Contents/Resources");
                for entry in ["codex-cli/bin/codex", "codex"] {
                    let bin = resources.join(entry);
                    if bin.metadata().is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0) {
                        return Some(bin);
                    }
                }
            }
        }
    }
    #[cfg(target_os = "windows")]
    {
        if let Some(local_appdata) = std::env::var_os("LOCALAPPDATA").filter(|v| !v.is_empty()) {
            let local = PathBuf::from(local_appdata);
            for rel in [
                r"Programs\Codex\codex.exe",
                r"Programs\OpenAI Codex\codex.exe",
                r"Codex\codex.exe",
            ] {
                let bin = local.join(rel);
                if bin.is_file() {
                    return Some(bin);
                }
            }
        }
        if let Some(home) = user_home_dir() {
            let bin = home.join(".codex").join("bin").join("codex.exe");
            if bin.is_file() {
                return Some(bin);
            }
        }
    }
    None
}

fn load_models_from_cache() -> Vec<ModelInfo> {
    let default_models = || {
        vec![
            ModelInfo { id: "gpt-6.3-astra".into(), label: "GPT-6.3 Astra".into(), options: None },
            ModelInfo { id: "gpt-6.2-astra".into(), label: "GPT-6.2 Astra".into(), options: None },
            ModelInfo { id: "gpt-6.2-sol".into(), label: "GPT-6.2 Sol".into(), options: None },
            ModelInfo { id: "gpt-6.1-terra".into(), label: "GPT-6.1 Terra".into(), options: None },
        ]
    };
    let Some(home) = std::env::var_os("CODEX_HOME")
        .filter(|h| !h.is_empty())
        .map(PathBuf::from)
        .or_else(|| user_home_dir().map(|h| h.join(".codex")))
    else {
        return default_models();
    };
    let cache_path = home.join("models_cache.json");
    let Ok(raw) = std::fs::read_to_string(cache_path) else {
        return default_models();
    };
    let Ok(val) = serde_json::from_str::<Value>(&raw) else {
        return default_models();
    };
    let mut out = Vec::new();
    if let Some(arr) = val.get("models").and_then(|v| v.as_array()) {
        for item in arr {
            let slug = item
                .get("slug")
                .or_else(|| item.get("id"))
                .and_then(|v| v.as_str())
                .unwrap_or("");
            if slug.is_empty() || slug == "codex-auto-review" {
                continue;
            }
            let label = item
                .get("display_name")
                .or_else(|| item.get("name"))
                .and_then(|v| v.as_str())
                .map(String::from)
                .unwrap_or_else(|| prettify_model_label(slug));
            out.push(ModelInfo {
                id: slug.to_string(),
                label,
                options: None,
            });
        }
    }
    if out.is_empty() {
        default_models()
    } else {
        out
    }
}

pub fn discover() -> Option<DiscoveredProvider> {
    let bin = executable()?;
    let ver = cmd_stdout(&bin, &["--version"]).unwrap_or_else(|| "installed".into());
    // Starting the app server can create an empty ~/.codex before sign-in.
    let ready = cmd_stdout(&bin, &["login", "status"]).is_some();
    Some(DiscoveredProvider {
        info: ProviderInfo {
            id: "codex".into(),
            driver: "codex".into(),
            display_name: "Codex (Direct)".into(),
            isolation_tier: IsolationTier::ToolsOnly,
            disclosures: vec![],
            models: load_models_from_cache(),
        },
        available: true,
        ready,
        status_detail: if ready {
            format!("{ver} (isolatedDynamicTools · tools_only)")
        } else {
            format!("{ver} · Sign in to Codex, then refresh Aslan.")
        },
        binary_path: Some(bin.display().to_string()),
    })
}

pub async fn run_turn(mut ctx: TurnRunContext) -> Result<String> {
    let temp_dir = create_private_temp_dir("aslan-cx")?;
    let _cleanup = TempDirGuard(temp_dir.clone());

    let bin = executable().context("codex CLI not found")?;
    let effective_cwd = normalize_path(
        ctx.workspace_root
            .as_deref()
            .unwrap_or(&temp_dir)
            .to_path_buf(),
    );
    let mut cmd = command_for_bin(&bin);
    cmd.arg("app-server")
        .current_dir(&effective_cwd)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    configure_background_command(&mut cmd);
    let mut child = cmd.spawn().context("failed to spawn `codex app-server`")?;
    let pid = child.id().unwrap_or(0);
    let mut stdin = child.stdin.take().context("missing codex stdin")?;
    let stdout = child.stdout.take().context("missing codex stdout")?;
    let mut lines = BufReader::new(stdout).lines();

    let dynamic_tools: Vec<Value> = ctx
        .tools
        .iter()
        .map(|t| {
            json!({
                "name": t.name,
                "description": t.description,
                "inputSchema": t.input_schema
            })
        })
        .collect();

    write_jsonl(
        &mut stdin,
        &json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": {
                "clientInfo": { "name": "aslan", "version": "0.1.0" },
                "capabilities": { "experimentalApi": true }
            }
        }),
    )
    .await?;

    let mut full_text = String::new();
    let mut thread_started = false;

    loop {
        tokio::select! {
            _ = ctx.cancel_rx.changed() => {
                if *ctx.cancel_rx.borrow() {
                    if pid > 0 { kill_process_group(pid); }
                    let _ = child.kill().await;
                    anyhow::bail!("cancelled");
                }
            }
            maybe_line = lines.next_line() => {
                let Some(line) = maybe_line? else {
                    break;
                };
                let trimmed = line.trim();
                if trimmed.is_empty() { continue; }
                let Ok(msg) = serde_json::from_str::<Value>(trimmed) else { continue; };

                // Server-initiated requests (such as `item/tool/call`) have their own
                // sequential integer `id`s (0, 1, 2, ...) AND a `method` field, so only
                // match client request IDs (1/2/3) on actual JSON-RPC responses (`method` absent).
                let is_response = msg.get("method").is_none();
                if is_response && msg.get("id") == Some(&json!(1)) {
                    if let Some(err) = msg.get("error") {
                        anyhow::bail!("codex initialize failed: {err}");
                    }
                    write_jsonl(
                        &mut stdin,
                        &json!({
                            "jsonrpc": "2.0",
                            "id": 2,
                            "method": "thread/start",
                            "params": {
                                "cwd": effective_cwd.display().to_string(),
                                "model": ctx.model,
                                "ephemeral": true,
                                "isolatedDynamicTools": true,
                                "environments": [],
                                "baseInstructions": "You are a helpful assistant connected through the Aslan local bridge. You ONLY have the provided dynamic tools and no local filesystem or shell access.",
                                "developerInstructions": "Use the provided consumer tools when asked to inspect or modify the web page. Be concise and accurate.",
                                "dynamicTools": dynamic_tools
                            }
                        }),
                    ).await?;
                } else if is_response && msg.get("id") == Some(&json!(2)) {
                    if let Some(err) = msg.get("error") {
                        anyhow::bail!("codex thread/start failed (requires Codex >= 0.180.0 with isolatedDynamicTools): {err}");
                    }
                    let tid = msg
                        .pointer("/result/thread/id")
                        .and_then(|v| v.as_str())
                        .context("codex thread/start returned no thread id")?;
                    thread_started = true;
                    let effective_prompt = format_prompt_with_history(&ctx.history, &ctx.prompt);
                    write_jsonl(
                        &mut stdin,
                        &json!({
                            "jsonrpc": "2.0",
                            "id": 3,
                            "method": "turn/start",
                            "params": {
                                "threadId": tid,
                                "input": [{ "type": "text", "text": effective_prompt }]
                            }
                        }),
                    ).await?;
                } else if is_response && msg.get("id") == Some(&json!(3)) {
                    if let Some(err) = msg.get("error") {
                        anyhow::bail!("codex turn/start failed: {err}");
                    }
                } else if msg.get("method").and_then(|m| m.as_str()) == Some("item/tool/call") {
                    let req_id = msg.get("id").cloned().unwrap_or(json!(0));
                    let tool_name = msg.pointer("/params/tool").and_then(|v| v.as_str()).unwrap_or("").to_string();
                    let args = msg.pointer("/params/arguments").cloned().unwrap_or(json!({}));
                    let result = (ctx.dispatch_tool)(tool_name, args).await;
                    let ok = result.get("ok").and_then(|v| v.as_bool()).unwrap_or(false);
                    let text_out = serde_json::to_string(&result)?;
                    write_jsonl(
                        &mut stdin,
                        &json!({
                            "jsonrpc": "2.0",
                            "id": req_id,
                            "result": {
                                "contentItems": [{ "type": "inputText", "text": text_out }],
                                "success": ok
                            }
                        }),
                    ).await?;
                } else if msg.get("method").and_then(|m| m.as_str()) == Some("item/agentMessage/delta") {
                    if let Some(delta) = msg.pointer("/params/delta").and_then(|v| v.as_str()) {
                        full_text.push_str(delta);
                        (ctx.emit)("text.delta", json!({ "delta": delta }));
                    }
                } else if msg.get("method").and_then(|m| m.as_str()) == Some("turn/completed") {
                    let status = msg.pointer("/params/turn/status").and_then(|v| v.as_str()).unwrap_or("completed");
                    if pid > 0 { kill_process_group(pid); }
                    let _ = child.kill().await;
                    if status != "completed" {
                        anyhow::bail!("codex turn ended with status: {status}");
                    }
                    return Ok(full_text);
                }
            }
        }
    }

    if pid > 0 {
        kill_process_group(pid);
    }
    let _ = child.kill().await;
    if !thread_started {
        anyhow::bail!("codex app-server exited before thread started");
    }
    Ok(full_text)
}

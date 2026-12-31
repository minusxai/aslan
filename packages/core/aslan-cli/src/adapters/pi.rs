//! Direct Pi CLI adapter (`pi --no-builtin-tools --no-session`, `tools_only`).

use anyhow::{Context, Result};
use aslan_protocol::{IsolationTier, ModelInfo, ProviderInfo};
use serde_json::json;
use std::path::PathBuf;
use std::process::Stdio;
use tokio::process::Command;

use crate::adapters::{
    cmd_stdout, find_in_path_or_local, format_prompt_with_history, prettify_model_label,
    DiscoveredProvider, TempDirGuard, TurnRunContext,
};
use crate::platform::{create_private_temp_dir, kill_process_group};

fn load_direct_models(bin: &PathBuf) -> Vec<ModelInfo> {
    let Some(stdout) = cmd_stdout(bin, &["--list-models"]) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for line in stdout.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty()
            || trimmed.starts_with("No models")
            || trimmed.starts_with("Warning:")
            || trimmed.starts_with("provider")
            || trimmed.starts_with("---")
            || trimmed.starts_with('/')
        {
            continue;
        }
        let cols: Vec<&str> = trimmed.split_whitespace().collect();
        if cols.len() >= 2 && !cols[0].contains(':') {
            let id = if cols[1].contains('/') {
                cols[1].to_string()
            } else {
                format!("{}/{}", cols[0], cols[1])
            };
            out.push(ModelInfo {
                label: prettify_model_label(&id),
                id,
                options: None,
            });
        }
    }
    out
}

pub fn discover_ready() -> Option<DiscoveredProvider> {
    let bin = find_in_path_or_local("pi")?;
    let ver = cmd_stdout(&bin, &["--version"]).unwrap_or_else(|| "installed".into());
    let models = load_direct_models(&bin);
    if models.is_empty() {
        return None;
    }
    Some(DiscoveredProvider {
        info: ProviderInfo {
            id: "pi".into(),
            driver: "pi".into(),
            display_name: "Pi CLI (Direct)".into(),
            isolation_tier: IsolationTier::ToolsOnly,
            disclosures: vec![],
            models,
        },
        available: true,
        ready: true,
        status_detail: format!("pi {ver} (signed in · tools_only)"),
        binary_path: Some(bin.display().to_string()),
    })
}

pub fn discover_unauthenticated() -> Option<DiscoveredProvider> {
    let bin = find_in_path_or_local("pi")?;
    let ver = cmd_stdout(&bin, &["--version"]).unwrap_or_else(|| "installed".into());
    Some(DiscoveredProvider {
        info: ProviderInfo {
            id: "pi".into(),
            driver: "pi".into(),
            display_name: "Pi CLI".into(),
            isolation_tier: IsolationTier::ToolsOnly,
            disclosures: vec!["Run `pi /login` to expose direct Pi models.".into()],
            models: vec![],
        },
        available: true,
        ready: false,
        status_detail: format!("{ver} (not signed in; run `pi /login`)"),
        binary_path: Some(bin.display().to_string()),
    })
}

pub async fn run_turn(mut ctx: TurnRunContext) -> Result<String> {
    let temp_dir = create_private_temp_dir("aslan-pi")?;
    let _cleanup = TempDirGuard(temp_dir.clone());

    let effective_prompt = format_prompt_with_history(&ctx.history, &ctx.prompt);
    let mut cmd = Command::new(find_in_path_or_local("pi").context("pi CLI not found")?);
    cmd.args([
        "--print",
        "--mode",
        "text",
        "--no-builtin-tools",
        "--no-session",
        "--no-extensions",
        "--no-skills",
        "--no-context-files",
        "--no-mcp",
        "--model",
        &ctx.model,
        "--",
        &effective_prompt,
    ])
    .current_dir(ctx.workspace_root.as_deref().unwrap_or(&temp_dir))
    .stdin(Stdio::null())
    .stdout(Stdio::piped())
    .stderr(Stdio::piped());
    unsafe {
        cmd.pre_exec(|| {
            libc::setpgid(0, 0);
            Ok(())
        });
    }
    let child = cmd.spawn().context("failed to spawn `pi`")?;
    let pid = child.id().unwrap_or(0);
    let output = tokio::select! {
        _ = ctx.cancel_rx.changed() => {
            if pid > 0 { kill_process_group(pid); }
            anyhow::bail!("cancelled");
        }
        res = child.wait_with_output() => res?,
    };
    if !output.status.success() {
        let err = String::from_utf8_lossy(&output.stderr).trim().to_string();
        anyhow::bail!("pi exited with status {}: {err}", output.status);
    }
    let text = String::from_utf8_lossy(&output.stdout).trim().to_string();
    if !text.is_empty() {
        (ctx.emit)("text.delta", json!({ "delta": text }));
    }
    Ok(text)
}

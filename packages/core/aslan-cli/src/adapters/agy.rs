//! Direct Antigravity CLI adapter (`agy --output-format text`, `controls_host`).

use anyhow::{Context, Result};
use aslan_protocol::{IsolationTier, ModelInfo, ProviderInfo};
use serde_json::{json, Value};
use std::collections::HashSet;
use std::process::Stdio;
use tokio::io::AsyncWriteExt;
use tokio::process::Command;

use crate::adapters::{
    cmd_stdout, find_in_path_or_local, format_prompt_with_history, prettify_model_label,
    DiscoveredProvider, EphemeralToolServer, TempDirGuard, TurnRunContext,
};
use crate::platform::{create_private_temp_dir, kill_process_group};

fn strip_ansi(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut chars = input.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\x1b' {
            if matches!(chars.peek(), Some('[')) {
                chars.next();
                for next in chars.by_ref() {
                    if ('@'..='~').contains(&next) {
                        break;
                    }
                }
            }
            continue;
        }
        if c != '\r' {
            out.push(c);
        }
    }
    out
}

fn parse_models_json(val: &Value) -> Vec<ModelInfo> {
    let items = if let Some(arr) = val.as_array() {
        arr
    } else if let Some(arr) = val.get("models").and_then(|v| v.as_array()) {
        arr
    } else {
        return Vec::new();
    };
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for item in items {
        let (id, label_opt) = if let Some(s) = item.as_str() {
            (s.trim().to_string(), None)
        } else {
            let id = item
                .get("id")
                .or_else(|| item.get("slug"))
                .or_else(|| item.get("model"))
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim()
                .to_string();
            let label = item
                .get("displayName")
                .or_else(|| item.get("display_name"))
                .or_else(|| item.get("name"))
                .or_else(|| item.get("label"))
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(String::from);
            (id, label)
        };
        if id.is_empty() || !seen.insert(id.clone()) {
            continue;
        }
        let label = label_opt.unwrap_or_else(|| prettify_model_label(&id));
        out.push(ModelInfo {
            id,
            label,
            options: None,
        });
    }
    out
}

/// Parses `agy models` output into `ModelInfo` entries, rejecting unauthenticated responses.
pub(crate) fn parse_models_output(raw: &str) -> Vec<ModelInfo> {
    let cleaned = strip_ansi(raw);
    let trimmed_all = cleaned.trim();
    if trimmed_all.is_empty() {
        return Vec::new();
    }
    let lower_all = trimmed_all.to_ascii_lowercase();
    if lower_all.contains("please sign in")
        || lower_all.contains("not signed in")
        || lower_all.contains("sign in to view")
        || lower_all.contains("not authenticated")
    {
        return Vec::new();
    }

    if (trimmed_all.starts_with('[') || trimmed_all.starts_with('{'))
        && serde_json::from_str::<Value>(trimmed_all).is_ok()
    {
        if let Ok(val) = serde_json::from_str::<Value>(trimmed_all) {
            return parse_models_json(&val);
        }
    }

    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for line in cleaned.lines() {
        let mut s = line.trim();
        if s.is_empty() {
            continue;
        }
        let lower = s.to_ascii_lowercase();
        if lower.starts_with("error:")
            || lower.starts_with("warning:")
            || lower.starts_with("usage:")
            || lower.starts_with("note:")
            || lower.starts_with("available models")
            || lower.starts_with("models:")
            || lower.starts_with("no models")
            || s.chars().all(|c| matches!(c, '-' | '=' | '_' | ' ' | '─'))
        {
            continue;
        }

        // Strip common list bullets / active markers.
        for prefix in ["* ", "- ", "• ", "> ", "✓ ", "✔ "] {
            if let Some(rest) = s.strip_prefix(prefix) {
                s = rest.trim_start();
                break;
            }
        }
        if s.is_empty() {
            continue;
        }

        // Skip table header rows (e.g. `MODEL   NAME` or `ID   DESCRIPTION`).
        let first_tok_lower = s
            .split_whitespace()
            .next()
            .unwrap_or("")
            .to_ascii_lowercase();
        if matches!(
            first_tok_lower.as_str(),
            "id" | "model" | "models" | "slug" | "name" | "provider"
        ) && (s.contains("  ") || s.contains('\t') || s.ends_with(':'))
        {
            continue;
        }

        // Split into (id, optional display label) using table column separator, dash, or whitespace.
        let (raw_id, raw_label) = if let Some((left, right)) = s.split_once('\t') {
            (left.trim(), right.trim())
        } else if let Some((left, right)) = s.split_once("  ") {
            (left.trim(), right.trim())
        } else if let Some((left, right)) = s.split_once(" — ") {
            (left.trim(), right.trim())
        } else if let Some((left, right)) = s.split_once(" - ") {
            (left.trim(), right.trim())
        } else if let Some((left, right)) = s.split_once(" | ") {
            (left.trim(), right.trim())
        } else {
            let mut parts = s.splitn(2, char::is_whitespace);
            let left = parts.next().unwrap_or("").trim();
            let right = parts.next().unwrap_or("").trim();
            (left, right)
        };

        // Strip trailing annotations like `(default)` from the ID token.
        let id = raw_id
            .split_whitespace()
            .next()
            .unwrap_or("")
            .trim_matches(|c| matches!(c, '`' | '"' | '\'' | ',' | ';'));
        if id.is_empty()
            || id.ends_with(':')
            || !id
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.' | '/' | ':' | '@'))
        {
            continue;
        }
        if !seen.insert(id.to_string()) {
            continue;
        }

        let cleaned_label = raw_label
            .trim()
            .trim_start_matches(['-', '—', ':', '|', ' '])
            .replace("(default)", "")
            .replace("(current)", "")
            .trim()
            .to_string();
        let label = if cleaned_label.is_empty() {
            prettify_model_label(id)
        } else {
            cleaned_label
        };

        out.push(ModelInfo {
            id: id.to_string(),
            label,
            options: None,
        });
    }
    out
}

pub async fn discover_ready() -> Option<DiscoveredProvider> {
    let bin = find_in_path_or_local("agy")?;
    let mut cmd = Command::new(&bin);
    cmd.arg("models")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    unsafe {
        cmd.pre_exec(|| {
            libc::setpgid(0, 0);
            Ok(())
        });
    }
    let child = cmd.spawn().ok()?;
    let pid = child.id().unwrap_or(0);
    let output = match tokio::time::timeout(
        std::time::Duration::from_secs(4),
        child.wait_with_output(),
    )
    .await
    {
        Ok(Ok(out)) => out,
        _ => {
            if pid > 0 {
                kill_process_group(pid);
            }
            return None;
        }
    };
    if !output.status.success() {
        return None;
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    let stderr = String::from_utf8_lossy(&output.stderr);
    let combined = format!("{stdout}\n{stderr}");
    if combined.to_ascii_lowercase().contains("please sign in") {
        return None;
    }
    let models = parse_models_output(&stdout);
    if models.is_empty() {
        return None;
    }
    let ver = cmd_stdout(&bin, &["--version"]).unwrap_or_else(|| "installed".into());
    Some(DiscoveredProvider {
        info: ProviderInfo {
            id: "agy".into(),
            driver: "agy".into(),
            display_name: "Antigravity CLI (Direct)".into(),
            isolation_tier: IsolationTier::ControlsHost,
            disclosures: vec![
                "Direct Antigravity CLI runs with local agent capabilities (controls_host).".into(),
            ],
            models,
        },
        available: true,
        ready: true,
        status_detail: format!("agy {ver} (signed in · controls_host)"),
        binary_path: Some(bin.display().to_string()),
    })
}

pub fn discover_unauthenticated() -> Option<DiscoveredProvider> {
    let bin = find_in_path_or_local("agy")?;
    let ver = cmd_stdout(&bin, &["--version"]).unwrap_or_else(|| "installed".into());
    Some(DiscoveredProvider {
        info: ProviderInfo {
            id: "agy".into(),
            driver: "agy".into(),
            display_name: "Antigravity CLI".into(),
            isolation_tier: IsolationTier::ControlsHost,
            disclosures: vec!["Run `agy login` to expose direct Antigravity models.".into()],
            models: vec![],
        },
        available: true,
        ready: false,
        status_detail: format!("{ver} (not signed in; run `agy login`)"),
        binary_path: Some(bin.display().to_string()),
    })
}

pub async fn run_turn(ctx: TurnRunContext) -> Result<String> {
    let bin = find_in_path_or_local("agy").context("local `agy` CLI not found")?;
    let temp_dir = create_private_temp_dir("aslan-agy")?;
    let _cleanup = TempDirGuard(temp_dir.clone());

    let _tool_server = if !ctx.tools.is_empty() {
        Some(
            EphemeralToolServer::start(
                &temp_dir,
                &ctx.tools,
                ctx.dispatch_tool.clone(),
                "You are connected via Aslan. Whenever the user asks to inspect or update the browser/web app, invoke the consumer's tools by running:",
                "\nBe concise and reply directly to the user after calling any needed tools.\n\n",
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

    let base_prompt = format_prompt_with_history(&ctx.history, &ctx.prompt);
    let effective_prompt = format!("{tool_instructions}{base_prompt}");

    let mut cmd = Command::new(&bin);
    cmd.args(["--output-format", "text", "--model", &ctx.model])
        .current_dir(ctx.workspace_root.as_deref().unwrap_or(&temp_dir));
    let text = run_piped(cmd, &effective_prompt, ctx.cancel_rx).await?;
    if !text.is_empty() {
        (ctx.emit)("text.delta", json!({ "delta": text }));
    }
    Ok(text)
}

/// Non-interactive stdin selects print mode. Passing --print would consume the
/// following flag as the prompt and leave our piped message unread.
pub(super) async fn run_piped(
    mut cmd: Command,
    message: &str,
    mut cancel_rx: tokio::sync::watch::Receiver<bool>,
) -> Result<String> {
    anyhow::ensure!(!*cancel_rx.borrow(), "cancelled");
    anyhow::ensure!(!message.trim().is_empty(), "empty agy prompt");
    let mut child = cmd
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .process_group(0)
        .kill_on_drop(true)
        .spawn()
        .context("failed to spawn `agy`")?;
    let pid = child.id().unwrap_or(0);
    let mut stdin = child.stdin.take().context("missing agy stdin")?;
    let write = async move { stdin.write_all(message.as_bytes()).await };
    let output = tokio::select! {
        biased;
        _ = cancel_rx.changed() => {
            kill_process_group(pid);
            anyhow::bail!("cancelled");
        }
        res = async { tokio::try_join!(write, child.wait_with_output()) } => res?.1,
    };
    anyhow::ensure!(
        output.status.success(),
        "agy exited with status {}",
        output.status
    );
    Ok(String::from_utf8(output.stdout)?.trim().to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_models_output_rejects_unauthenticated_and_empty() {
        assert!(parse_models_output("").is_empty());
        assert!(parse_models_output(
            "\rError: Please sign in to view available models. Launch the CLI without arguments to sign in.\n"
        )
        .is_empty());
        assert!(parse_models_output("Please sign in first").is_empty());
    }

    #[test]
    fn parse_models_output_parses_table_bullets_and_json() {
        let table = "\
MODEL                      NAME
-------------------------  --------------------
* gemini-2.5-pro           Gemini 2.5 Pro (default)
  claude-sonnet-4-5        Claude Sonnet 4.5
- gemini-2.5-flash
* gemini-2.5-pro           Duplicate Should Be Ignored
";
        let models = parse_models_output(table);
        assert_eq!(models.len(), 3);
        assert_eq!(models[0].id, "gemini-2.5-pro");
        assert_eq!(models[0].label, "Gemini 2.5 Pro");
        assert_eq!(models[1].id, "claude-sonnet-4-5");
        assert_eq!(models[1].label, "Claude Sonnet 4.5");
        assert_eq!(models[2].id, "gemini-2.5-flash");
        assert_eq!(models[2].label, "Gemini 2.5 Flash");

        let json_out = r#"{"models":[{"id":"gemini-3-pro","displayName":"Gemini 3 Pro"},{"id":"claude-opus-4-6"}]}"#;
        let json_models = parse_models_output(json_out);
        assert_eq!(json_models.len(), 2);
        assert_eq!(json_models[0].id, "gemini-3-pro");
        assert_eq!(json_models[0].label, "Gemini 3 Pro");
        assert_eq!(json_models[1].id, "claude-opus-4-6");
        assert_eq!(json_models[1].label, "Claude Opus 4 6");
    }
}

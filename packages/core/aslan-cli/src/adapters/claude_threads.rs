//! Claude Code stores top-level sessions under projects/<encoded cwd>/<uuid>.jsonl.
//! Nested agent transcripts and history.jsonl entries are not resumable sessions.

use super::find_in_path_or_local;
use crate::platform::kill_process_group;
use anyhow::{ensure, Context, Result};
use aslan_protocol::{ExistingThreadInfo, IsolationTier};
use serde_json::Value;
use std::collections::HashMap;
use std::fs::{self, File};
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use tokio::{io::AsyncWriteExt, process::Command, sync::watch};

fn projects() -> Option<PathBuf> {
    std::env::var_os("CLAUDE_CONFIG_DIR")
        .filter(|p| !p.is_empty())
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(|p| PathBuf::from(p).join(".claude")))
        .map(|p| p.join("projects"))
}

fn session(path: &Path, id: &str) -> Option<ExistingThreadInfo> {
    // Avoid reading gigabytes of tool results when opening the permissions panel.
    const WINDOW: u64 = 128 * 1024;
    let mut file = File::open(path).ok()?;
    let len = file.metadata().ok()?.len();
    let mut bytes = Vec::new();

    if len <= 2 * WINDOW {
        file.take(2 * WINDOW).read_to_end(&mut bytes).ok()?;
    } else {
        file.by_ref().take(WINDOW).read_to_end(&mut bytes).ok()?;
        file.seek(SeekFrom::End(-(WINDOW as i64))).ok()?;
        bytes.push(b'\n');
        file.take(WINDOW).read_to_end(&mut bytes).ok()?;
    }
    let mut cwd = None;
    let mut title = None;
    let mut model = String::new();
    let mut updated_at = String::new();
    for line in bytes.split(|b| *b == b'\n') {
        let Ok(row) = serde_json::from_slice::<Value>(line) else {
            continue;
        };
        if row["sessionId"] != id || row["isSidechain"] == true {
            continue;
        }
        match row["type"].as_str().unwrap_or_default() {
            "custom-title" => {
                if let Some(t) = row["customTitle"].as_str() {
                    title = Some(t.to_owned());
                }
            }
            "user" | "assistant" => {
                if cwd.is_none() {
                    cwd = row["cwd"].as_str().map(PathBuf::from);
                }
                if let Some(t) = row["timestamp"].as_str() {
                    updated_at = t.to_owned();
                }
                if row["type"] == "assistant" {
                    if let Some(m) = row["message"]["model"]
                        .as_str()
                        .filter(|m| !m.starts_with('<'))
                    {
                        model = m.to_owned();
                    }
                } else if title.is_none() && row["isMeta"] != true {
                    let content = &row["message"]["content"];
                    let text = content
                        .as_str()
                        .or_else(|| content.as_array()?.iter().find_map(|c| c["text"].as_str()));
                    title = text
                        .map(str::trim)
                        .filter(|t| !t.is_empty() && !t.starts_with('<'))
                        .map(str::to_owned);
                }
            }
            _ => {}
        }
    }
    let cwd = cwd.filter(|p| p.is_absolute() && p.is_dir())?;
    Some(ExistingThreadInfo {
        id: format!("claude:{id}"),
        provider_id: "claude".into(),
        title: title
            .unwrap_or_else(|| format!("Claude {}", &id[..8]))
            .chars()
            .take(100)
            .collect(),
        model,
        project_title: cwd
            .file_name()
            .unwrap_or_default()
            .to_string_lossy()
            .into_owned(),
        workspace_root: cwd.to_str()?.to_owned(),
        status: String::new(),
        updated_at,
        isolation_tier: IsolationTier::ControlsHost,
    })
}

fn scan(root: &Path, only: Option<&[String]>) -> Vec<ExistingThreadInfo> {
    let mut found = HashMap::new();
    for project in fs::read_dir(root).into_iter().flatten().flatten() {
        if !project.file_type().is_ok_and(|t| t.is_dir()) {
            continue;
        }
        for file in fs::read_dir(project.path()).into_iter().flatten().flatten() {
            let path = file.path();
            let Some(id) = path
                .file_name()
                .and_then(|p| p.to_str())
                .and_then(|s| s.strip_suffix(".jsonl"))
            else {
                continue;
            };
            if only.is_some_and(|wanted| !wanted.iter().any(|v| v == id))
                || !uuid::Uuid::parse_str(id).is_ok_and(|uuid| uuid.to_string() == id)
                || !file.file_type().is_ok_and(|t| t.is_file())
            {
                continue;
            }
            // A copied transcript in a second project is ambiguous. Never guess.
            found
                .entry(id.to_owned())
                .and_modify(|v| *v = None)
                .or_insert_with(|| session(&path, id));
        }
    }
    let mut out: Vec<_> = found.into_values().flatten().collect();
    out.sort_by(|a, b| b.updated_at.cmp(&a.updated_at).then(a.id.cmp(&b.id)));
    out
}

pub async fn list_existing_threads(allowed: Option<&[String]>) -> Vec<ExistingThreadInfo> {
    let ids = allowed.map(|ids| {
        ids.iter()
            .filter_map(|id| id.strip_prefix("claude:").map(str::to_owned))
            .collect::<Vec<_>>()
    });
    tokio::task::spawn_blocking(move || {
        find_in_path_or_local("claude")?;
        Some(scan(&projects()?, ids.as_deref()))
    })
    .await
    .ok()
    .flatten()
    .unwrap_or_default()
}

fn reply(bytes: &[u8], id: &str) -> Result<String> {
    let result: Value = serde_json::from_slice(bytes)?;
    ensure!(
        result["session_id"] == id && result["type"] == "result" && result["is_error"] == false,
        "Claude did not resume the selected session"
    );
    Ok(result["result"]
        .as_str()
        .context("Missing Claude result")?
        .to_owned())
}

pub async fn send_to_existing_thread(
    thread_id: &str,
    message: &str,
    mut cancel_rx: watch::Receiver<bool>,
) -> Result<String> {
    ensure!(!*cancel_rx.borrow(), "cancelled");
    let id = thread_id
        .strip_prefix("claude:")
        .context("Invalid Claude thread")?;
    let wanted = id.to_owned();
    let thread = tokio::task::spawn_blocking(move || scan(&projects()?, Some(&[wanted])).pop())
        .await?
        .context("Claude session unavailable or ambiguous")?;
    let bin = find_in_path_or_local("claude").context("Claude CLI not found")?;
    ensure!(!*cancel_rx.borrow(), "cancelled");
    let mut child = Command::new(bin)
        .args([
            "--print",
            "--resume",
            id,
            "--output-format",
            "json",
            "--restricted",
            "--tools",
            "",
            "--strict-mcp-config",
            "--permission-prompts",
            "none",
            "--disable-slash-commands",
        ])
        .current_dir(thread.workspace_root)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .process_group(0)
        .kill_on_drop(true)
        .spawn()?;
    let pid = child.id();
    tokio::select! {
        _ = cancel_rx.wait_for(|cancel| *cancel) => {
            if let Some(pid) = pid { kill_process_group(pid); }
            anyhow::bail!("cancelled")
        }
        output = async {
            let mut stdin = child.stdin.take().context("Missing Claude stdin")?;
            stdin.write_all(message.as_bytes()).await?;
            drop(stdin);
            child.wait_with_output().await.map_err(anyhow::Error::from)
        } => {
            let output = output?;
            ensure!(output.status.success(), "Claude resume failed ({})", output.status);
            reply(&output.stdout, id)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::adapters::TempDirGuard;
    use crate::platform::create_private_temp_dir;
    use serde_json::json;

    #[test]
    fn only_exact_top_level_sessions_are_resumable() -> Result<()> {
        let root = TempDirGuard(create_private_temp_dir("claude-test")?);
        let project = root.0.join("project");
        fs::create_dir_all(project.join("subagents"))?;
        let id = uuid::Uuid::new_v4().to_string();
        let path = project.join(format!("{id}.jsonl"));
        let mut row = json!({"type":"user", "sessionId":id, "cwd":root.0, "message":{"content":[{"type":"text","text":"First prompt"}]}});
        fs::write(&path, format!("invalid\n{row}\n"))?;
        assert_eq!(scan(&root.0, None)[0].title, "First prompt");
        let assistant = json!({"type":"assistant","sessionId":id,"message":{"model":"claude-opus"},"timestamp":"2026-01-01T00:00:00Z"});
        let title = json!({"type":"custom-title","sessionId":id,"customTitle":"Chosen title"});
        fs::write(
            &path,
            format!("{row}\n{}\n{assistant}\n{title}\n{{", "x".repeat(300_000)),
        )?;
        let found = scan(&root.0, Some(std::slice::from_ref(&id)));
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].id, format!("claude:{id}"));
        assert_eq!(found[0].title, "Chosen title");
        assert_eq!(found[0].model, "claude-opus");
        assert_eq!(found[0].workspace_root, root.0.to_str().unwrap());
        assert!(scan(&root.0, Some(&["../project".to_owned()])).is_empty());
        let copy = root.0.join("copy");
        fs::create_dir(&copy)?;
        let duplicate = copy.join(path.file_name().unwrap());
        fs::copy(&path, &duplicate)?;
        assert!(scan(&root.0, None).is_empty());
        fs::remove_file(duplicate)?;
        fs::rename(
            &path,
            project.join("subagents").join(path.file_name().unwrap()),
        )?;
        assert!(scan(&root.0, None).is_empty());
        row["isSidechain"] = json!(true);
        fs::write(&path, row.to_string())?;
        assert!(scan(&root.0, None).is_empty());
        row["isSidechain"] = json!(false);
        row["sessionId"] = json!(uuid::Uuid::new_v4().to_string());
        fs::write(&path, row.to_string())?;
        assert!(scan(&root.0, None).is_empty());
        Ok(())
    }

    #[test]
    fn mismatched_or_failed_results_never_return_text() {
        let mut result =
            json!({"type":"result","session_id":"chosen","is_error":false,"result":"hello"});
        assert_eq!(
            reply(result.to_string().as_bytes(), "chosen").unwrap(),
            "hello"
        );
        assert!(reply(result.to_string().as_bytes(), "different").is_err());
        result["is_error"] = json!(true);
        assert!(reply(result.to_string().as_bytes(), "chosen").is_err());
    }
}

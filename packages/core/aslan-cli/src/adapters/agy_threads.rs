//! Native Antigravity conversations. The CLI owns the on-disk format and
//! resolves the exact UUID. Never use --continue, even if rediscovery fails.

use super::{
    agy::run_piped, command_for_bin, configure_background_command, find_in_path_or_local,
    TempDirGuard,
};
use crate::platform::create_private_temp_dir;
use anyhow::{ensure, Context, Result};
use aslan_protocol::{ExistingThreadInfo, IsolationTier};
use std::{collections::HashSet, path::Path, process::Stdio, time::Duration};
use tokio::{sync::watch, time::timeout};
use uuid::Uuid;

fn parse_list(listing: &str) -> Vec<ExistingThreadInfo> {
    let mut seen = HashSet::new();
    listing
        .lines()
        .filter_map(|line| {
            // agy conversations list: ID  SIZE  MODIFIED  STATUS  TITLE
            let mut fields = line.split_whitespace();
            let id = fields.next()?;
            let uuid = Uuid::try_parse(id).ok()?;
            if uuid.to_string() != id || uuid.is_nil() {
                return None;
            }
            fields.next()?.parse::<f64>().ok()?;
            fields.next()?; // size unit
            let date = fields.next()?;
            let time = fields.next()?;
            let status = fields.next()?;
            if date.len() != 10 || time.len() != 5 || !seen.insert(uuid) {
                return None;
            }
            let title = fields.collect::<Vec<_>>().join(" ");
            Some(ExistingThreadInfo {
                id: format!("agy:{id}"),
                provider_id: "agy".into(),
                title: if title.is_empty() || title == "(untitled)" {
                    format!("Antigravity · {}", &id[..8])
                } else {
                    title
                },
                model: String::new(),
                project_title: String::new(),
                workspace_root: String::new(),
                status: status.into(),
                updated_at: format!("{date} {time}"),
                isolation_tier: IsolationTier::ControlsHost,
            })
        })
        .collect()
}

async fn list(bin: &Path) -> Result<Vec<ExistingThreadInfo>> {
    let mut cmd = command_for_bin(bin);
    cmd.args(["conversations", "list", "--sort", "age", "--limit", "0"])
        .stdin(Stdio::null())
        .kill_on_drop(true);
    configure_background_command(&mut cmd);
    let output = timeout(Duration::from_secs(5), cmd.output()).await??;
    ensure!(output.status.success(), "agy conversation discovery failed");
    Ok(parse_list(&String::from_utf8(output.stdout)?))
}

pub async fn list_existing_threads() -> Vec<ExistingThreadInfo> {
    let Some(bin) = find_in_path_or_local("agy") else {
        return vec![];
    };
    list(&bin).await.unwrap_or_default()
}

pub async fn send_to_existing_thread(
    thread_id: &str,
    message: &str,
    cancel_rx: watch::Receiver<bool>,
) -> Result<String> {
    let bin = find_in_path_or_local("agy").context("local `agy` CLI not found")?;
    resume(&bin, thread_id, message, cancel_rx).await
}

async fn resume(
    bin: &Path,
    thread_id: &str,
    message: &str,
    mut cancel_rx: watch::Receiver<bool>,
) -> Result<String> {
    let id = thread_id
        .strip_prefix("agy:")
        .context("invalid agy thread")?;
    ensure!(!*cancel_rx.borrow(), "cancelled");
    let threads = tokio::select! {
        _ = cancel_rx.changed() => anyhow::bail!("cancelled"),
        result = list(bin) => result?,
    };
    ensure!(
        threads.iter().any(|t| t.id == thread_id),
        "agy conversation no longer available"
    );
    let temp = TempDirGuard(create_private_temp_dir("aslan-agy")?);
    let mut cmd = command_for_bin(bin);
    cmd.current_dir(&temp.0).args([
        "--conversation",
        id,
        "--output-format",
        "json",
        "--disable-slash-commands",
    ]);
    let text = run_piped(cmd, message, cancel_rx).await?;
    let result: serde_json::Value = serde_json::from_str(&text)?;
    ensure!(
        result["conversation_id"] == id,
        "agy returned a different conversation"
    );
    ensure!(
        result["status"] != "ERROR" && result["error"].as_str().unwrap_or_default().is_empty(),
        "agy conversation failed"
    );
    Ok(result["response"]
        .as_str()
        .context("missing agy response")?
        .to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    #[cfg(unix)]
    use std::os::unix::fs::PermissionsExt;
    const ID: &str = "11111111-aaaa-4444-bbbb-000000000000";

    #[test]
    fn reads_native_table() {
        let rows = parse_list(&format!("Saved conversations: 2 (total 1.2 MB)\n\nID    SIZE    MODIFIED          STATUS  TITLE\n{id}  1.2 MB  2026-12-31 18:08  idle    A title with spaces\n{id}  38 B  2026-12-31 18:08  idle    duplicate\n--continue  38 B  2026-12-31 18:08  idle    invalid\n", id=ID));
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].id, format!("agy:{ID}"));
        assert_eq!(rows[0].title, "A title with spaces");
        assert_eq!(rows[0].status, "idle");
        assert_eq!(rows[0].provider_id, "agy");
        assert_eq!(rows[0].isolation_tier, IsolationTier::ControlsHost);
        assert!(parse_list("No saved conversations found.").is_empty());
    }

    #[tokio::test]
    async fn rediscovers_and_resumes_only_exact_native_conversation() {
        let temp = TempDirGuard(create_private_temp_dir("agy-fixture").unwrap());
        #[cfg(unix)]
        let bin = {
            let bin = temp.0.join("agy");
            fs::write(
                &bin,
                format!(
                    r#"#!/bin/sh
set -eu
if [ "$*" = 'conversations list --sort age --limit 0' ]; then
    echo '{ID}  38 B  2026-12-31 18:08  idle    (untitled)'
    exit 0
fi
echo attempted >> "$0.attempts"
[ "$*" = '--conversation {ID} --output-format json --disable-slash-commands' ]
case "$(cat)" in
    'test --continue') echo '{{"conversation_id":"{ID}","status":"SUCCESS","response":"hello"}}' ;;
    mismatch) echo '{{"conversation_id":"other","response":"wrong"}}' ;;
    *) exit 1 ;;
esac
"#
                ),
            )
            .unwrap();
            fs::set_permissions(&bin, fs::Permissions::from_mode(0o700)).unwrap();
            bin
        };
        #[cfg(windows)]
        let bin = {
            let bin = temp.0.join("agy.cmd");
            fs::write(
                &bin,
                format!(
                    "@echo off\r\n\
if \"%*\"==\"conversations list --sort age --limit 0\" (\r\n\
  echo {ID}  38 B  2026-12-31 18:08  idle    ^(untitled^)\r\n\
  exit /b 0\r\n\
)\r\n\
echo attempted>>\"%~dpn0.attempts\"\r\n\
if not \"%*\"==\"--conversation {ID} --output-format json --disable-slash-commands\" exit /b 1\r\n\
set \"LINE=\"\r\n\
set /p \"LINE=\"\r\n\
if \"%LINE%\"==\"test --continue\" (\r\n\
  echo {{\"conversation_id\":\"{ID}\",\"status\":\"SUCCESS\",\"response\":\"hello\"}}\r\n\
  exit /b 0\r\n\
)\r\n\
if \"%LINE%\"==\"mismatch\" (\r\n\
  echo {{\"conversation_id\":\"other\",\"response\":\"wrong\"}}\r\n\
  exit /b 0\r\n\
)\r\n\
exit /b 1\r\n"
                ),
            )
            .unwrap();
            bin
        };
        let (_tx, rx) = watch::channel(false);
        let key = format!("agy:{ID}");
        for missing in [
            "agy:--continue",
            "agy:21111111-aaaa-4444-bbbb-000000000000",
            "t3:other",
        ] {
            assert!(resume(&bin, missing, "test", rx.clone()).await.is_err());
        }
        assert!(!bin.with_extension("attempts").exists());
        assert_eq!(
            resume(&bin, &key, "test --continue", rx.clone())
                .await
                .unwrap(),
            "hello"
        );
        assert!(resume(&bin, &key, "mismatch", rx.clone()).await.is_err());
        assert!(resume(&bin, &key, "fail", rx).await.is_err());
        assert_eq!(
            fs::read_to_string(bin.with_extension("attempts"))
                .unwrap()
                .lines()
                .count(),
            3
        );
    }
}

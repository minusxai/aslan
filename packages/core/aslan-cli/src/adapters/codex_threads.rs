//! Native, persistent Codex threads. Only thread/start supports isolatedDynamicTools,
//! so a resumed session always requires a separate host-level thread grant.
use super::{codex, command_for_bin, configure_background_command, write_jsonl, TempDirGuard};
use crate::platform::create_private_temp_dir;
use anyhow::{bail, ensure, Context, Result};
use aslan_protocol::{ExistingThreadInfo, IsolationTier};
use serde_json::{json, Value};
use std::{collections::HashSet, path::Path, process::Stdio, time::Duration};
use tokio::{
    io::{AsyncBufRead, AsyncBufReadExt, AsyncWrite, BufReader, Lines},
    sync::watch,
    time::timeout,
};

const SETUP: Duration = Duration::from_secs(20);

fn canonical(id: &str) -> bool {
    uuid::Uuid::parse_str(id).is_ok_and(|u| u.to_string() == id)
}

fn timestamp(seconds: i64) -> String {
    // Pure-Rust UTC ISO-8601 conversion (Howard Hinnant's civil-from-days algorithm).
    let days = seconds.div_euclid(86_400);
    let secs_of_day = seconds.rem_euclid(86_400);
    let hour = secs_of_day / 3_600;
    let minute = (secs_of_day % 3_600) / 60;
    let second = secs_of_day % 60;

    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if month <= 2 { y + 1 } else { y };
    if !(0..=9999).contains(&year) {
        return String::new();
    }
    format!("{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}Z")
}

fn metadata(t: &Value) -> Option<ExistingThreadInfo> {
    let id = t["id"].as_str()?;
    if !canonical(id)
        || t["ephemeral"] != false
        || !matches!(
            t["source"].as_str()?,
            "cli" | "vscode" | "appServer" | "exec"
        )
    {
        return None;
    }
    let cwd = t["cwd"].as_str().unwrap_or_default();
    let title = ["name", "preview"]
        .iter()
        .filter_map(|key| t[key].as_str())
        .map(str::trim)
        .find(|s| !s.is_empty())
        .unwrap_or("Codex thread");
    Some(ExistingThreadInfo {
        id: format!("codex:{id}"),
        provider_id: "codex".into(),
        title: title.lines().next()?.chars().take(120).collect(),
        model: t["model"].as_str().unwrap_or_default().into(),
        project_title: Path::new(cwd)
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or_default()
            .into(),
        workspace_root: cwd.into(),
        status: t["status"]["type"].as_str().unwrap_or_default().into(),
        updated_at: t["updatedAt"].as_i64().map(timestamp).unwrap_or_default(),
        isolation_tier: IsolationTier::ControlsHost,
    })
}

struct Client<R, W> {
    lines: Lines<R>,
    stdin: W,
    seq: u64,
}

impl<R: AsyncBufRead + Unpin, W: AsyncWrite + Unpin> Client<R, W> {
    async fn next(&mut self) -> Result<Value> {
        let line = self
            .lines
            .next_line()
            .await?
            .context("Codex app-server closed")?;
        let msg: Value = serde_json::from_str(&line)?;
        // Never approve host actions or forward requests from inherited tools.
        ensure!(
            msg.get("method").is_none() || msg.get("id").is_none(),
            "Codex requested interactive approval or a tool"
        );
        Ok(msg)
    }

    async fn request(&mut self, method: &str, params: Value) -> Result<Value> {
        self.seq += 1;
        write_jsonl(
            &mut self.stdin,
            &json!({"jsonrpc":"2.0","id":self.seq,"method":method,"params":params}),
        )
        .await?;
        loop {
            let mut m = self.next().await?;
            if m["id"] == self.seq {
                ensure!(
                    m["error"].is_null() && m["result"].is_object(),
                    "Codex {method} failed"
                );
                return Ok(m["result"].take());
            }
        }
    }

    async fn list(&mut self, target: Option<&[&str]>) -> Result<Vec<ExistingThreadInfo>> {
        self.request(
            "initialize",
            json!({
                "clientInfo":{"name":"aslan","version":env!("CARGO_PKG_VERSION")},
                "capabilities":{"experimentalApi":true}
            }),
        )
        .await?;
        write_jsonl(
            &mut self.stdin,
            &json!({"method":"initialized","params":{}}),
        )
        .await?;
        let mut threads = Vec::new();
        let mut seen = HashSet::new();
        let mut cursor = Value::Null;
        loop {
            let page = self
                .request(
                    "thread/list",
                    json!({
                        "currentAccountOnly":true,"archived":false,"cursor":cursor,"limit":100,
                        "sourceKinds":["cli","vscode","appServer","exec"],"modelProviders":[],
                        "includedThreadIds":target
                    }),
                )
                .await?;
            for t in page["data"]
                .as_array()
                .context("Invalid Codex thread list")?
            {
                if let Some(info) = metadata(t) {
                    if target
                        .is_some_and(|ids| !ids.contains(&t["id"].as_str().unwrap_or_default()))
                    {
                        continue;
                    }
                    if seen.insert(info.id.clone()) {
                        threads.push(info);
                    }
                }
            }
            if page["nextCursor"].is_null() || target.is_some_and(|ids| threads.len() == ids.len())
            {
                break;
            }
            ensure!(
                page["nextCursor"].is_string() && page["nextCursor"] != cursor,
                "Invalid Codex cursor"
            );
            cursor = page["nextCursor"].clone();
        }
        Ok(threads)
    }

    async fn resume(&mut self, id: &str, message: &str) -> Result<String> {
        let turn = timeout(SETUP, async {
            ensure!(
                !self.list(Some(&[id])).await?.is_empty(),
                "Codex thread unavailable"
            );
            let r = self.request("thread/resume",json!({
                "threadId":id,"excludeTurns":true,"approvalPolicy":"never","sandbox":"read-only"
            })).await?;
            ensure!(
                r["thread"]["id"] == id
                    && r["sandbox"]["type"] == "readOnly"
                    && r["sandbox"]["networkAccess"] == false
                    && r["approvalPolicy"] == "never",
                "Codex did not resume the requested thread with the required restrictions"
            );
            let started = self
                .request(
                    "turn/start",
                    json!({
                        "threadId":id,"environments":[],"input":[{"type":"text","text":message}]
                    }),
                )
                .await?;
            Ok::<_, anyhow::Error>(
                started["turn"]["id"]
                    .as_str()
                    .context("Missing Codex turn ID")?
                    .to_owned(),
            )
        })
        .await??;
        let mut replies = Vec::new();
        loop {
            let m = self.next().await?;
            let p = &m["params"];
            if p["threadId"] != id {
                continue;
            }
            match m["method"].as_str() {
                Some("item/completed")
                    if p["turnId"] == turn && p["item"]["type"] == "agentMessage" =>
                {
                    if let Some(text) = p["item"]["text"].as_str() {
                        replies.push(text.to_owned());
                    }
                }
                Some("turn/completed") if p["turn"]["id"] == turn => {
                    ensure!(
                        p["turn"]["status"] == "completed",
                        "Codex turn did not complete"
                    );
                    ensure!(!replies.is_empty(), "Codex returned no assistant message");
                    return Ok(replies.join("\n"));
                }
                _ => {}
            }
        }
    }
}

struct Server {
    child: tokio::process::Child,
    _dir: TempDirGuard,
}

impl Drop for Server {
    fn drop(&mut self) {
        // Cover cancellation, timeout and early protocol errors, including descendants.
        if let Some(pid) = self.child.id() {
            #[cfg(unix)]
            unsafe {
                libc::kill(-(pid as libc::pid_t), libc::SIGKILL);
            }
            #[cfg(not(unix))]
            crate::platform::kill_process_group(pid);
        }
    }
}

fn connect() -> Result<(
    Server,
    Client<BufReader<tokio::process::ChildStdout>, tokio::process::ChildStdin>,
)> {
    let bin = codex::executable().context("Codex not installed")?;
    let dir = TempDirGuard(create_private_temp_dir("aslan-codex")?);
    let mut cmd = command_for_bin(&bin);
    cmd.arg("app-server")
        .current_dir(&dir.0)
        .kill_on_drop(true)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    configure_background_command(&mut cmd);
    let mut child = cmd.spawn()?;
    let lines = BufReader::new(child.stdout.take().context("Missing Codex stdout")?).lines();
    let stdin = child.stdin.take().context("Missing Codex stdin")?;
    Ok((
        Server { child, _dir: dir },
        Client {
            lines,
            stdin,
            seq: 0,
        },
    ))
}

pub async fn list_existing_threads(allowed: Option<&[String]>) -> Vec<ExistingThreadInfo> {
    let ids = allowed.map(|ids| {
        ids.iter()
            .filter_map(|id| id.strip_prefix("codex:"))
            .collect::<Vec<_>>()
    });
    let Ok((_server, mut client)) = connect() else {
        return Vec::new();
    };
    timeout(SETUP, client.list(ids.as_deref()))
        .await
        .ok()
        .and_then(Result::ok)
        .unwrap_or_default()
}

pub async fn send_to_existing_thread(
    thread_id: &str,
    message: &str,
    mut cancel_rx: watch::Receiver<bool>,
) -> Result<String> {
    let id = thread_id
        .strip_prefix("codex:")
        .filter(|id| canonical(id))
        .context("Invalid Codex thread ID")?;
    let (_server, mut client) = connect()?;
    tokio::select! {
        biased;
        _ = cancel_rx.wait_for(|cancelled| *cancelled) => bail!("cancelled"),
        result = client.resume(id,message) => result,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    const ID: &str = "019abcde-0000-7000-8000-000000000000";
    fn client(events: Vec<Value>) -> Client<std::io::Cursor<Vec<u8>>, Vec<u8>> {
        let mut raw = Vec::new();
        for e in events {
            serde_json::to_writer(&mut raw, &e).unwrap();
            raw.push(b'\n');
        }
        Client {
            lines: std::io::Cursor::new(raw).lines(),
            stdin: Vec::new(),
            seq: 0,
        }
    }
    fn setup() -> Vec<Value> {
        vec![
            json!({"id":1,"result":{}}),
            json!({"id":2,"result":{"data":[{"source":"cli","ephemeral":false,"id":ID,"preview":"example\nsecond line","updatedAt":1}]}}),
            json!({"id":3,"result":{"thread":{"id":ID},"sandbox":{"type":"readOnly","networkAccess":false},"approvalPolicy":"never"}}),
            json!({"id":4,"result":{"turn":{"id":"new"}}}),
        ]
    }
    #[test]
    fn formats_utc_timestamps_across_leap_and_epoch_boundaries() {
        assert_eq!(timestamp(0), "1970-01-01T00:00:00Z");
        assert_eq!(timestamp(1), "1970-01-01T00:00:01Z");
        assert_eq!(timestamp(-1), "1969-12-31T23:59:59Z");
        assert_eq!(timestamp(1_709_164_800), "2024-02-29T00:00:00Z");
        assert_eq!(timestamp(1_767_225_599), "2025-12-31T23:59:59Z");
    }

    #[tokio::test]
    async fn lists_pages_without_subagents_or_transient_threads() {
        let mut events = setup();
        let mut page = events[1]["result"].clone();
        page["nextCursor"] = json!("more");
        page["data"][0]["ephemeral"] = json!(true);
        events.insert(1, json!({"id":2,"result":page}));
        events[2]["id"] = json!(3);
        let mut c = client(events);
        let threads = c.list(None).await.unwrap();
        assert_eq!(threads.len(), 1);
        assert_eq!(threads[0].id, format!("codex:{ID}"));
        assert_eq!(threads[0].title, "example");
        assert_eq!(threads[0].updated_at, "1970-01-01T00:00:01Z");
        assert_eq!(threads[0].isolation_tier, IsolationTier::ControlsHost);
        assert!(metadata(&json!({"id":ID,"source":"subAgent","ephemeral":false})).is_none());
        assert!(!canonical("../rollout"));
    }
    #[tokio::test]
    async fn fails_closed_before_sending_message() {
        for (path, value) in [
            ("/1/result/data", json!([])),
            ("/2/result/thread/id", json!("different")),
            ("/2/result/sandbox/type", json!("dangerFullAccess")),
            ("/2", json!({"id":3,"method":"item/tool/call","params":{}})),
        ] {
            let mut events = Value::Array(setup());
            *events.pointer_mut(path).unwrap() = value;
            let mut c = client(events.as_array().unwrap().clone());
            assert!(c.resume(ID, "secret").await.is_err());
            let requests = String::from_utf8(c.stdin).unwrap();
            assert!(!requests.contains("secret") && !requests.contains("thread/start"));
        }
    }
    #[tokio::test]
    async fn resumes_exact_session_and_returns_only_its_new_reply() {
        let mut events = setup();
        for (id, turn, text) in [
            ("other", "new", "unrelated"),
            (ID, "old", "older"),
            (ID, "new", "answer"),
        ] {
            events.push(json!({"method":"item/completed","params":{"threadId":id,"turnId":turn,"item":{"type":"agentMessage","text":text}}}));
        }
        events.push(json!({"method":"turn/completed","params":{"threadId":ID,"turn":{"id":"new","status":"completed"}}}));
        let mut c = client(events);
        assert_eq!(c.resume(ID, "question").await.unwrap(), "answer");
        let requests: Vec<Value> = String::from_utf8(c.stdin)
            .unwrap()
            .lines()
            .map(|l| serde_json::from_str(l).unwrap())
            .collect();
        assert_eq!(requests[3]["method"], "thread/resume");
        assert_eq!(requests[3]["params"]["threadId"], ID);
        assert_eq!(requests[4]["params"]["threadId"], ID);
        assert_eq!(requests[4]["params"]["environments"], json!([]));
    }
}

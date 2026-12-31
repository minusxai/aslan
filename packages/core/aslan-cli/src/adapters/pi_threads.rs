//! Pi's persisted JSONL sessions. Only a verified, already-loaded RPC session
//! receives a prompt. Pi can create an empty session for a missing path.
use super::{
    command_for_bin, configure_background_command, find_in_path_or_local, normalize_path,
    user_home_dir, TempDirGuard,
};
use crate::platform::create_private_temp_dir;
use anyhow::{ensure, Context, Result};
use aslan_protocol::{ExistingThreadInfo, IsolationTier};
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    env, fs,
    io::{Read, Seek, SeekFrom},
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt},
    process::Command,
    sync::watch,
    time::timeout,
};

struct Session {
    path: PathBuf,
    info: ExistingThreadInfo,
}

fn session_dir() -> Option<PathBuf> {
    let home = user_home_dir()?;
    let expand = |path: PathBuf| match path.strip_prefix("~") {
        Ok(rest) => home.join(rest),
        Err(_) => path,
    };
    let configured = |key| {
        env::var_os(key)
            .filter(|s| !s.is_empty())
            .map(PathBuf::from)
            .map(expand)
    };
    if let Some(dir) = configured("PI_CODING_AGENT_SESSION_DIR") {
        return Some(dir);
    }
    let agent = configured("PI_CODING_AGENT_DIR").unwrap_or_else(|| home.join(".pi/agent"));
    let settings: Option<Value> = fs::read(agent.join("settings.json"))
        .ok()
        .and_then(|v| serde_json::from_slice(&v).ok());
    Some(
        settings
            .as_ref()
            .and_then(|s| s["sessionDir"].as_str())
            .filter(|s| !s.is_empty())
            .map(PathBuf::from)
            .map(expand)
            .unwrap_or_else(|| agent.join("sessions")),
    )
}

fn read_session(path: PathBuf) -> Option<Session> {
    // Session bodies may include huge tool results and base64 images. Keep
    // complete records from the head and tail for the permissions panel.
    const WINDOW: u64 = 128 * 1024;
    let mut file = fs::File::open(&path).ok()?;
    let mut bytes = Vec::new();
    if file.metadata().ok()?.len() > 2 * WINDOW {
        file.by_ref().take(WINDOW).read_to_end(&mut bytes).ok()?;
        bytes.truncate(bytes.iter().rposition(|&b| b == b'\n')? + 1);
        file.seek(SeekFrom::End(-(WINDOW as i64))).ok()?;
        let mut tail = Vec::new();
        file.take(WINDOW).read_to_end(&mut tail).ok()?;
        if let Some(pos) = tail.iter().position(|&b| b == b'\n') {
            bytes.extend_from_slice(&tail[pos + 1..]);
        }
    } else {
        file.take(2 * WINDOW).read_to_end(&mut bytes).ok()?;
    }
    let mut lines = bytes.split(|&b| b == b'\n');
    let header: Value = serde_json::from_slice(lines.next()?).ok()?;
    let id = header["id"].as_str()?;
    if header["type"] != "session"
        || id.is_empty()
        || !id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_-.".contains(&b))
    {
        return None;
    }
    let cwd = header["cwd"].as_str()?;
    let mut updated = header["timestamp"].as_str()?.to_owned();
    let mut title = None;
    let mut name = None;
    let mut model = None;
    for line in lines {
        if line.is_empty() {
            continue;
        }
        let entry: Value = serde_json::from_slice(line).ok()?;
        if let Some(ts) = entry["timestamp"].as_str() {
            updated = ts.to_owned();
        }
        let source = match entry["type"].as_str()? {
            "session_info" => {
                name = entry["name"].as_str().map(str::to_owned);
                continue;
            }
            "model_change" => &entry,
            "message" => {
                let msg = &entry["message"];
                if msg["role"] == "user" && title.is_none() {
                    let content = &msg["content"];
                    let text = content
                        .as_str()
                        .or_else(|| content.as_array()?.iter().find_map(|b| b["text"].as_str()))
                        .unwrap_or("");
                    title = Some(
                        text.trim()
                            .lines()
                            .next()
                            .unwrap_or("Pi session")
                            .chars()
                            .take(100)
                            .collect::<String>(),
                    );
                }
                if msg["role"] != "assistant" {
                    continue;
                }
                msg
            }
            _ => continue,
        };
        if let (Some(provider), Some(id)) = (
            source["provider"].as_str(),
            source["modelId"]
                .as_str()
                .or_else(|| source["model"].as_str()),
        ) {
            model = Some(format!("{provider}/{id}"));
        }
    }
    Some(Session {
        path,
        info: ExistingThreadInfo {
            id: format!("pi:{id}"),
            provider_id: "pi".into(),
            title: name.filter(|n| !n.trim().is_empty()).unwrap_or(title?),
            model: model?,
            workspace_root: cwd.into(),
            project_title: Path::new(cwd)
                .file_name()
                .unwrap_or_default()
                .to_string_lossy()
                .into_owned(),
            status: "idle".into(),
            updated_at: updated,
            isolation_tier: IsolationTier::ToolsOnly,
        },
    })
}

fn scan(root: &Path) -> BTreeMap<String, Session> {
    let mut sessions = BTreeMap::new();
    let mut dirs = vec![root.to_path_buf()];
    for entry in fs::read_dir(root).into_iter().flatten().flatten() {
        if entry.file_type().is_ok_and(|t| t.is_dir()) {
            dirs.push(entry.path());
        }
    }
    for dir in dirs {
        for entry in fs::read_dir(dir).into_iter().flatten().flatten() {
            if !entry.file_type().is_ok_and(|t| t.is_file())
                || entry.path().extension().is_none_or(|ext| ext != "jsonl")
            {
                continue;
            }
            if let Some(session) = read_session(entry.path()) {
                sessions
                    .entry(session.info.id.clone())
                    .and_modify(|s| *s = None)
                    .or_insert(Some(session));
            }
        }
    }
    sessions
        .into_iter()
        .filter_map(|(id, s)| Some((id, s?)))
        .collect()
}

async fn discover() -> Result<(PathBuf, BTreeMap<String, Session>)> {
    tokio::task::spawn_blocking(|| {
        let bin = find_in_path_or_local("pi").context("Pi is not installed")?;
        let dir = normalize_path(
            session_dir()
                .context("No Pi session directory")?
                .canonicalize()?,
        );
        Ok((bin, scan(&dir)))
    })
    .await?
}

pub async fn list_existing_threads() -> Vec<ExistingThreadInfo> {
    let Ok((_, sessions)) = discover().await else {
        return vec![];
    };
    let mut threads: Vec<_> = sessions.into_values().map(|s| s.info).collect();
    threads.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));
    threads
}

pub async fn send_to_existing_thread(
    thread_id: &str,
    message: &str,
    mut cancel_rx: watch::Receiver<bool>,
) -> Result<String> {
    ensure!(!*cancel_rx.borrow(), "cancelled");
    let (bin, mut sessions) = discover().await?;
    let session = sessions
        .remove(thread_id)
        .context("Pi session unavailable or ambiguous")?;
    let mut cmd = command_for_bin(&bin);
    tokio::select! {
        _ = cancel_rx.changed() => anyhow::bail!("cancelled"),
        result = resume(&mut cmd,&session,message) => result,
    }
}

fn same_session_path(reported: &str, expected: &Path) -> bool {
    #[cfg(windows)]
    {
        let rep = normalize_path(PathBuf::from(reported));
        let exp = normalize_path(expected.to_path_buf());
        if let (Ok(rc), Ok(ec)) = (fs::canonicalize(&rep), fs::canonicalize(&exp)) {
            if normalize_path(rc) == normalize_path(ec) {
                return true;
            }
        }
        let norm = |p: &Path| {
            p.to_string_lossy()
                .replace('/', "\\")
                .to_ascii_lowercase()
        };
        norm(&rep) == norm(&exp)
    }
    #[cfg(not(windows))]
    {
        Path::new(reported) == expected
    }
}

async fn resume(cmd: &mut Command, session: &Session, message: &str) -> Result<String> {
    let temp = TempDirGuard(create_private_temp_dir("aslan-pi")?);
    cmd.args([
        "--mode",
        "rpc",
        "--no-tools",
        "--no-extensions",
        "--no-skills",
        "--no-context-files",
        "--no-mcp",
        "--no-prompt-templates",
        "--session",
    ])
    .arg(&session.path)
    .current_dir(&temp.0)
    .env("PI_OFFLINE", "1")
    .stdin(Stdio::piped())
    .stdout(Stdio::piped())
    .stderr(Stdio::null())
    .kill_on_drop(true);
    configure_background_command(cmd);
    let mut child = cmd.spawn()?;
    let mut input = child.stdin.take().context("Pi stdin unavailable")?;
    let mut output =
        tokio::io::BufReader::new(child.stdout.take().context("Pi stdout unavailable")?).lines();
    input.write_all(b"{\"type\":\"get_state\"}\n").await?;
    timeout(Duration::from_secs(20), async {
        while let Some(line) = output.next_line().await? {
            let event: Value = serde_json::from_str(&line)?;
            if event["type"] != "response" || event["command"] != "get_state" {
                continue;
            }
            let state = &event["data"];
            let model = &state["model"];
            ensure!(
                event["success"] == true
                    && state["sessionId"].as_str() == session.info.id.strip_prefix("pi:")
                    && state["sessionFile"]
                        .as_str()
                        .is_some_and(|reported| same_session_path(reported, &session.path))
                    && state["messageCount"].as_u64().unwrap_or(0) > 0
                    && format!(
                        "{}/{}",
                        model["provider"].as_str().unwrap_or_default(),
                        model["id"].as_str().unwrap_or_default()
                    ) == session.info.model,
                "Pi did not restore the selected session and model"
            );
            return Ok(());
        }
        anyhow::bail!("Pi exited before restoring the session")
    })
    .await
    .context("Pi session verification timed out")??;
    input
        .write_all(format!("{}\n", json!({"type":"prompt","message":message})).as_bytes())
        .await?;
    let mut answer = None;
    while let Some(line) = timeout(Duration::from_secs(180), output.next_line())
        .await
        .context("Pi stopped reporting turn progress")??
    {
        let event: Value = serde_json::from_str(&line)?;
        match event["type"].as_str() {
            Some("response") if event["command"] == "prompt" => ensure!(
                event["success"] == true && event["data"]["disposition"] != "handled",
                "Pi did not accept the prompt"
            ),
            Some("message_end") if event["message"]["role"] == "assistant" => {
                let msg = &event["message"];
                answer = msg["content"]
                    .as_array()
                    .filter(|_| msg["stopReason"] != "error" && msg["stopReason"] != "aborted")
                    .map(|blocks| {
                        blocks
                            .iter()
                            .filter(|b| b["type"] == "text")
                            .filter_map(|b| b["text"].as_str())
                            .collect::<String>()
                    });
            }
            Some("agent_settled") => {
                ensure!(event["aborted"] != true, "Pi aborted the turn");
                return answer
                    .filter(|s| !s.is_empty())
                    .context("Pi returned no assistant text");
            }
            _ => {}
        }
    }
    anyhow::bail!("Pi exited before completing the turn")
}

#[cfg(test)]
mod tests {
    use super::*;
    const ID: &str = "11111111-1111-4111-8111-111111111111";
    fn fixture() -> (TempDirGuard, PathBuf) {
        let home = normalize_path(
            create_private_temp_dir("aslan-pi-test")
                .unwrap()
                .canonicalize()
                .unwrap(),
        );
        let dir = home.join(".pi/agent/sessions/--project--");
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("session.jsonl");
        let entries = [
            json!({"type":"session","version":3,"id":ID,"timestamp":"2025-01-01T00:00:00Z","cwd":home}),
            json!({"type":"model_change","id":"11111111","parentId":null,"provider":"fixture","modelId":"local","timestamp":"2025-01-01T00:00:01Z"}),
            json!({"type":"message","id":"22222222","parentId":"11111111","message":{"role":"user","content":[{"type":"text","text":"previous question"}],"timestamp":1735689602000_i64},"timestamp":"2025-01-01T00:00:02Z"}),
            json!({"type":"session_info","id":"33333333","parentId":"22222222","name":"Named session","timestamp":"2025-01-01T00:00:03Z"}),
        ];
        fs::write(
            &path,
            entries.iter().map(|v| format!("{v}\n")).collect::<String>(),
        )
        .unwrap();
        (TempDirGuard(home), path)
    }

    #[test]
    fn finds_native_sessions_and_rejects_duplicates_and_links() {
        let (_home, path) = fixture();
        let dir = path.parent().unwrap();
        let root = dir.parent().unwrap();
        fs::write(dir.join("bad.jsonl"), "garbage").unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(&path, dir.join("link.jsonl")).unwrap();
        #[cfg(windows)]
        let _ = std::os::windows::fs::symlink_file(&path, dir.join("link.jsonl"));
        let sessions = scan(root);
        assert_eq!(sessions.len(), 1);
        let info = &sessions[&format!("pi:{ID}")].info;
        assert_eq!(info.title, "Named session");
        assert_eq!(info.model, "fixture/local");
        assert_eq!(info.updated_at, "2025-01-01T00:00:03Z");
        assert_eq!(scan(dir).len(), 1);
        fs::copy(&path, dir.join("another.jsonl")).unwrap();
        assert!(scan(root).is_empty());
    }

    #[test]
    fn large_session_uses_latest_model_and_name() {
        let (_home, path) = fixture();
        let data = fs::read_to_string(&path).unwrap();
        let tool =
            json!({"type":"message", "message":{"role":"toolResult","content":"x".repeat(400000)}});
        let last = json!({"type":"message", "message":{"role":"assistant","provider":"fixture","model":"new"}});
        let name = json!({"type":"session_info","name":"Updated"});
        fs::write(&path, format!("{data}{tool}\n{last}\n{name}\n")).unwrap();
        let session = read_session(path).unwrap();
        assert_eq!(session.info.model, "fixture/new");
        assert_eq!(session.info.title, "Updated");
    }

    #[tokio::test]
    async fn fresh_session_is_rejected_before_prompt() {
        let (_home, path) = fixture();
        let session = read_session(path).unwrap();
        #[cfg(unix)]
        let mut cmd = {
            let mut cmd = Command::new("/bin/sh");
            cmd.args(["-c", r#"read -r state
        echo '{"type":"response","command":"get_state","success":true,"data":{"sessionId":"different","messageCount":0}}'
        read -r prompt"#]);
            cmd
        };
        #[cfg(windows)]
        let mut cmd = {
            let script = _home.0.join("fake-pi.cmd");
            fs::write(
                &script,
                "@echo off\r\nset /p STATE=\r\necho {\"type\":\"response\",\"command\":\"get_state\",\"success\":true,\"data\":{\"sessionId\":\"different\",\"messageCount\":0}}\r\nset /p PROMPT=\r\n",
            )
            .unwrap();
            Command::new(&script)
        };
        let err = resume(&mut cmd, &session, "question").await.unwrap_err();
        assert!(err.to_string().contains("did not restore"));
    }

    #[tokio::test]
    #[ignore = "requires Pi CLI with agent_settled RPC support"]
    async fn installed_pi_resumes_with_isolated_local_provider() {
        use tokio::io::AsyncReadExt;
        let (home, path) = fixture();
        let session = read_session(path.clone()).unwrap();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/v1", listener.local_addr().unwrap());
        let config = json!({"providers":{"fixture":{"baseUrl":url,"api":"openai-completions","apiKey":"fixture","models":[{"id":"local"}]}}});
        fs::write(home.0.join(".pi/agent/models.json"), config.to_string()).unwrap();
        let server = tokio::spawn(async move {
            let (mut client, _) = listener.accept().await.unwrap();
            let mut request = Vec::new();
            loop {
                let n = client.read_buf(&mut request).await.unwrap();
                assert!(n > 0);
                let req = String::from_utf8_lossy(&request);
                if let Some((_, body)) = req.split_once("\r\n\r\n") {
                    if serde_json::from_str::<Value>(body).is_ok() {
                        assert!(
                            body.contains("previous question") && body.contains("new question")
                        );
                        break;
                    }
                }
            }
            let chunk = json!({"id":"turn","object":"chat.completion.chunk","created":1,"model":"local","choices":[{"index":0,"delta":{"role":"assistant","content":"fixture answer"},"finish_reason":"stop"}]});
            let body = format!("data: {chunk}\n\ndata: [DONE]\n\n");
            client.write_all(format!("HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",body.len()).as_bytes()).await.unwrap();
        });
        let mut cmd = command_for_bin(&find_in_path_or_local("pi").unwrap());
        cmd.env_clear()
            .env("HOME", &home.0)
            .env("PATH", env::var_os("PATH").unwrap());
        #[cfg(windows)]
        {
            cmd.env("USERPROFILE", &home.0);
            for key in ["SystemRoot", "COMSPEC"] {
                if let Some(val) = env::var_os(key) {
                    cmd.env(key, val);
                }
            }
        }
        let answer = timeout(
            Duration::from_secs(15),
            resume(&mut cmd, &session, "new question"),
        )
        .await
        .unwrap()
        .unwrap();
        server.await.unwrap();
        assert_eq!(answer, "fixture answer");
        assert!(fs::read_to_string(path).unwrap().contains("fixture answer"));
    }
}

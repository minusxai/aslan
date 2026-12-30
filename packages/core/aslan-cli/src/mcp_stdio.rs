use anyhow::{Context, Result};
use serde_json::{json, Value};
use std::path::Path;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::UnixStream;

/// Internal `aslan mcp-stdio` subcommand spawned by Claude Code (`--mcp-config`).
/// Speaks standard stdio JSON-RPC MCP to Claude and forwards `tools/list` + `tools/call`
/// over an authenticated per-turn Unix socket to the Aslan daemon's verified tool dispatcher.
pub async fn run_mcp_stdio(socket_path: &Path) -> Result<()> {
    let secret = std::env::var("ASLAN_MCP_SECRET")
        .context("ASLAN_MCP_SECRET environment variable is required")?;

    let stream = UnixStream::connect(socket_path)
        .await
        .with_context(|| format!("failed to connect to {}", socket_path.display()))?;
    let (ipc_read, mut ipc_write) = stream.into_split();
    let mut ipc_lines = BufReader::new(ipc_read).lines();

    let mut stdin_lines = BufReader::new(tokio::io::stdin()).lines();
    let mut stdout = tokio::io::stdout();

    while let Some(line) = stdin_lines.next_line().await? {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(msg) = serde_json::from_str::<Value>(trimmed) else {
            continue;
        };
        let method = msg.get("method").and_then(|v| v.as_str()).unwrap_or("");
        let id = msg.get("id").cloned();

        if method == "initialize" {
            let proto = msg
                .pointer("/params/protocolVersion")
                .and_then(|v| v.as_str())
                .unwrap_or("2024-11-05");
            write_out(
                &mut stdout,
                &json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "result": {
                        "protocolVersion": proto,
                        "capabilities": { "tools": {} },
                        "serverInfo": { "name": "aslan", "version": "0.1.0" }
                    }
                }),
            )
            .await?;
        } else if method == "notifications/initialized" || id.is_none() {
            // Notification; no response.
        } else if method == "tools/list" {
            let ipc_req = json!({ "secret": secret, "op": "tools/list" });
            write_out(&mut ipc_write, &ipc_req).await?;
            let resp = read_ipc_resp(&mut ipc_lines).await?;
            let tools: Vec<Value> = resp
                .get("tools")
                .and_then(|v| v.as_array())
                .map(|arr| {
                    arr.iter()
                        .map(|t| {
                            json!({
                                "name": t.get("name"),
                                "description": t.get("description"),
                                "inputSchema": t.get("inputSchema")
                            })
                        })
                        .collect()
                })
                .unwrap_or_default();
            write_out(
                &mut stdout,
                &json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "result": { "tools": tools }
                }),
            )
            .await?;
        } else if method == "tools/call" {
            let tool = msg
                .pointer("/params/name")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let args = msg
                .pointer("/params/arguments")
                .cloned()
                .unwrap_or(json!({}));
            let ipc_req = json!({
                "secret": secret,
                "op": "tools/call",
                "tool": tool,
                "arguments": args
            });
            write_out(&mut ipc_write, &ipc_req).await?;
            let resp = read_ipc_resp(&mut ipc_lines).await?;
            let is_err = !resp.get("ok").and_then(|v| v.as_bool()).unwrap_or(false);
            write_out(
                &mut stdout,
                &json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "result": {
                        "content": [{ "type": "text", "text": serde_json::to_string(&resp)? }],
                        "isError": is_err
                    }
                }),
            )
            .await?;
        } else if method == "ping" {
            write_out(&mut stdout, &json!({ "jsonrpc": "2.0", "id": id, "result": {} })).await?;
        } else {
            write_out(
                &mut stdout,
                &json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "error": { "code": -32601, "message": format!("Method not found: {method}") }
                }),
            )
            .await?;
        }
    }
    Ok(())
}

async fn write_out<W: AsyncWriteExt + Unpin>(w: &mut W, v: &Value) -> Result<()> {
    let mut s = serde_json::to_string(v)?;
    s.push('\n');
    w.write_all(s.as_bytes()).await?;
    w.flush().await?;
    Ok(())
}

async fn read_ipc_resp<R: AsyncBufReadExt + Unpin>(
    lines: &mut tokio::io::Lines<R>,
) -> Result<Value> {
    let line = lines
        .next_line()
        .await?
        .context("aslan daemon closed MCP IPC socket")?;
    Ok(serde_json::from_str(&line)?)
}

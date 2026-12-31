use anyhow::{Context, Result};
use serde_json::{json, Value};
use std::net::SocketAddr;
use std::path::Path;
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncWrite, AsyncWriteExt, BufReader};
use tokio::net::TcpStream;
#[cfg(unix)]
use tokio::net::UnixStream;

/// Internal `aslan mcp-stdio` subcommand spawned by Claude Code (`--mcp-config`).
/// Speaks standard stdio JSON-RPC MCP to Claude and forwards `tools/list` + `tools/call`
/// over an authenticated per-turn local IPC channel (Unix socket on Unix; loopback TCP
/// address/file or Windows named pipe on Windows) to the Aslan daemon's verified tool dispatcher.
pub async fn run_mcp_stdio(socket_path: &Path) -> Result<()> {
    let secret = std::env::var("ASLAN_MCP_SECRET")
        .context("ASLAN_MCP_SECRET environment variable is required")?;

    if let Some(addr) = resolve_loopback_tcp_addr(socket_path) {
        let stream = TcpStream::connect(addr)
            .await
            .with_context(|| format!("failed to connect to {addr}"))?;
        return run_mcp_stdio_io(stream, tokio::io::stdin(), tokio::io::stdout(), &secret).await;
    }

    #[cfg(unix)]
    {
        let stream = UnixStream::connect(socket_path)
            .await
            .with_context(|| format!("failed to connect to {}", socket_path.display()))?;
        run_mcp_stdio_io(stream, tokio::io::stdin(), tokio::io::stdout(), &secret).await
    }

    #[cfg(windows)]
    {
        let raw = socket_path.to_string_lossy();
        if raw.starts_with(r"\\.\pipe\") {
            let client = connect_windows_named_pipe(socket_path)
                .await
                .with_context(|| format!("failed to connect to {}", socket_path.display()))?;
            return run_mcp_stdio_io(client, tokio::io::stdin(), tokio::io::stdout(), &secret)
                .await;
        }
        anyhow::bail!(
            "unsupported MCP IPC endpoint on Windows: {} (expected loopback TCP address, address file, or named pipe)",
            socket_path.display()
        )
    }

    #[cfg(not(any(unix, windows)))]
    {
        anyhow::bail!("unsupported MCP IPC endpoint: {}", socket_path.display())
    }
}

fn parse_loopback_tcp_addr(raw: &str) -> Option<SocketAddr> {
    let trimmed = raw.trim();
    let candidate = trimmed.strip_prefix("tcp://").unwrap_or(trimmed);
    let addr: SocketAddr = candidate.parse().ok()?;
    addr.ip().is_loopback().then_some(addr)
}

fn resolve_loopback_tcp_addr(socket_path: &Path) -> Option<SocketAddr> {
    if let Some(addr) = socket_path.to_str().and_then(parse_loopback_tcp_addr) {
        return Some(addr);
    }
    if socket_path.is_file() {
        if let Ok(contents) = std::fs::read_to_string(socket_path) {
            return parse_loopback_tcp_addr(&contents);
        }
    }
    None
}

#[cfg(windows)]
async fn connect_windows_named_pipe(
    pipe_path: &Path,
) -> std::io::Result<tokio::net::windows::named_pipe::NamedPipeClient> {
    use tokio::net::windows::named_pipe::ClientOptions;
    const ERROR_PIPE_BUSY: i32 = 231;

    for _ in 0..20 {
        match ClientOptions::new().open(pipe_path) {
            Ok(client) => return Ok(client),
            Err(e) if e.raw_os_error() == Some(ERROR_PIPE_BUSY) => {
                tokio::time::sleep(std::time::Duration::from_millis(25)).await;
            }
            Err(e) => return Err(e),
        }
    }
    ClientOptions::new().open(pipe_path)
}

async fn run_mcp_stdio_io<S, R, W>(
    ipc_stream: S,
    stdin: R,
    mut stdout: W,
    secret: &str,
) -> Result<()>
where
    S: AsyncRead + AsyncWrite + Unpin,
    R: AsyncRead + Unpin,
    W: AsyncWrite + Unpin,
{
    let (ipc_read, mut ipc_write) = tokio::io::split(ipc_stream);
    let mut ipc_lines = BufReader::new(ipc_read).lines();

    let mut stdin_lines = BufReader::new(stdin).lines();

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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::platform::create_private_temp_dir;
    use tokio::net::TcpListener;

    #[test]
    fn parses_loopback_tcp_addresses_and_rejects_non_loopback() {
        assert_eq!(
            parse_loopback_tcp_addr("127.0.0.1:43210"),
            Some("127.0.0.1:43210".parse().unwrap())
        );
        assert_eq!(
            parse_loopback_tcp_addr("tcp://127.0.0.1:43210"),
            Some("127.0.0.1:43210".parse().unwrap())
        );
        assert_eq!(
            parse_loopback_tcp_addr("[::1]:43210"),
            Some("[::1]:43210".parse().unwrap())
        );
        assert!(parse_loopback_tcp_addr("192.168.1.10:43210").is_none());
        assert!(parse_loopback_tcp_addr("/tmp/mcp.sock").is_none());

        let dir = create_private_temp_dir("aslan-mcp-addr-test").unwrap();
        let addr_file = dir.join("mcp.addr");
        std::fs::write(&addr_file, "127.0.0.1:51234\n").unwrap();
        assert_eq!(
            resolve_loopback_tcp_addr(&addr_file),
            Some("127.0.0.1:51234".parse().unwrap())
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn mcp_stdio_forwards_tools_over_loopback_tcp() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let secret = "test-mcp-secret";

        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let (reader, mut writer) = stream.into_split();
            let mut lines = BufReader::new(reader).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                let req: Value = serde_json::from_str(&line).unwrap();
                assert_eq!(req["secret"], secret);
                let resp = match req["op"].as_str().unwrap_or("") {
                    "tools/list" => json!({
                        "ok": true,
                        "tools": [{
                            "name": "ping_tool",
                            "description": "Ping",
                            "inputSchema": { "type": "object" }
                        }]
                    }),
                    "tools/call" => json!({
                        "ok": true,
                        "result": { "echo": req["arguments"]["msg"] }
                    }),
                    _ => json!({ "ok": false, "error": "unknown" }),
                };
                write_out(&mut writer, &resp).await.unwrap();
            }
        });

        let client = TcpStream::connect(addr).await.unwrap();
        let input = format!(
            "{}\n{}\n{}\n{}\n",
            json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize", "params": { "protocolVersion": "2024-11-05" } }),
            json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/list" }),
            json!({ "jsonrpc": "2.0", "id": 3, "method": "tools/call", "params": { "name": "ping_tool", "arguments": { "msg": "hi" } } }),
            json!({ "jsonrpc": "2.0", "id": 4, "method": "ping" }),
        );
        let mut output = Vec::new();
        run_mcp_stdio_io(client, input.as_bytes(), &mut output, secret)
            .await
            .unwrap();
        server.await.unwrap();

        let out_str = String::from_utf8(output).unwrap();
        let replies: Vec<Value> = out_str
            .lines()
            .map(|l| serde_json::from_str(l).unwrap())
            .collect();
        assert_eq!(replies.len(), 4);
        assert_eq!(replies[0]["result"]["serverInfo"]["name"], "aslan");
        assert_eq!(replies[1]["result"]["tools"][0]["name"], "ping_tool");
        assert_eq!(replies[2]["result"]["isError"], false);
        assert!(replies[2]["result"]["content"][0]["text"]
            .as_str()
            .unwrap()
            .contains("hi"));
        assert_eq!(replies[3]["id"], 4);
    }
}

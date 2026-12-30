//! Local Ollama & OpenAI-compatible HTTP adapters (pure Rust tool-calling loops, `tools_only`).

use anyhow::{Context, Result};
use aslan_protocol::{IsolationTier, ModelInfo, ProviderInfo};
use serde_json::{json, Value};

use crate::adapters::{wait_cancelled, DiscoveredProvider, TurnRunContext};

pub async fn discover() -> Vec<DiscoveredProvider> {
    let mut out = Vec::new();

    // 1. Ollama local loopback probe (`127.0.0.1:11434/api/tags`)
    let ollama_url = std::env::var("ASLAN_OLLAMA_URL")
        .unwrap_or_else(|_| "http://127.0.0.1:11434".to_string());
    if let Ok(client) = reqwest::Client::builder()
        .timeout(std::time::Duration::from_millis(800))
        .build()
    {
        if let Ok(resp) = client.get(format!("{ollama_url}/api/tags")).send().await {
            if resp.status().is_success() {
                if let Ok(val) = resp.json::<Value>().await {
                    let models: Vec<ModelInfo> = val
                        .get("models")
                        .and_then(|m| m.as_array())
                        .map(|arr| {
                            arr.iter()
                                .filter_map(|item| item.get("name").and_then(|n| n.as_str()))
                                .map(|name| ModelInfo {
                                    id: name.to_string(),
                                    label: name.to_string(),
                                    options: None,
                                })
                                .collect()
                        })
                        .unwrap_or_default();
                    if !models.is_empty() {
                        out.push(DiscoveredProvider {
                            info: ProviderInfo {
                                id: "ollama".into(),
                                driver: "ollama".into(),
                                display_name: "Ollama".into(),
                                isolation_tier: IsolationTier::ToolsOnly,
                                disclosures: vec![],
                                models,
                            },
                            available: true,
                            ready: true,
                            status_detail: format!("running at {ollama_url} · tools_only"),
                            binary_path: None,
                        });
                    }
                }
            }
        }
    }

    // 2. Optional OpenAI-compatible HTTP endpoint via env
    if let (Ok(base_url), Ok(_key)) = (
        std::env::var("ASLAN_OPENAI_URL"),
        std::env::var("ASLAN_OPENAI_KEY"),
    ) {
        let model_id =
            std::env::var("ASLAN_OPENAI_MODEL").unwrap_or_else(|_| "gpt-4o-mini".into());
        out.push(DiscoveredProvider {
            info: ProviderInfo {
                id: "openai-http".into(),
                driver: "openai-http".into(),
                display_name: "OpenAI-Compatible HTTP".into(),
                isolation_tier: IsolationTier::ToolsOnly,
                disclosures: vec![],
                models: vec![ModelInfo {
                    id: model_id.clone(),
                    label: model_id,
                    options: None,
                }],
            },
            available: true,
            ready: true,
            status_detail: format!("configured ({base_url})"),
            binary_path: None,
        });
    }

    out
}

pub async fn run_ollama_turn(mut ctx: TurnRunContext) -> Result<String> {
    let base = std::env::var("ASLAN_OLLAMA_URL")
        .unwrap_or_else(|_| "http://127.0.0.1:11434".to_string());
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(120))
        .build()?;

    let tools_json: Vec<Value> = ctx
        .tools
        .iter()
        .map(|t| {
            json!({
                "type": "function",
                "function": {
                    "name": t.name,
                    "description": t.description,
                    "parameters": t.input_schema
                }
            })
        })
        .collect();

    let mut messages = vec![
        json!({ "role": "system", "content": "You are connected through the Aslan local bridge. Use provided tools when appropriate." }),
    ];
    for (u, a) in &ctx.history {
        if !u.is_empty() {
            messages.push(json!({ "role": "user", "content": u }));
        }
        if !a.is_empty() {
            messages.push(json!({ "role": "assistant", "content": a }));
        }
    }
    messages.push(json!({ "role": "user", "content": ctx.prompt }));

    for _round in 0..8 {
        if *ctx.cancel_rx.borrow() {
            anyhow::bail!("cancelled");
        }
        let req_fut = async {
            let resp = client
                .post(format!("{base}/api/chat"))
                .json(&json!({
                    "model": ctx.model,
                    "messages": messages,
                    "tools": tools_json,
                    "stream": false
                }))
                .send()
                .await?
                .error_for_status()?
                .json::<Value>()
                .await?;
            Ok::<Value, anyhow::Error>(resp)
        };
        let resp: Value = tokio::select! {
            biased;
            _ = wait_cancelled(&mut ctx.cancel_rx) => anyhow::bail!("cancelled"),
            res = req_fut => res?,
        };

        let msg = resp.get("message").cloned().unwrap_or(json!({}));
        let tool_calls = msg
            .get("tool_calls")
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default();
        if tool_calls.is_empty() {
            let content = msg
                .get("content")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            if !content.is_empty() {
                (ctx.emit)("text.delta", json!({ "delta": content }));
            }
            return Ok(content);
        }
        messages.push(msg);
        for tc in tool_calls {
            let name = tc
                .pointer("/function/name")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let args = tc.pointer("/function/arguments").cloned().unwrap_or(json!({}));
            let result = tokio::select! {
                biased;
                _ = wait_cancelled(&mut ctx.cancel_rx) => anyhow::bail!("cancelled"),
                res = (ctx.dispatch_tool)(name, args) => res,
            };
            messages.push(json!({
                "role": "tool",
                "content": serde_json::to_string(&result)?
            }));
        }
    }
    anyhow::bail!("ollama exceeded tool-call round limit")
}

pub async fn run_openai_http_turn(mut ctx: TurnRunContext) -> Result<String> {
    let base = std::env::var("ASLAN_OPENAI_URL").context("ASLAN_OPENAI_URL not set")?;
    let key = std::env::var("ASLAN_OPENAI_KEY").context("ASLAN_OPENAI_KEY not set")?;
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(120))
        .build()?;

    let tools_json: Vec<Value> = ctx
        .tools
        .iter()
        .map(|t| {
            json!({
                "type": "function",
                "function": {
                    "name": t.name,
                    "description": t.description,
                    "parameters": t.input_schema
                }
            })
        })
        .collect();

    let mut messages = vec![
        json!({ "role": "system", "content": "You are connected through the Aslan local bridge. Use provided tools when appropriate." }),
    ];
    for (u, a) in &ctx.history {
        if !u.is_empty() {
            messages.push(json!({ "role": "user", "content": u }));
        }
        if !a.is_empty() {
            messages.push(json!({ "role": "assistant", "content": a }));
        }
    }
    messages.push(json!({ "role": "user", "content": ctx.prompt }));

    for _round in 0..8 {
        if *ctx.cancel_rx.borrow() {
            anyhow::bail!("cancelled");
        }
        let req_fut = async {
            let resp = client
                .post(format!("{}/chat/completions", base.trim_end_matches('/')))
                .bearer_auth(&key)
                .json(&json!({
                    "model": ctx.model,
                    "messages": messages,
                    "tools": if tools_json.is_empty() { Value::Null } else { Value::Array(tools_json.clone()) }
                }))
                .send()
                .await?
                .error_for_status()?
                .json::<Value>()
                .await?;
            Ok::<Value, anyhow::Error>(resp)
        };
        let resp: Value = tokio::select! {
            biased;
            _ = wait_cancelled(&mut ctx.cancel_rx) => anyhow::bail!("cancelled"),
            res = req_fut => res?,
        };

        let msg = resp
            .pointer("/choices/0/message")
            .cloned()
            .unwrap_or(json!({}));
        let tool_calls = msg
            .get("tool_calls")
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default();
        if tool_calls.is_empty() {
            let content = msg
                .get("content")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            if !content.is_empty() {
                (ctx.emit)("text.delta", json!({ "delta": content }));
            }
            return Ok(content);
        }
        messages.push(msg);
        for tc in tool_calls {
            let id = tc
                .get("id")
                .and_then(|v| v.as_str())
                .unwrap_or("call_0")
                .to_string();
            let name = tc
                .pointer("/function/name")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let raw_args = tc
                .pointer("/function/arguments")
                .and_then(|v| v.as_str())
                .unwrap_or("{}");
            let args: Value = serde_json::from_str(raw_args).unwrap_or(json!({}));
            let result = tokio::select! {
                biased;
                _ = wait_cancelled(&mut ctx.cancel_rx) => anyhow::bail!("cancelled"),
                res = (ctx.dispatch_tool)(name, args) => res,
            };
            messages.push(json!({
                "role": "tool",
                "tool_call_id": id,
                "content": serde_json::to_string(&result)?
            }));
        }
    }
    anyhow::bail!("openai-http exceeded tool-call round limit")
}

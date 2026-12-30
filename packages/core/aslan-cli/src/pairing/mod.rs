//! Consumer discovery (`/.well-known/aslan.json`) and RFC 8628 device-code pairing.
//!
//! Enforces strict same-origin endpoints, redirect refusal, HTTPS (except loopback),
//! private-network SSRF checks, and safe-by-default `tools_only` provider selection.

use anyhow::{Context, Result};
use aslan_protocol::{
    sanitize_terminal_text, IsolationTier, PairPollResponse, PairStartResponse, WellKnownDoc,
};
use base64::Engine;
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::io::{self, Write};
use std::ops::Deref;
use std::path::Path;
use url::Url;

use crate::adapters::{discover_all_providers, DiscoveredProvider};
use crate::daemon::send_daemon_ipc;
use crate::platform::{default_bridge_name, platform_name};
use crate::store::{now_ms, StateStore, StoredGrant};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PollOutcome {
    Pending,
    Approved,
}

/// Classifies RFC 8628 and legacy Aslan `pair/poll` status values.
pub fn classify_poll_status(status: &str) -> Result<PollOutcome> {
    match status {
        "authorization_pending" | "pending" => Ok(PollOutcome::Pending),
        "approved" => Ok(PollOutcome::Approved),
        "access_denied" | "denied" => anyhow::bail!("Pairing was denied in the browser."),
        "expired_token" | "expired" => anyhow::bail!("Pairing code expired."),
        other => anyhow::bail!("Unexpected pairing status: {other}"),
    }
}

/// Selects the safe-by-default provider list for `--yes` when no explicit `--providers` flag
/// was passed. Never silently falls back to `controls_host` providers.
pub fn select_safe_default_providers(ready_providers: &[DiscoveredProvider]) -> Result<Vec<String>> {
    let safe: Vec<String> = ready_providers
        .iter()
        .filter(|p| p.info.isolation_tier == IsolationTier::ToolsOnly)
        .map(|p| p.info.id.clone())
        .collect();
    if safe.is_empty() {
        let host_ids: Vec<&str> = ready_providers.iter().map(|p| p.info.id.as_str()).collect();
        anyhow::bail!(
            "No ready `tools_only` providers found (available host-access providers: {}). \
             Refusing to silently grant `controls_host` access with --yes. \
             Pass `--providers <ids>` explicitly to grant host access.",
            host_ids.join(", ")
        );
    }
    Ok(safe)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WellKnown {
    #[serde(flatten)]
    pub doc: WellKnownDoc,
    #[serde(
        default,
        rename = "maxSessionTtlSeconds",
        skip_serializing_if = "Option::is_none"
    )]
    pub max_session_ttl_seconds: Option<u64>,
}

impl Deref for WellKnown {
    type Target = WellKnownDoc;

    fn deref(&self) -> &Self::Target {
        &self.doc
    }
}

pub fn format_human_duration(secs: u64) -> String {
    if secs == 0 {
        return "0s".to_string();
    }
    let days = secs / 86_400;
    let hours = (secs % 86_400) / 3_600;
    let mins = (secs % 3_600) / 60;
    let rem_secs = secs % 60;
    let mut parts = Vec::new();
    if days > 0 {
        parts.push(format!("{days}d"));
    }
    if hours > 0 {
        parts.push(format!("{hours}h"));
    }
    if mins > 0 {
        parts.push(format!("{mins}m"));
    }
    if rem_secs > 0 {
        parts.push(format!("{rem_secs}s"));
    }
    parts.join(" ")
}

pub fn is_loopback_host(host: &str) -> bool {
    matches!(host, "localhost" | "127.0.0.1" | "::1" | "[::1]")
}

pub fn validate_consumer_origin(raw_url: &str, allow_private: bool) -> Result<Url> {
    let url = Url::parse(raw_url).with_context(|| format!("invalid consumer URL: {raw_url}"))?;
    let host = url.host_str().context("URL has no host")?;
    let is_loopback = is_loopback_host(host);
    if url.scheme() != "https" && !(url.scheme() == "http" && is_loopback) {
        anyhow::bail!(
            "Consumer URL must use https:// (plain http:// is allowed only on loopback)."
        );
    }
    if !is_loopback && !allow_private {
        if let Ok(ip) = host.parse::<std::net::IpAddr>() {
            let private = match ip {
                std::net::IpAddr::V4(v4) => {
                    v4.is_private() || v4.is_link_local() || v4.is_loopback()
                }
                std::net::IpAddr::V6(v6) => v6.is_loopback() || v6.is_unique_local(),
            };
            if private {
                anyhow::bail!("Refusing private network IP without --allow-private-network.");
            }
        }
    }
    Ok(url)
}

/// Validates that `wk.app.origin` matches the fetched URL's origin (or an equivalent
/// loopback host alias on the same scheme & port, canonicalizing to the server's declared origin).
pub fn resolve_canonical_origin(base: &Url, declared_origin: &str) -> Result<String> {
    let fetched = base.origin().ascii_serialization();
    if declared_origin.is_empty() {
        return Ok(fetched);
    }
    let declared = Url::parse(declared_origin).with_context(|| {
        format!("invalid app.origin in /.well-known/aslan.json: {declared_origin}")
    })?;
    let declared_ser = declared.origin().ascii_serialization();
    if declared_ser == fetched {
        return Ok(declared_ser);
    }
    let same_loopback = declared.scheme() == base.scheme()
        && declared.port_or_known_default() == base.port_or_known_default()
        && base.host_str().is_some_and(is_loopback_host)
        && declared.host_str().is_some_and(is_loopback_host);
    if same_loopback {
        return Ok(declared_ser);
    }
    anyhow::bail!(
        "Discovery app.origin ({declared_ser}) does not match fetched origin ({fetched})"
    );
}

pub fn same_origin_url(base: &Url, path_or_url: &str) -> Result<Url> {
    let joined = base.join(path_or_url)?;
    if joined.origin() != base.origin() {
        anyhow::bail!(
            "Discovery endpoint `{path_or_url}` points to a different origin ({}) than {}",
            joined.origin().ascii_serialization(),
            base.origin().ascii_serialization()
        );
    }
    Ok(joined)
}

/// Fetches and validates `<origin>/.well-known/aslan.json` with redirects strictly refused.
pub async fn discover_consumer_well_known(
    raw_url: &str,
    allow_private: bool,
) -> Result<(String, WellKnown)> {
    let base = validate_consumer_origin(raw_url, allow_private)?;
    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(std::time::Duration::from_secs(15))
        .build()?;
    let wk_url = same_origin_url(&base, "/.well-known/aslan.json")?;
    let wk: WellKnown = client
        .get(wk_url)
        .send()
        .await
        .context("failed to reach consumer /.well-known/aslan.json")?
        .error_for_status()
        .context("consumer returned error on /.well-known/aslan.json")?
        .json()
        .await
        .context("invalid /.well-known/aslan.json document")?;
    let origin = resolve_canonical_origin(&base, &wk.app.origin)?;
    Ok((origin, wk))
}

fn prompt_line(prompt: &str) -> Result<String> {
    print!("{prompt}");
    io::stdout().flush()?;
    let mut input = String::new();
    io::stdin().read_line(&mut input)?;
    Ok(input.trim().to_string())
}

/// Interactive or flag-driven consumer pairing flow (`aslan add`).
/// Defaults strictly to `tools_only` providers unless the user explicitly selects a
/// `controls_host` provider.
pub async fn run_cli_pairing(
    home: &Path,
    raw_url: &str,
    name_override: Option<String>,
    providers_arg: Option<String>,
    models_arg: Option<String>,
    yes: bool,
    allow_private: bool,
) -> Result<()> {
    let base = validate_consumer_origin(raw_url, allow_private)?;
    let store = StateStore::open(home)?;

    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(std::time::Duration::from_secs(15))
        .build()?;

    let (origin, wk) = discover_consumer_well_known(raw_url, allow_private).await?;
    let app_name = sanitize_terminal_text(&wk.app.name, 64);
    let pair_start_url = same_origin_url(&base, &wk.endpoints.pair_start)?;
    let pair_poll_url = same_origin_url(&base, &wk.endpoints.pair_poll)?;
    let verify_url = same_origin_url(&base, &wk.endpoints.verification_uri)?;
    let ws_http_url = same_origin_url(&base, &wk.endpoints.ws)?;
    let mut ws_url = ws_http_url.clone();
    ws_url
        .set_scheme(if base.scheme() == "https" { "wss" } else { "ws" })
        .map_err(|_| anyhow::anyhow!("failed to build ws URL"))?;

    let discovered = discover_all_providers().await;
    let ready_providers: Vec<_> = discovered.into_iter().filter(|p| p.ready).collect();
    if ready_providers.is_empty() {
        anyhow::bail!(
            "No ready local providers found (Codex, Claude Code, Pi, Ollama, or T3). Run `aslan providers`."
        );
    }

    // Safe-by-default: ONLY `tools_only` providers are eligible for automatic default selection.
    let safe_default_providers: Vec<String> = ready_providers
        .iter()
        .filter(|p| p.info.isolation_tier == IsolationTier::ToolsOnly)
        .map(|p| p.info.id.clone())
        .collect();

    let mut allowed_providers: Vec<String> = if let Some(p_arg) = providers_arg {
        let raw: Vec<String> = p_arg
            .split(',')
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .collect();
        if raw.iter().any(|s| s == "*") {
            ready_providers.iter().map(|p| p.info.id.clone()).collect()
        } else {
            raw
        }
    } else if yes {
        select_safe_default_providers(&ready_providers)?
    } else {
        println!("\nDiscovered consumer: {app_name} ({origin})");
        println!(
            "Consumer requested max isolation tier: {}",
            wk.requested_capabilities.max_isolation_tier.as_str()
        );
        if let Some(secs) = wk.max_session_ttl_seconds {
            println!(
                "Consumer TTL: auto-expires after {} (consumer may unilaterally revoke)",
                format_human_duration(secs)
            );
        }
        if !wk.requested_capabilities.tools.is_empty() {
            let tnames: Vec<&str> = wk
                .requested_capabilities
                .tools
                .iter()
                .map(|t| t.name.as_str())
                .collect();
            println!("Consumer tools offered to agent: {}", tnames.join(", "));
        }
        println!("\nReady local providers & harnesses:");
        for (i, p) in ready_providers.iter().enumerate() {
            let total = p.info.models.len();
            let preview: Vec<&str> = p.info.models.iter().take(4).map(|m| m.id.as_str()).collect();
            let suffix = if total > 4 {
                format!(" (+{} more)", total - 4)
            } else {
                String::new()
            };
            println!(
                "  [{}] {:<16} [{}] ({} models) — {}{}",
                i + 1,
                p.info.id,
                p.info.isolation_tier.as_str(),
                total,
                preview.join(", "),
                suffix
            );
            for d in &p.info.disclosures {
                println!("      note: {d}");
            }
        }
        if safe_default_providers.is_empty() {
            println!("\nWARNING: No safe `tools_only` providers are ready. Every available provider requires `controls_host` (full local tool/workspace access).");
            let input = prompt_line(
                "Enter provider IDs to explicitly grant host access [comma-separated or *, Enter to cancel]: ",
            )?;
            if input.is_empty() {
                anyhow::bail!("Cancelled: no providers selected.");
            } else if input.trim() == "*" {
                ready_providers.iter().map(|p| p.info.id.clone()).collect()
            } else {
                input
                    .split(',')
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty())
                    .collect()
            }
        } else {
            let input = prompt_line(&format!(
                "Allowed providers [comma-separated or *, Enter for safe tools_only ({})]: ",
                safe_default_providers.join(",")
            ))?;
            if input.is_empty() {
                safe_default_providers.clone()
            } else if input.trim() == "*" {
                ready_providers.iter().map(|p| p.info.id.clone()).collect()
            } else {
                input
                    .split(',')
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty())
                    .collect()
            }
        }
    };

    allowed_providers.retain(|id| ready_providers.iter().any(|p| p.info.id == *id));
    if allowed_providers.is_empty() {
        anyhow::bail!("No valid ready providers selected.");
    }

    let allowed_models: Vec<String> = if let Some(m_arg) = models_arg {
        m_arg
            .split(',')
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .collect()
    } else if yes {
        vec!["*".into()]
    } else {
        let input = prompt_line(
            "Allowed models [comma-separated e.g. codex/gpt-5.4,claude/sonnet, Enter for *]: ",
        )?;
        if input.is_empty() {
            vec!["*".into()]
        } else {
            input
                .split(',')
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .collect()
        }
    };

    let grant_max_tier = if ready_providers
        .iter()
        .filter(|p| allowed_providers.contains(&p.info.id))
        .any(|p| p.info.isolation_tier == IsolationTier::ControlsHost)
    {
        if !yes {
            println!("\nWARNING: You selected a `controls_host` provider (full local tool/workspace access).");
            let confirm_host =
                prompt_line("Type 'yes' to explicitly grant `controls_host` access: ")?;
            if !confirm_host.eq_ignore_ascii_case("yes") {
                anyhow::bail!("Cancelled: `controls_host` host access was not confirmed.");
            }
        }
        IsolationTier::ControlsHost
    } else {
        IsolationTier::ToolsOnly
    };

    let bridge_name = name_override
        .or_else(|| store.get_config("bridge_name").ok().flatten())
        .unwrap_or_else(default_bridge_name);

    let (signing_key, verifying_key) = store.generate_keypair();
    let pub_b64 = base64::engine::general_purpose::STANDARD.encode(verifying_key.as_bytes());

    let pair_start: PairStartResponse = client
        .post(pair_start_url)
        .json(&json!({
            "bridgeName": bridge_name,
            "platform": platform_name(),
            "publicKey": pub_b64,
            "proposedManifest": {
                "maxIsolationTier": grant_max_tier.as_str(),
                "providers": ready_providers
                    .iter()
                    .filter(|p| allowed_providers.contains(&p.info.id))
                    .map(|p| &p.info)
                    .collect::<Vec<_>>()
            }
        }))
        .send()
        .await
        .context("pair/start request failed")?
        .error_for_status()
        .context("pair/start returned error")?
        .json()
        .await
        .context("invalid pair/start response")?;

    let display_code = sanitize_terminal_text(&pair_start.user_code, 32);
    println!("\n========================================================");
    println!("  Pairing with: {app_name} ({origin})");
    println!("  1. Open:      {verify_url}");
    println!("  2. Type code: {display_code}");
    println!("========================================================");
    println!("Waiting for approval in browser (expires in {}s)...", pair_start.expires_in);

    let poll_interval = std::time::Duration::from_secs(pair_start.interval.clamp(1, 5));
    let deadline =
        std::time::Instant::now() + std::time::Duration::from_secs(pair_start.expires_in.min(600));

    let approved = loop {
        if std::time::Instant::now() > deadline {
            anyhow::bail!("Pairing timed out before approval.");
        }
        tokio::time::sleep(poll_interval).await;
        let poll: PairPollResponse = client
            .post(pair_poll_url.clone())
            .json(&json!({ "deviceCode": pair_start.device_code }))
            .send()
            .await?
            .error_for_status()?
            .json()
            .await?;

        match classify_poll_status(&poll.status)? {
            PollOutcome::Pending => continue,
            PollOutcome::Approved => break poll,
        }
    };

    let connection_id = approved
        .connection_id
        .context("consumer approved without connectionId")?;
    let account_subject = sanitize_terminal_text(
        approved.account_subject.as_deref().unwrap_or("unknown-account"),
        128,
    );
    let expires_at = approved.expires_at;

    if !yes {
        println!("\nConsumer approved pairing:");
        println!("  App:       {app_name} ({origin})");
        println!("  Account:   {account_subject}");
        println!("  Isolation: {}", grant_max_tier.as_str());
        println!("  Providers: {}", allowed_providers.join(", "));
        println!("  Models:    {}", allowed_models.join(", "));
        if let Some(secs) = wk.max_session_ttl_seconds {
            println!(
                "  Consumer TTL: auto-expires after {} (consumer may unilaterally revoke)",
                format_human_duration(secs)
            );
        } else if let Some(exp) = expires_at {
            let rem_secs = ((exp - now_ms()).max(0) / 1000) as u64;
            println!(
                "  Consumer TTL: expires in {} (consumer may unilaterally revoke)",
                format_human_duration(rem_secs)
            );
        }
        let confirm = prompt_line("Activate this grant locally? [Y/n]: ")?;
        if confirm.eq_ignore_ascii_case("n") || confirm.eq_ignore_ascii_case("no") {
            anyhow::bail!("Cancelled locally; grant was NOT saved.");
        }
    }

    store.save_signing_key(&connection_id, &signing_key)?;
    let grant = StoredGrant {
        local_id: 0,
        connection_id: connection_id.clone(),
        origin: origin.clone(),
        ws_url: ws_url.to_string(),
        app_name: app_name.clone(),
        account_subject: account_subject.clone(),
        bridge_name,
        status: "active".into(),
        grant_generation: 1,
        max_isolation_tier: grant_max_tier,
        allowed_providers,
        allowed_models,
        allowed_threads: Vec::new(),
        allow_consumer_tools: true,
        created_at: now_ms(),
        expires_at,
    };
    store.insert_grant(&grant)?;
    let _ = send_daemon_ipc(home, &json!({ "op": "reconcile" })).await;

    println!("\nPaired `{app_name}` ({connection_id}) for account `{account_subject}`.");
    println!("Run `aslan up` (or `aslan --web`) if the daemon is not already running.");
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_plain_http_for_remote_hosts_but_allows_loopback() {
        assert!(validate_consumer_origin("http://127.0.0.1:4310", false).is_ok());
        assert!(validate_consumer_origin("http://localhost:4310", false).is_ok());
        assert!(validate_consumer_origin("https://app.example.com", false).is_ok());
        assert!(validate_consumer_origin("http://app.example.com", false).is_err());
    }

    #[test]
    fn rejects_private_lan_ip_without_explicit_flag() {
        assert!(validate_consumer_origin("https://192.168.1.50:8443", false).is_err());
        assert!(validate_consumer_origin("https://10.0.0.5:8443", false).is_err());
        assert!(validate_consumer_origin("https://192.168.1.50:8443", true).is_ok());
    }

    #[test]
    fn enforces_same_origin_discovery_endpoints() {
        let base = Url::parse("https://app.example.com").unwrap();
        assert_eq!(
            same_origin_url(&base, "/aslan/ws").unwrap().as_str(),
            "https://app.example.com/aslan/ws"
        );
        assert!(same_origin_url(&base, "https://evil.example.com/aslan/ws").is_err());
    }

    #[test]
    fn canonicalizes_loopback_origin_aliases_but_rejects_remote_mismatch() {
        let local_ip = Url::parse("http://127.0.0.1:4310").unwrap();
        assert_eq!(
            resolve_canonical_origin(&local_ip, "http://localhost:4310").unwrap(),
            "http://localhost:4310"
        );
        let remote = Url::parse("https://app.example.com").unwrap();
        assert!(resolve_canonical_origin(&remote, "https://other.example.com").is_err());
    }

    #[test]
    fn parses_well_known_max_session_ttl_and_formats_human_duration() {
        let with_ttl: WellKnown = serde_json::from_value(json!({
            "protocolVersion": "0.1",
            "app": {
                "id": "demo",
                "name": "Demo App",
                "origin": "https://demo.example.com"
            },
            "endpoints": {
                "pairStart": "/aslan/pair/start",
                "pairPoll": "/aslan/pair/poll",
                "verificationUri": "/pair",
                "ws": "/aslan/ws"
            },
            "requestedCapabilities": {
                "maxIsolationTier": "tools_only",
                "tools": []
            },
            "maxSessionTtlSeconds": 3600
        }))
        .unwrap();
        assert_eq!(with_ttl.max_session_ttl_seconds, Some(3600));
        assert_eq!(with_ttl.app.name, "Demo App");
        let serialized = serde_json::to_value(&with_ttl).unwrap();
        assert_eq!(serialized["maxSessionTtlSeconds"], 3600);
        assert_eq!(serialized["app"]["id"], "demo");

        let without_ttl: WellKnown = serde_json::from_value(json!({
            "protocolVersion": "0.1",
            "app": {
                "id": "demo",
                "name": "Demo App",
                "origin": "https://demo.example.com"
            },
            "endpoints": {
                "pairStart": "/aslan/pair/start",
                "pairPoll": "/aslan/pair/poll",
                "verificationUri": "/pair",
                "ws": "/aslan/ws"
            },
            "requestedCapabilities": {
                "maxIsolationTier": "tools_only",
                "tools": []
            }
        }))
        .unwrap();
        assert_eq!(without_ttl.max_session_ttl_seconds, None);
        assert!(serde_json::to_value(&without_ttl)
            .unwrap()
            .get("maxSessionTtlSeconds")
            .is_none());

        assert_eq!(format_human_duration(0), "0s");
        assert_eq!(format_human_duration(45), "45s");
        assert_eq!(format_human_duration(60), "1m");
        assert_eq!(format_human_duration(90), "1m 30s");
        assert_eq!(format_human_duration(3600), "1h");
        assert_eq!(format_human_duration(5400), "1h 30m");
        assert_eq!(format_human_duration(86_400), "1d");
        assert_eq!(format_human_duration(90_061), "1d 1h 1m 1s");
    }

    #[test]
    fn poll_status_accepts_rfc8628_and_legacy_aliases_and_expires_at() {
        assert_eq!(
            classify_poll_status("authorization_pending").unwrap(),
            PollOutcome::Pending
        );
        assert_eq!(classify_poll_status("pending").unwrap(), PollOutcome::Pending);
        assert_eq!(
            classify_poll_status("approved").unwrap(),
            PollOutcome::Approved
        );
        assert!(classify_poll_status("access_denied")
            .unwrap_err()
            .to_string()
            .contains("denied"));
        assert!(classify_poll_status("denied")
            .unwrap_err()
            .to_string()
            .contains("denied"));
        assert!(classify_poll_status("expired_token")
            .unwrap_err()
            .to_string()
            .contains("expired"));
        assert!(classify_poll_status("expired")
            .unwrap_err()
            .to_string()
            .contains("expired"));

        let poll: PairPollResponse = serde_json::from_value(json!({
            "status": "approved",
            "connectionId": "conn_ttl",
            "accountSubject": "bob@example.com",
            "origin": "https://demo.example.com",
            "expiresAt": 1798503600000i64
        }))
        .unwrap();
        assert_eq!(poll.expires_at, Some(1798503600000));
    }

    #[test]
    fn safe_default_providers_refuses_silent_controls_host_fallback() {
        use aslan_protocol::{ModelInfo, ProviderInfo};
        let host_only = vec![DiscoveredProvider {
            info: ProviderInfo {
                id: "t3:codex".into(),
                driver: "t3-codex".into(),
                display_name: "T3 Codex".into(),
                isolation_tier: IsolationTier::ControlsHost,
                disclosures: vec![],
                models: vec![ModelInfo {
                    id: "gpt-5.4".into(),
                    label: "GPT 5.4".into(),
                    options: None,
                }],
            },
            available: true,
            ready: true,
            status_detail: "ready".into(),
            binary_path: None,
        }];
        let err = select_safe_default_providers(&host_only).unwrap_err();
        assert!(err.to_string().contains("--providers"));

        let mut mixed = host_only;
        mixed.push(DiscoveredProvider {
            info: ProviderInfo {
                id: "codex".into(),
                driver: "codex".into(),
                display_name: "Codex".into(),
                isolation_tier: IsolationTier::ToolsOnly,
                disclosures: vec![],
                models: vec![ModelInfo {
                    id: "gpt-5.4".into(),
                    label: "GPT 5.4".into(),
                    options: None,
                }],
            },
            available: true,
            ready: true,
            status_detail: "ready".into(),
            binary_path: None,
        });
        assert_eq!(
            select_safe_default_providers(&mixed).unwrap(),
            vec!["codex".to_string()]
        );
    }
}

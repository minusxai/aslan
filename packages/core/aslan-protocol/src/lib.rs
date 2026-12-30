use policy_kernel::{ExecutionProfile, ReadScope, WriteScope};
use serde::{Deserialize, Serialize};
use serde_json::Value;

pub const PROTOCOL_VERSION: &str = "0.1";

/// Canonical JSON-RPC 2.0 error codes defined in `spec/PROTOCOL.md` §7.
pub mod rpc_error {
    pub const INVALID_REQUEST: i64 = -32600;
    pub const METHOD_NOT_FOUND: i64 = -32601;
    pub const INVALID_PARAMS: i64 = -32602;
    pub const UNAUTHORIZED: i64 = -32001;
    pub const FORBIDDEN: i64 = -32002;
    pub const PROVIDER_OR_MODEL_NOT_ALLOWED: i64 = -32003;
    pub const THREAD_NOT_ALLOWED: i64 = -32004;
    pub const THREAD_NOT_FOUND: i64 = -32005;
    pub const STALE_GENERATION: i64 = -32006;
    pub const IDEMPOTENCY_CONFLICT: i64 = -32007;
    pub const TOOL_NOT_ALLOWED: i64 = -32008;
    pub const TURN_EXECUTION_FAILED: i64 = -32010;
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum IsolationTier {
    ToolsOnly,
    ReadsHost,
    ControlsHost,
}

impl IsolationTier {
    pub fn as_str(self) -> &'static str {
        match self {
            IsolationTier::ToolsOnly => "tools_only",
            IsolationTier::ReadsHost => "reads_host",
            IsolationTier::ControlsHost => "controls_host",
        }
    }

    pub fn parse(raw: &str) -> Self {
        match raw {
            "controls_host" => IsolationTier::ControlsHost,
            "reads_host" => IsolationTier::ReadsHost,
            _ => IsolationTier::ToolsOnly,
        }
    }

    pub fn as_profile(self) -> ExecutionProfile {
        match self {
            IsolationTier::ToolsOnly => ExecutionProfile {
                local_reads: ReadScope::None,
                local_writes: WriteScope::None,
                shell: false,
                inherited_tools: false,
                inherited_context: false,
                consumer_tools: true,
            },
            IsolationTier::ReadsHost => ExecutionProfile {
                local_reads: ReadScope::Host,
                local_writes: WriteScope::None,
                shell: false,
                inherited_tools: false,
                inherited_context: true,
                consumer_tools: true,
            },
            IsolationTier::ControlsHost => ExecutionProfile {
                local_reads: ReadScope::Host,
                local_writes: WriteScope::Host,
                shell: true,
                inherited_tools: true,
                inherited_context: true,
                consumer_tools: true,
            },
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelInfo {
    pub id: String,
    pub label: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub options: Option<serde_json::Map<String, Value>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderInfo {
    pub id: String,
    pub driver: String,
    pub display_name: String,
    pub isolation_tier: IsolationTier,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub disclosures: Vec<String>,
    pub models: Vec<ModelInfo>,
}

/// Provider-agnostic summary of a pre-existing local thread that an adapter can expose.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExistingThreadInfo {
    pub id: String,
    pub provider_id: String,
    pub title: String,
    pub model: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub project_title: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub workspace_root: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub status: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub updated_at: String,
    pub isolation_tier: IsolationTier,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolSpec {
    pub name: String,
    pub description: String,
    pub access: String,
    pub input_schema: Value,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WellKnownDoc {
    pub protocol_version: String,
    pub app: WellKnownApp,
    pub endpoints: WellKnownEndpoints,
    pub requested_capabilities: RequestedCapabilities,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WellKnownApp {
    pub id: String,
    pub name: String,
    pub origin: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WellKnownEndpoints {
    pub pair_start: String,
    pub pair_poll: String,
    pub verification_uri: String,
    pub ws: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RequestedCapabilities {
    pub max_isolation_tier: IsolationTier,
    #[serde(default)]
    pub tools: Vec<ToolSpec>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PairStartResponse {
    pub device_code: String,
    pub user_code: String,
    pub verification_uri: String,
    pub expires_in: u64,
    pub interval: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PairPollResponse {
    pub status: String,
    pub connection_id: Option<String>,
    pub account_subject: Option<String>,
    pub origin: Option<String>,
    #[serde(default, rename = "expiresAt")]
    pub expires_at: Option<i64>,
}

/// Canonical message signed with Ed25519 during WSS `auth.verify`.
pub fn auth_challenge_message(origin: &str, connection_id: &str, nonce: &str) -> Vec<u8> {
    format!("aslan-auth-v0.1\n{origin}\n{connection_id}\n{nonce}").into_bytes()
}

/// Strips ANSI/control characters before displaying untrusted consumer strings in a terminal.
pub fn sanitize_terminal_text(input: &str, max_len: usize) -> String {
    let cleaned: String = input
        .chars()
        .filter(|c| !c.is_control() || *c == ' ')
        .take(max_len)
        .collect();
    cleaned.trim().to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sanitizes_terminal_control_sequences() {
        let dirty = "Evil\x1b[31mApp\r\n\x07";
        assert_eq!(sanitize_terminal_text(dirty, 64), "Evil[31mApp");
    }

    #[test]
    fn isolation_tier_round_trips() {
        for tier in [
            IsolationTier::ToolsOnly,
            IsolationTier::ReadsHost,
            IsolationTier::ControlsHost,
        ] {
            assert_eq!(IsolationTier::parse(tier.as_str()), tier);
        }
        assert_eq!(IsolationTier::parse("unknown"), IsolationTier::ToolsOnly);
    }

    #[test]
    fn auth_challenge_format_is_canonical() {
        let msg = auth_challenge_message("https://app.example", "conn_1", "abc");
        assert_eq!(
            String::from_utf8(msg).unwrap(),
            "aslan-auth-v0.1\nhttps://app.example\nconn_1\nabc"
        );
    }

    #[test]
    fn pair_poll_response_deserializes_rfc8628_and_expires_at() {
        let pending: PairPollResponse =
            serde_json::from_str(r#"{"status":"authorization_pending"}"#).unwrap();
        assert_eq!(pending.status, "authorization_pending");
        assert_eq!(pending.expires_at, None);

        let approved: PairPollResponse = serde_json::from_str(
            r#"{"status":"approved","connectionId":"conn_1","accountSubject":"alice@example.com","origin":"https://app.example","expiresAt":1798503600000}"#,
        )
        .unwrap();
        assert_eq!(approved.status, "approved");
        assert_eq!(approved.connection_id.as_deref(), Some("conn_1"));
        assert_eq!(approved.expires_at, Some(1798503600000));
    }
}

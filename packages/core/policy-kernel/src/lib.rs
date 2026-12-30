//! Pure, zero-dependency authorization, capability-containment, revocation, and
//! turn-lifecycle policy kernel for Aslan.
//!
//! Written in the safe Rust subset supported by Charon + Aeneas so its exact
//! production implementation is translated to Lean 4 and machine-checked.

#[derive(Clone, Copy, PartialEq, Eq)]
#[cfg_attr(test, derive(Debug))]
pub enum ConnectionStatus {
    Pending,
    Active,
    Paused,
    Revoked,
}

#[derive(Clone, Copy, PartialEq, Eq)]
#[cfg_attr(test, derive(Debug))]
pub enum ReadScope {
    None,
    WorkspaceOnly,
    Host,
}

#[derive(Clone, Copy, PartialEq, Eq)]
#[cfg_attr(test, derive(Debug))]
pub enum WriteScope {
    None,
    WorkspaceOnly,
    Host,
}

/// Explicit capability facts for an adapter/provider execution profile.
#[derive(Clone, Copy, PartialEq, Eq)]
#[cfg_attr(test, derive(Debug))]
pub struct ExecutionProfile {
    pub local_reads: ReadScope,
    pub local_writes: WriteScope,
    pub shell: bool,
    pub inherited_tools: bool,
    pub inherited_context: bool,
    pub consumer_tools: bool,
}

#[derive(Clone, Copy, PartialEq, Eq)]
#[cfg_attr(test, derive(Debug))]
pub enum ActionKind {
    AdvertiseModel,
    CreateThread,
    StartTurn,
    CancelTurn,
    ReadHistory,
    ListThreads,
    InvokeConsumerTool,
    AnswerQuestion,
    /// Remote consumers may NEVER approve local OS/filesystem permissions.
    ApproveLocalPermission,
    /// Remote consumers may NEVER widen their own grant policy.
    WidenPolicy,
}

#[derive(Clone, Copy, PartialEq, Eq)]
#[cfg_attr(test, derive(Debug))]
pub struct GrantRecord {
    pub connection_id: u64,
    pub status: ConnectionStatus,
    pub grant_generation: u64,
    pub max_profile: ExecutionProfile,
    pub allow_consumer_tools: bool,
    pub allow_existing_threads: bool,
}

#[derive(Clone, Copy, PartialEq, Eq)]
#[cfg_attr(test, derive(Debug))]
pub struct AuthRequest {
    pub caller_connection_id: u64,
    pub presented_generation: u64,
    pub has_thread_owner: bool,
    pub thread_owner_connection_id: u64,
    pub is_existing_thread: bool,
    pub existing_thread_allowed: bool,
    pub action: ActionKind,
    pub provider_allowed: bool,
    pub model_allowed: bool,
    pub tool_allowed: bool,
    pub requested_profile: ExecutionProfile,
}

#[derive(Clone, Copy, PartialEq, Eq)]
#[cfg_attr(test, derive(Debug))]
pub enum DenyReason {
    ForbiddenRemoteEscalation,
    Revoked,
    NotActive,
    StaleGeneration,
    CrossConnection,
    ExistingThreadNotAllowed,
    ProviderOrModelNotAllowed,
    ProfileExceedsGrant,
    ToolNotAllowed,
}

/// Unforgeable authorization witness returned ONLY by `authorize`.
/// Private fields bind runtime side effects (spawning turns, reading history,
/// dispatching consumer tool calls) to the verified policy kernel.
#[derive(Clone, Copy, PartialEq, Eq)]
#[cfg_attr(test, derive(Debug))]
pub struct Permit {
    connection_id: u64,
    grant_generation: u64,
    action: ActionKind,
}

impl Permit {
    pub fn connection_id(self) -> u64 {
        self.connection_id
    }

    pub fn grant_generation(self) -> u64 {
        self.grant_generation
    }

    pub fn action(self) -> ActionKind {
        self.action
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
#[cfg_attr(test, derive(Debug))]
pub enum AuthDecision {
    Allowed(Permit),
    Denied(DenyReason),
}

#[derive(Clone, Copy, PartialEq, Eq)]
#[cfg_attr(test, derive(Debug))]
pub enum SocketTransition {
    Keep,
    Pause,
    Disconnect,
}

#[derive(Clone, Copy, PartialEq, Eq)]
#[cfg_attr(test, derive(Debug))]
pub enum TurnStatus {
    Queued,
    Running,
    WaitingInput,
    Completed,
    Failed,
    Cancelled,
    Interrupted,
}

pub fn read_scope_rank(s: ReadScope) -> u64 {
    match s {
        ReadScope::None => 0,
        ReadScope::WorkspaceOnly => 1,
        ReadScope::Host => 2,
    }
}

pub fn write_scope_rank(s: WriteScope) -> u64 {
    match s {
        WriteScope::None => 0,
        WriteScope::WorkspaceOnly => 1,
        WriteScope::Host => 2,
    }
}

pub fn read_scope_leq(a: ReadScope, b: ReadScope) -> bool {
    read_scope_rank(a) <= read_scope_rank(b)
}

pub fn write_scope_leq(a: WriteScope, b: WriteScope) -> bool {
    write_scope_rank(a) <= write_scope_rank(b)
}

pub fn bool_leq(a: bool, b: bool) -> bool {
    !a || b
}

/// True iff every capability requested in `req` is contained within `max`.
pub fn profile_contained(req: ExecutionProfile, max: ExecutionProfile) -> bool {
    read_scope_leq(req.local_reads, max.local_reads)
        && write_scope_leq(req.local_writes, max.local_writes)
        && bool_leq(req.shell, max.shell)
        && bool_leq(req.inherited_tools, max.inherited_tools)
        && bool_leq(req.inherited_context, max.inherited_context)
        && bool_leq(req.consumer_tools, max.consumer_tools)
}

/// True iff `narrow` is a strict or equal narrowing of `wide`.
pub fn policy_narrowed(narrow: GrantRecord, wide: GrantRecord) -> bool {
    narrow.connection_id == wide.connection_id
        && narrow.grant_generation == wide.grant_generation
        && narrow.status == wide.status
        && profile_contained(narrow.max_profile, wide.max_profile)
        && bool_leq(narrow.allow_consumer_tools, wide.allow_consumer_tools)
        && bool_leq(narrow.allow_existing_threads, wide.allow_existing_threads)
}

pub fn is_forbidden_remote_action(action: ActionKind) -> bool {
    match action {
        ActionKind::ApproveLocalPermission | ActionKind::WidenPolicy => true,
        _ => false,
    }
}

pub fn requires_model_check(action: ActionKind) -> bool {
    match action {
        ActionKind::AdvertiseModel | ActionKind::CreateThread | ActionKind::StartTurn => true,
        _ => false,
    }
}

pub fn requires_tool_check(action: ActionKind) -> bool {
    match action {
        ActionKind::InvokeConsumerTool => true,
        _ => false,
    }
}

/// Canonical authorization function for every bridge operation.
pub fn authorize(grant: GrantRecord, req: AuthRequest) -> AuthDecision {
    if is_forbidden_remote_action(req.action) {
        return AuthDecision::Denied(DenyReason::ForbiddenRemoteEscalation);
    }

    match grant.status {
        ConnectionStatus::Revoked => return AuthDecision::Denied(DenyReason::Revoked),
        ConnectionStatus::Pending | ConnectionStatus::Paused => {
            return AuthDecision::Denied(DenyReason::NotActive);
        }
        ConnectionStatus::Active => {}
    }

    if req.caller_connection_id != grant.connection_id {
        return AuthDecision::Denied(DenyReason::CrossConnection);
    }

    if req.presented_generation != grant.grant_generation {
        return AuthDecision::Denied(DenyReason::StaleGeneration);
    }

    if req.has_thread_owner && req.thread_owner_connection_id != grant.connection_id {
        return AuthDecision::Denied(DenyReason::CrossConnection);
    }

    if req.is_existing_thread {
        if !grant.allow_existing_threads || !req.existing_thread_allowed {
            return AuthDecision::Denied(DenyReason::ExistingThreadNotAllowed);
        }
    }

    if requires_model_check(req.action) {
        if !req.provider_allowed || !req.model_allowed {
            return AuthDecision::Denied(DenyReason::ProviderOrModelNotAllowed);
        }
        if !profile_contained(req.requested_profile, grant.max_profile) {
            return AuthDecision::Denied(DenyReason::ProfileExceedsGrant);
        }
    }

    if requires_tool_check(req.action) {
        if !grant.allow_consumer_tools || !req.tool_allowed {
            return AuthDecision::Denied(DenyReason::ToolNotAllowed);
        }
    }

    AuthDecision::Allowed(Permit {
        connection_id: grant.connection_id,
        grant_generation: grant.grant_generation,
        action: req.action,
    })
}

/// Live-socket fencing transition when a grant's status or generation changes.
pub fn socket_transition(
    status: ConnectionStatus,
    socket_generation: u64,
    grant_generation: u64,
) -> SocketTransition {
    match status {
        ConnectionStatus::Revoked | ConnectionStatus::Pending => SocketTransition::Disconnect,
        ConnectionStatus::Paused => {
            if socket_generation != grant_generation {
                SocketTransition::Disconnect
            } else {
                SocketTransition::Pause
            }
        }
        ConnectionStatus::Active => {
            if socket_generation != grant_generation {
                SocketTransition::Disconnect
            } else {
                SocketTransition::Keep
            }
        }
    }
}

pub fn turn_is_terminal(status: TurnStatus) -> bool {
    match status {
        TurnStatus::Completed
        | TurnStatus::Failed
        | TurnStatus::Cancelled
        | TurnStatus::Interrupted => true,
        TurnStatus::Queued | TurnStatus::Running | TurnStatus::WaitingInput => false,
    }
}

/// Monotonic turn state transition with terminal-state absorption.
/// Once a turn reaches Completed, Failed, Cancelled, or Interrupted, no late
/// event can move it back to Queued, Running, or WaitingInput.
pub fn transition_turn(current: TurnStatus, next: TurnStatus) -> TurnStatus {
    if turn_is_terminal(current) {
        return current;
    }
    match current {
        TurnStatus::Queued => match next {
            TurnStatus::Queued
            | TurnStatus::Running
            | TurnStatus::Failed
            | TurnStatus::Cancelled
            | TurnStatus::Interrupted => next,
            TurnStatus::WaitingInput | TurnStatus::Completed => current,
        },
        TurnStatus::Running => match next {
            TurnStatus::Queued => current,
            _ => next,
        },
        TurnStatus::WaitingInput => match next {
            TurnStatus::Queued => current,
            _ => next,
        },
        _ => current,
    }
}

/// Helper profile for default `tools_only` grants (no local FS, no shell).
pub fn tools_only_profile() -> ExecutionProfile {
    ExecutionProfile {
        local_reads: ReadScope::None,
        local_writes: WriteScope::None,
        shell: false,
        inherited_tools: false,
        inherited_context: false,
        consumer_tools: true,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn active_grant() -> GrantRecord {
        GrantRecord {
            connection_id: 42,
            status: ConnectionStatus::Active,
            grant_generation: 3,
            max_profile: tools_only_profile(),
            allow_consumer_tools: true,
            allow_existing_threads: false,
        }
    }

    fn base_req(action: ActionKind) -> AuthRequest {
        AuthRequest {
            caller_connection_id: 42,
            presented_generation: 3,
            has_thread_owner: true,
            thread_owner_connection_id: 42,
            is_existing_thread: false,
            existing_thread_allowed: false,
            action,
            provider_allowed: true,
            model_allowed: true,
            tool_allowed: true,
            requested_profile: tools_only_profile(),
        }
    }

    #[test]
    fn allows_valid_tools_only_turn() {
        let dec = authorize(active_grant(), base_req(ActionKind::StartTurn));
        match dec {
            AuthDecision::Allowed(p) => {
                assert_eq!(p.connection_id(), 42);
                assert_eq!(p.grant_generation(), 3);
                assert_eq!(p.action(), ActionKind::StartTurn);
            }
            AuthDecision::Denied(r) => panic!("expected allowed, got {:?}", r),
        }
    }

    #[test]
    fn denies_cross_connection_thread_access() {
        let mut req = base_req(ActionKind::ReadHistory);
        req.thread_owner_connection_id = 99;
        assert_eq!(
            authorize(active_grant(), req),
            AuthDecision::Denied(DenyReason::CrossConnection)
        );
    }

    #[test]
    fn denies_existing_thread_unless_explicitly_exposed() {
        let mut req = base_req(ActionKind::StartTurn);
        req.has_thread_owner = false;
        req.is_existing_thread = true;
        req.existing_thread_allowed = true;
        // Grant does not allow existing threads -> denied.
        assert_eq!(
            authorize(active_grant(), req),
            AuthDecision::Denied(DenyReason::ExistingThreadNotAllowed)
        );

        let mut grant = active_grant();
        grant.allow_existing_threads = true;
        // Thread not on allowlist -> denied.
        req.existing_thread_allowed = false;
        assert_eq!(
            authorize(grant, req),
            AuthDecision::Denied(DenyReason::ExistingThreadNotAllowed)
        );

        // Both grant flag and thread allowlist hold -> allowed.
        req.existing_thread_allowed = true;
        assert!(matches!(authorize(grant, req), AuthDecision::Allowed(_)));
    }

    #[test]
    fn denies_remote_permission_approval_unconditionally() {
        assert_eq!(
            authorize(active_grant(), base_req(ActionKind::ApproveLocalPermission)),
            AuthDecision::Denied(DenyReason::ForbiddenRemoteEscalation)
        );
        assert_eq!(
            authorize(active_grant(), base_req(ActionKind::WidenPolicy)),
            AuthDecision::Denied(DenyReason::ForbiddenRemoteEscalation)
        );
    }

    #[test]
    fn denies_shell_or_host_reads_under_tools_only() {
        let mut req = base_req(ActionKind::CreateThread);
        req.requested_profile.local_reads = ReadScope::Host;
        assert_eq!(
            authorize(active_grant(), req),
            AuthDecision::Denied(DenyReason::ProfileExceedsGrant)
        );
    }

    #[test]
    fn revoked_and_stale_generation_disconnect_and_deny() {
        let mut g = active_grant();
        g.status = ConnectionStatus::Revoked;
        assert_eq!(
            authorize(g, base_req(ActionKind::StartTurn)),
            AuthDecision::Denied(DenyReason::Revoked)
        );
        assert_eq!(
            socket_transition(ConnectionStatus::Revoked, 3, 3),
            SocketTransition::Disconnect
        );
        assert_eq!(
            socket_transition(ConnectionStatus::Active, 2, 3),
            SocketTransition::Disconnect
        );
    }

    #[test]
    fn terminal_turns_absorb_late_events() {
        for term in [
            TurnStatus::Completed,
            TurnStatus::Failed,
            TurnStatus::Cancelled,
            TurnStatus::Interrupted,
        ] {
            assert_eq!(transition_turn(term, TurnStatus::Running), term);
            assert_eq!(transition_turn(term, TurnStatus::WaitingInput), term);
        }
    }
}

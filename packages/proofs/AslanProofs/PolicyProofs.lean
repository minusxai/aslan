import AslanProofs.PolicyKernel

open Aeneas Aeneas.Std Result
open policy_kernel

namespace AslanProofs.PolicyProofs

/-!
# Formal Authorization, Isolation, Revocation, Existing-Thread & Turn-Lifecycle Proofs for Aslan's Rust `policy-kernel`

Every theorem below is machine-checked directly against `PolicyKernel.lean`,
automatically translated from `packages/core/policy-kernel/src/lib.rs` via Charon + Aeneas.
-/

deriving instance DecidableEq for ConnectionStatus
deriving instance DecidableEq for ReadScope
deriving instance DecidableEq for WriteScope
deriving instance DecidableEq for ActionKind
deriving instance DecidableEq for DenyReason
deriving instance DecidableEq for SocketTransition
deriving instance DecidableEq for TurnStatus

@[local simp] private theorem connection_status_eq (a b : ConnectionStatus) :
    ConnectionStatus.Insts.CoreCmpPartialEqConnectionStatus.eq a b = ok (decide (a = b)) := by
  cases a <;> cases b <;>
    simp [ConnectionStatus.Insts.CoreCmpPartialEqConnectionStatus.eq, ConnectionStatus.read_discriminant]

private theorem read_scope_leq_total (a b : ReadScope) :
    ∃ r, read_scope_leq a b = ok r := by
  cases a <;> cases b <;> simp [read_scope_leq, read_scope_rank]

private theorem write_scope_leq_total (a b : WriteScope) :
    ∃ w, write_scope_leq a b = ok w := by
  cases a <;> cases b <;> simp [write_scope_leq, write_scope_rank]

private theorem bool_leq_total (a b : Bool) :
    ∃ x, bool_leq a b = ok x := by
  cases a <;> cases b <;> simp [bool_leq]

@[local simp] private theorem read_scope_leq_trans (a b c : ReadScope)
    (h1 : read_scope_leq a b = ok true) (h2 : read_scope_leq b c = ok true) :
    read_scope_leq a c = ok true := by
  cases a <;> cases b <;> cases c <;>
    simp_all [read_scope_leq, read_scope_rank]

@[local simp] private theorem write_scope_leq_trans (a b c : WriteScope)
    (h1 : write_scope_leq a b = ok true) (h2 : write_scope_leq b c = ok true) :
    write_scope_leq a c = ok true := by
  cases a <;> cases b <;> cases c <;>
    simp_all [write_scope_leq, write_scope_rank]

@[local simp] private theorem bool_leq_trans (a b c : Bool)
    (h1 : bool_leq a b = ok true) (h2 : bool_leq b c = ok true) :
    bool_leq a c = ok true := by
  cases a <;> cases b <;> cases c <;> simp_all [bool_leq]

private theorem profile_contained_total (a b : ExecutionProfile) :
    ∃ c, profile_contained a b = ok c := by
  obtain ⟨r, hr⟩ := read_scope_leq_total a.local_reads b.local_reads
  obtain ⟨w, hw⟩ := write_scope_leq_total a.local_writes b.local_writes
  obtain ⟨sh, hsh⟩ := bool_leq_total a.shell b.shell
  obtain ⟨it, hit⟩ := bool_leq_total a.inherited_tools b.inherited_tools
  obtain ⟨ic, hic⟩ := bool_leq_total a.inherited_context b.inherited_context
  obtain ⟨ct, hct⟩ := bool_leq_total a.consumer_tools b.consumer_tools
  unfold profile_contained
  cases r
  · exact ⟨false, by simp [hr]⟩
  · cases w
    · exact ⟨false, by simp [hr, hw]⟩
    · cases sh
      · exact ⟨false, by simp [hr, hw, hsh]⟩
      · cases it
        · exact ⟨false, by simp [hr, hw, hsh, hit]⟩
        · cases ic
          · exact ⟨false, by simp [hr, hw, hsh, hit, hic]⟩
          · exact ⟨ct, by simp [hr, hw, hsh, hit, hic, hct]⟩

private theorem profile_contained_unpack (x y : ExecutionProfile)
    (h : profile_contained x y = ok true) :
    read_scope_leq x.local_reads y.local_reads = ok true ∧
    write_scope_leq x.local_writes y.local_writes = ok true ∧
    bool_leq x.shell y.shell = ok true ∧
    bool_leq x.inherited_tools y.inherited_tools = ok true ∧
    bool_leq x.inherited_context y.inherited_context = ok true ∧
    bool_leq x.consumer_tools y.consumer_tools = ok true := by
  obtain ⟨r, hr⟩ := read_scope_leq_total x.local_reads y.local_reads
  obtain ⟨w, hw⟩ := write_scope_leq_total x.local_writes y.local_writes
  obtain ⟨sh, hsh⟩ := bool_leq_total x.shell y.shell
  obtain ⟨it, hit⟩ := bool_leq_total x.inherited_tools y.inherited_tools
  obtain ⟨ic, hic⟩ := bool_leq_total x.inherited_context y.inherited_context
  obtain ⟨ct, hct⟩ := bool_leq_total x.consumer_tools y.consumer_tools
  unfold profile_contained at h
  cases r <;> simp [hr] at h
  cases w <;> simp [hw] at h
  cases sh <;> simp [hsh] at h
  cases it <;> simp [hit] at h
  cases ic <;> simp [hic] at h
  exact ⟨hr, hw, hsh, hit, hic, h⟩

/-- Helper: capability containment on `ExecutionProfile` is transitive. -/
theorem profile_contained_trans (a b c : ExecutionProfile)
    (hab : profile_contained a b = ok true)
    (hbc : profile_contained b c = ok true) :
    profile_contained a c = ok true := by
  obtain ⟨h1r, h1w, h1sh, h1it, h1ic, h1ct⟩ := profile_contained_unpack a b hab
  obtain ⟨h2r, h2w, h2sh, h2it, h2ic, h2ct⟩ := profile_contained_unpack b c hbc
  simp [profile_contained,
    read_scope_leq_trans _ _ _ h1r h2r,
    write_scope_leq_trans _ _ _ h1w h2w,
    bool_leq_trans _ _ _ h1sh h2sh,
    bool_leq_trans _ _ _ h1it h2it,
    bool_leq_trans _ _ _ h1ic h2ic,
    bool_leq_trans _ _ _ h1ct h2ct]

private theorem is_forbidden_total (a : ActionKind) :
    ∃ b, is_forbidden_remote_action a = ok b := by
  cases a <;> exact ⟨_, rfl⟩

private theorem requires_model_total (a : ActionKind) :
    ∃ b, requires_model_check a = ok b := by
  cases a <;> exact ⟨_, rfl⟩

private theorem requires_tool_total (a : ActionKind) :
    ∃ b, requires_tool_check a = ok b := by
  cases a <;> exact ⟨_, rfl⟩

/-- Core characterization: `authorize grant req = ok (Allowed p)` iff every guard holds. -/
theorem authorize_allowed_iff (grant : GrantRecord) (req : AuthRequest) (p : Permit) :
    authorize grant req = ok (AuthDecision.Allowed p) ↔
      is_forbidden_remote_action req.action = ok false ∧
      grant.status = ConnectionStatus.Active ∧
      req.caller_connection_id = grant.connection_id ∧
      req.presented_generation = grant.grant_generation ∧
      (req.has_thread_owner = true → req.thread_owner_connection_id = grant.connection_id) ∧
      (req.is_existing_thread = true →
        grant.allow_existing_threads = true ∧ req.existing_thread_allowed = true) ∧
      (requires_model_check req.action = ok true →
        req.provider_allowed = true ∧ req.model_allowed = true ∧
        profile_contained req.requested_profile grant.max_profile = ok true) ∧
      (requires_tool_check req.action = ok true →
        grant.allow_consumer_tools = true ∧ req.tool_allowed = true) ∧
      p = { connection_id := grant.connection_id, grant_generation := grant.grant_generation, action := req.action } := by
  rcases grant with ⟨gcid, gstat, ggen, gprof, gtools, gext⟩
  rcases req with ⟨rcid, rgen, rhas, rown, risext, rextok, ract, rpa, rma, rta, rprof⟩
  obtain ⟨bf, hbf⟩ := is_forbidden_total ract
  obtain ⟨bm, hbm⟩ := requires_model_total ract
  obtain ⟨bt, hbt⟩ := requires_tool_total ract
  obtain ⟨bp, hbp⟩ := profile_contained_total rprof gprof
  unfold authorize
  simp only [hbf]
  cases bf
  · cases gstat
    · simp
    · simp only
      by_cases hcid : rcid = gcid
      · have hcid_ne : (rcid != gcid) = false := by simp [hcid]
        simp only [hcid_ne, Bool.false_eq_true, ↓reduceIte]
        by_cases hgen : rgen = ggen
        · have hgen_ne : (rgen != ggen) = false := by simp [hgen]
          simp only [hgen_ne, Bool.false_eq_true, ↓reduceIte]
          cases rhas
          · simp only [Bool.false_eq_true, ↓reduceIte]
            cases risext
            · simp only [Bool.false_eq_true, ↓reduceIte, hbm]
              cases bm <;> cases bt <;> cases bp <;>
                cases rpa <;> cases rma <;> cases gtools <;> cases rta <;>
                simp [hbt, hbp, hcid, hgen, eq_comm]
            · cases gext <;> cases rextok
              · simp
              · simp
              · simp
              · simp only [↓reduceIte, hbm]
                cases bm <;> cases bt <;> cases bp <;>
                  cases rpa <;> cases rma <;> cases gtools <;> cases rta <;>
                  simp [hbt, hbp, hcid, hgen, eq_comm]
          · simp only [↓reduceIte]
            by_cases hown : rown = gcid
            · have hown_ne : (rown != gcid) = false := by simp [hown]
              simp only [hown_ne, Bool.false_eq_true, ↓reduceIte]
              cases risext
              · simp only [Bool.false_eq_true, ↓reduceIte, hbm]
                cases bm <;> cases bt <;> cases bp <;>
                  cases rpa <;> cases rma <;> cases gtools <;> cases rta <;>
                  simp [hbt, hbp, hcid, hgen, hown, eq_comm]
              · cases gext <;> cases rextok
                · simp
                · simp
                · simp
                · simp only [↓reduceIte, hbm]
                  cases bm <;> cases bt <;> cases bp <;>
                    cases rpa <;> cases rma <;> cases gtools <;> cases rta <;>
                    simp [hbt, hbp, hcid, hgen, hown, eq_comm]
            · have hown_ne : (rown != gcid) = true := by simp [bne_iff_ne, hown]
              simp [hown_ne, hown]
        · have hgen_ne : (rgen != ggen) = true := by simp [bne_iff_ne, hgen]
          simp [hgen_ne, hgen]
      · have hcid_ne : (rcid != gcid) = true := by simp [bne_iff_ne, hcid]
        simp [hcid_ne, hcid]
    · simp
    · simp
  · simp

/-- 1. Remote consumers can NEVER approve local OS/FS permissions or widen policy. -/
theorem forbidden_remote_actions_always_denied
    (grant : GrantRecord) (req : AuthRequest)
    (hforbid : req.action = ActionKind.ApproveLocalPermission ∨ req.action = ActionKind.WidenPolicy) :
    authorize grant req = ok (AuthDecision.Denied DenyReason.ForbiddenRemoteEscalation) := by
  rcases hforbid with h | h <;> simp [authorize, is_forbidden_remote_action, h]

/-- 2. A revoked grant can NEVER produce a `Permit` for any request. -/
theorem revoked_grant_never_allowed
    (grant : GrantRecord) (req : AuthRequest) (p : Permit)
    (hrev : grant.status = ConnectionStatus.Revoked) :
    authorize grant req ≠ ok (AuthDecision.Allowed p) := by
  intro hok
  have h := (authorize_allowed_iff grant req p).mp hok
  rw [hrev] at h
  exact absurd h.2.1 (by decide)

/-- 3. A revoked grant ALWAYS disconnects its live WebSocket. -/
theorem revoked_socket_always_disconnects
    (socket_gen grant_gen : Std.U64) :
    socket_transition ConnectionStatus.Revoked socket_gen grant_gen = ok SocketTransition.Disconnect := by
  simp [socket_transition]

/-- 4. Stale grant generations ALWAYS fail authorization and disconnect live sockets. -/
theorem stale_generation_never_allowed
    (grant : GrantRecord) (req : AuthRequest) (p : Permit)
    (hstale : req.presented_generation ≠ grant.grant_generation) :
    authorize grant req ≠ ok (AuthDecision.Allowed p) := by
  intro hok
  exact hstale ((authorize_allowed_iff grant req p).mp hok).2.2.2.1

theorem stale_generation_socket_disconnects
    (status : ConnectionStatus) (socket_gen grant_gen : Std.U64)
    (hstale : socket_gen ≠ grant_gen) :
    socket_transition status socket_gen grant_gen = ok SocketTransition.Disconnect := by
  have hne : (socket_gen != grant_gen) = true := by simp [bne_iff_ne, hstale]
  cases status <;> simp [socket_transition, hne]

/-- 5. Cross-connection isolation: a caller with a different `connection_id` can never be authorized. -/
theorem connection_isolation_caller
    (grant : GrantRecord) (req : AuthRequest) (p : Permit)
    (hdiff : req.caller_connection_id ≠ grant.connection_id) :
    authorize grant req ≠ ok (AuthDecision.Allowed p) := by
  intro hok
  exact hdiff ((authorize_allowed_iff grant req p).mp hok).2.2.1

/-- 6. Thread-owner isolation: a connection can never access a thread owned by a different connection. -/
theorem connection_isolation_thread_owner
    (grant : GrantRecord) (req : AuthRequest) (p : Permit)
    (hhas : req.has_thread_owner = true)
    (hdiff : req.thread_owner_connection_id ≠ grant.connection_id) :
    authorize grant req ≠ ok (AuthDecision.Allowed p) := by
  intro hok
  exact hdiff (((authorize_allowed_iff grant req p).mp hok).2.2.2.2.1 hhas)

/-- 7. Existing-thread default-deny: pre-existing local threads are NEVER authorized unless
    both the grant enables existing-thread access AND the specific thread is allowlisted. -/
theorem existing_thread_default_deny
    (grant : GrantRecord) (req : AuthRequest) (p : Permit)
    (hisext : req.is_existing_thread = true)
    (hdenied : grant.allow_existing_threads = false ∨ req.existing_thread_allowed = false) :
    authorize grant req ≠ ok (AuthDecision.Allowed p) := by
  intro hok
  have hext := ((authorize_allowed_iff grant req p).mp hok).2.2.2.2.2.1 hisext
  rcases hdenied with hg | hr
  · rw [hg] at hext; exact absurd hext.1 (by decide)
  · rw [hr] at hext; exact absurd hext.2 (by decide)

/-- 8. Soundness of `Permit`: any returned `Permit` binds the exact active connection, generation, and action. -/
theorem permit_soundness
    (grant : GrantRecord) (req : AuthRequest) (p : Permit)
    (hok : authorize grant req = ok (AuthDecision.Allowed p)) :
    grant.status = ConnectionStatus.Active ∧
    p.connection_id = grant.connection_id ∧
    p.grant_generation = grant.grant_generation ∧
    p.action = req.action ∧
    req.caller_connection_id = grant.connection_id ∧
    req.presented_generation = grant.grant_generation := by
  obtain ⟨_, hs, hcid, hgen, _, _, _, _, hp⟩ := (authorize_allowed_iff grant req p).mp hok
  subst hp
  exact ⟨hs, rfl, rfl, rfl, hcid, hgen⟩

/-- 9. Capability monotonicity: narrowing a grant policy can NEVER authorize an action previously denied. -/
theorem capability_monotonicity
    (narrow wide : GrantRecord) (req : AuthRequest) (p : Permit)
    (hnarrow : policy_narrowed narrow wide = ok true)
    (hallow : authorize narrow req = ok (AuthDecision.Allowed p)) :
    authorize wide req = ok (AuthDecision.Allowed p) := by
  unfold policy_narrowed at hnarrow
  by_cases hcid : narrow.connection_id = wide.connection_id
  · by_cases hgen : narrow.grant_generation = wide.grant_generation
    · by_cases hst : narrow.status = wide.status
      · obtain ⟨bprof, hprof⟩ := profile_contained_total narrow.max_profile wide.max_profile
        obtain ⟨btools, htools_eq⟩ := bool_leq_total narrow.allow_consumer_tools wide.allow_consumer_tools
        obtain ⟨bext, hext_eq⟩ := bool_leq_total narrow.allow_existing_threads wide.allow_existing_threads
        cases bprof
        · simp [hcid, hgen, connection_status_eq, hst, hprof] at hnarrow
        · cases btools
          · simp [hcid, hgen, connection_status_eq, hst, hprof, htools_eq] at hnarrow
          · cases bext
            · simp [hcid, hgen, connection_status_eq, hst, hprof, htools_eq, hext_eq] at hnarrow
            · have htools : narrow.allow_consumer_tools = true → wide.allow_consumer_tools = true := by
                intro hnt
                cases hn : narrow.allow_consumer_tools <;> cases hw : wide.allow_consumer_tools <;>
                  simp [bool_leq, hn, hw] at htools_eq hnt ⊢
              have hext : narrow.allow_existing_threads = true → wide.allow_existing_threads = true := by
                intro hne
                cases hn : narrow.allow_existing_threads <;> cases hw : wide.allow_existing_threads <;>
                  simp [bool_leq, hn, hw] at hext_eq hne ⊢
              obtain ⟨hf, hs, hc, hg, ho, hxe, hm, ht, hp⟩ := (authorize_allowed_iff narrow req p).mp hallow
              refine (authorize_allowed_iff wide req p).mpr ?_
              refine ⟨hf, ?_, ?_, ?_, ?_, ?_, ?_, ?_, ?_⟩
              · rw [← hst]; exact hs
              · rw [← hcid]; exact hc
              · rw [← hgen]; exact hg
              · intro hhas; rw [← hcid]; exact ho hhas
              · intro hisext
                obtain ⟨hne, hre⟩ := hxe hisext
                exact ⟨hext hne, hre⟩
              · intro hmc
                obtain ⟨hpa, hma, hpc⟩ := hm hmc
                exact ⟨hpa, hma, profile_contained_trans _ _ _ hpc hprof⟩
              · intro htc
                obtain ⟨hnt, hta⟩ := ht htc
                exact ⟨htools hnt, hta⟩
              · rw [← hcid, ← hgen]; exact hp
      · simp [hcid, hgen, connection_status_eq, hst] at hnarrow
    · simp [hcid, hgen] at hnarrow
  · simp [hcid] at hnarrow

/-- 10. Terminal turn absorption: once Completed/Failed/Cancelled/Interrupted, no late event can leave that state. -/
theorem terminal_turn_absorption
    (current next : TurnStatus)
    (hterm : turn_is_terminal current = ok true) :
    transition_turn current next = ok current := by
  cases current <;> simp_all [turn_is_terminal, transition_turn]

end AslanProofs.PolicyProofs

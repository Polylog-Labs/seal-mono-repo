import SealPool.SettlementRoots

/-!
# The state transition of a successful consolidation

The contract consumes all eight public nullifiers and appends one commitment.
The ledger does not touch any reserve, liability or payment. These facts use
only settlement and reachability, independently of the proof checker and the
ghost opening supplied to the transition.
-/

namespace SealPool.Consolidation

variable {D : Type} [DecidableEq D] {dep : Deployment D} {env : Env} {s s' : State D}
  {st : ConsStmt D} {relayer memoHash hint expiry now : Nat} {w : ConsWitness D}

structure Effects (dep : Deployment D) (env : Env) (s s' : State D)
    (st : ConsStmt D) (relayer memoHash hint expiry : Nat) (w : ConsWitness D) : Prop where
  enabled : dep.consolidateEnabled = true
  deadline : env.now ≤ expiry
  context : st.ctx = dep.ctxHash ⟨0, relayer, 0, 0, memoHash, hint, expiry⟩
  scope : st.scope = dep.scope
  root : PrefixRoot dep.H s.leaves st.root
  count : st.nf.length = 8
  distinct : st.nf.Nodup
  fresh : ∀ n ∈ st.nf, s.nullifierSpent n = false
  spent : s'.nullifierSpent = mark s.nullifierSpent st.nf
  leaves : s'.leaves = s.leaves ++ [st.cmOut]
  log : s'.accepted = s.accepted ++ [.cons st w env.now]
  shares : s'.totalShares = s.totalShares
  positions : s'.registered = s.registered
  balances : s'.bal = s.bal
  reserves : s'.aBal = s.aBal
  credits : s'.pending = s.pending
  payments : s'.payments = s.payments

theorem effects (reach : Reachable dep now s)
    (run : ConsStep dep env s st relayer memoHash hint expiry w s') :
    Effects dep env s s' st relayer memoHash hint expiry w := by
  obtain ⟨enabled, deadline, context, scope, count, root, distinct, fresh, settle⟩ := run
  have prefixRoot := (SettlementRoots.reachable reach).selected root
  unfold insertLeaves at settle
  split at settle
  · simp only [Option.map_some, Option.some.injEq] at settle
    subst s'
    exact ⟨enabled, deadline, context, scope, prefixRoot, count, distinct, fresh,
      rfl, rfl, rfl, rfl, rfl, rfl, rfl, rfl, rfl⟩
  · cases settle

end SealPool.Consolidation

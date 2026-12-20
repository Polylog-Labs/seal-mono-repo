import SealPool.DirectEffects

/-!
# Private RFQ settlement (§4.4, RfqAdapter.sol)

One call of settle runs the maker leg and then the taker leg through
transactForAction, with the adapter as caller. A revert of either leg reverts both,
so a successful call is exactly the two steps below. The adapter's separate
nullifier check is omitted from the model: precheck shows that the pool's own
checks already imply it.
-/

namespace SealPool.Rfq

open BatchPayout

set_option linter.unusedSectionVars false

variable {D : Type}

/-- One party's proof and the context words that party chose. -/
structure Leg (D : Type) where
  st : TxStmt D
  w : TxWitness D
  relayer : Addr
  fee : Nat
  memoHash : Nat
  hint : Nat

/-- A note is named by who receives it. -/
structure Terms (D : Type) where
  makerNote : D
  takerNote : D
  deadline : Nat
  nonce : Nat

/-- The context of a leg: the adapter is the recipient and the trade hash is the action. -/
def Leg.ctx (l : Leg D) (adapter action deadline : Nat) : CtxArgs :=
  ⟨adapter, l.relayer, l.fee, action, l.memoHash, l.hint, deadline⟩

/-- The checks of _validateTrade. -/
structure Checks (env : Env) (maker taker : Leg D) (t : Terms D) : Prop where
  live : env.now ≤ t.deadline
  different : t.makerNote ≠ t.takerNote
  takerGets : maker.st.cmOut[0]? = some t.takerNote
  makerGets : taker.st.cmOut[0]? = some t.makerNote
  makerPrivate : maker.st.publicOut = 0
  wholeFee : taker.st.publicOut = taker.fee
  feeRule : taker.st.publicOut ≠ 0 → taker.relayer ≠ 0 ∧ modeOf taker.st.pubAsset = 0

variable [DecidableEq D]

/-- A successful call. hash is tradeHash with the chain and adapter folded in. The
pool sees the adapter as msg.sender, whoever called the adapter. -/
def Settle (dep : Deployment D) (env : Env) (adapter : Addr) (hash : Terms D → Nat)
    (s : State D) (maker taker : Leg D) (t : Terms D) (s' : State D) : Prop :=
  Checks env maker taker t ∧ ∃ mid,
    Step dep { env with sender := adapter } s
      (.transactForAction maker.st (maker.ctx adapter (hash t) t.deadline) maker.w) mid ∧
    Step dep { env with sender := adapter } mid
      (.transactForAction taker.st (taker.ctx adapter (hash t) t.deadline) taker.w) s'

structure Effects (dep : Deployment D) (adapter : Addr) (hash : Terms D → Nat)
    (s s' : State D) (maker taker : Leg D) (t : Terms D) : Prop where
  /-- Both proofs bind this trade. -/
  makerBound : maker.st.ctx = dep.ctxHash (maker.ctx adapter (hash t) t.deadline)
  takerBound : taker.st.ctx = dep.ctxHash (taker.ctx adapter (hash t) t.deadline)
  /-- Both output lists are appended, with the agreed notes at fixed positions. -/
  leaves : s'.leaves = s.leaves ++ maker.st.cmOut ++ taker.st.cmOut
  takerPaid : s'.leaves[s.leaves.length]? = some t.takerNote
  makerPaid : s'.leaves[s.leaves.length + 3]? = some t.makerNote
  /-- Four fresh, pairwise distinct nullifiers are spent, and nothing else. -/
  four : (maker.st.nf ++ taker.st.nf).length = 4
  distinct : (maker.st.nf ++ taker.st.nf).Nodup
  fresh : ∀ n ∈ maker.st.nf ++ taker.st.nf, s.nullifierSpent n = false
  spent : s'.nullifierSpent = mark s.nullifierSpent (maker.st.nf ++ taker.st.nf)
  /-- The taker's relayer is owed exactly the fee. Nobody else, the adapter included, is
  owed anything. -/
  payments : ∀ token a, recorded token a s' = recorded token a s +
    credit token a ⟨tokenOf taker.st.pubAsset, taker.relayer, taker.fee⟩
  /-- Only the fee's shares leave the pool's supply. -/
  shares : ∀ id, s'.totalShares id + (if id = taker.st.pubAsset then taker.fee else 0) =
    s.totalShares id

variable {dep : Deployment D} {env : Env} {adapter : Addr} {hash : Terms D → Nat}
  {s s' : State D} {maker taker : Leg D} {t : Terms D}

private theorem widths {st : TxStmt D} {a : CtxArgs} {w : TxWitness D}
    (run : TxStep dep env s st a w s') : st.nf.length = 2 ∧ st.cmOut.length = 3 :=
  ⟨run.2.2.2.1, run.2.2.2.2.1⟩

private theorem mark_append (f : D → Bool) (xs ys : List D) :
    mark (mark f xs) ys = mark f (xs ++ ys) := by
  funext x
  simp [mark, Bool.or_assoc]

theorem settled (run : Settle dep env adapter hash s maker taker t s') :
    Effects dep adapter hash s s' maker taker t := by
  obtain ⟨checks, mid, first, second⟩ := run
  cases first with
  | transactForAction _ tx₁ =>
  cases second with
  | transactForAction _ tx₂ =>
  have e₁ := Direct.effects tx₁
  have e₂ := Direct.effects tx₂
  obtain ⟨nf₁, out₁⟩ := widths tx₁
  obtain ⟨nf₂, _⟩ := widths tx₂
  have tree : s'.leaves = s.leaves ++ maker.st.cmOut ++ taker.st.cmOut := by
    rw [e₂.leaves, e₁.leaves]
  have unmarked : ∀ n ∈ taker.st.nf, s.nullifierSpent n = false ∧ n ∉ maker.st.nf := by
    intro n hn
    have h := e₂.fresh n hn
    rw [e₁.spent] at h
    simpa [mark] using h
  refine ⟨e₁.context, e₂.context, tree, ?_, ?_, by simp [nf₁, nf₂], ?_, ?_, ?_, ?_, ?_⟩
  · rw [tree, List.append_assoc, List.getElem?_append_right (Nat.le_refl _), Nat.sub_self,
      List.getElem?_append_left (by omega)]
    exact checks.takerGets
  · rw [tree, List.getElem?_append_right (by simp [out₁])]
    simpa [out₁] using checks.makerGets
  · exact List.nodup_append.2 ⟨e₁.distinct, e₂.distinct,
      fun a ha b hb eq => (unmarked b hb).2 (eq ▸ ha)⟩
  · intro n hn
    rcases List.mem_append.1 hn with h | h
    · exact e₁.fresh n h
    · exact (unmarked n h).1
  · rw [e₂.spent, e₁.spent, mark_append]
  · intro token a
    rw [e₂.payments, e₁.payments]
    by_cases zero : taker.st.publicOut = 0
    · have free : taker.fee = 0 := checks.wholeFee ▸ zero
      simp [Credits.direct, checks.makerPrivate, zero, free, total, credit]
    · obtain ⟨relayer, idle⟩ := checks.feeRule zero
      have charged : taker.fee ≠ 0 := checks.wholeFee ▸ zero
      simp [Credits.direct, checks.makerPrivate, charged, idle, total, credit, Row.net, Row.charge,
        Leg.ctx, relayerOr, relayer, checks.wholeFee]
  · intro id
    have h₁ := e₁.shares id
    have h₂ := e₂.shares id
    rw [checks.makerPrivate] at h₁
    rw [checks.wholeFee] at h₂
    simp only [ite_self, Nat.add_zero] at h₁
    omega

/-- The adapter's check for spent or repeated nullifiers never rejects a trade the pool
would settle. It only fails earlier. -/
theorem precheck (run : Settle dep env adapter hash s maker taker t s') :
    (maker.st.nf ++ taker.st.nf).Nodup ∧
      ∀ n ∈ maker.st.nf ++ taker.st.nf, s.nullifierSpent n = false :=
  ⟨(settled run).distinct, (settled run).fresh⟩

/-- A leg proved for one trade settles in no other: neither with other notes nor with
another deadline or nonce. The trade hash and the 240-bit context must not collide on the
two values compared. -/
theorem bound {t' : Terms D} {l l' : Leg D} (same : l.st.ctx = l'.st.ctx)
    (h : l.st.ctx = dep.ctxHash (l.ctx adapter (hash t) t.deadline))
    (h' : l'.st.ctx = dep.ctxHash (l'.ctx adapter (hash t') t'.deadline))
    (contexts : CtxBinding dep fun a => a = l.ctx adapter (hash t) t.deadline ∨
      a = l'.ctx adapter (hash t') t'.deadline)
    (trades : InjOn hash fun x => x = t ∨ x = t') : t = t' := by
  have eq := contexts _ _ (.inl rfl) (.inr rfl) (h.symm.trans (same.trans h'))
  exact trades _ _ (.inl rfl) (.inr rfl) (congrArg CtxArgs.actionHash eq)

/-- Neither leg can settle again after the trade, alone or in another one. -/
theorem final (run : Settle dep env adapter hash s maker taker t s') {later : Env}
    {a : CtxArgs} {w : TxWitness D} {last : State D} {l : Leg D} (leg : l = maker ∨ l = taker) :
    ¬ TxStep dep later s' l.st a w last := by
  intro again
  have e := settled run
  have fresh := (Direct.effects again).fresh
  obtain ⟨two, _⟩ := widths again
  match nfs : l.st.nf, two with
  | n :: _, _ =>
    have mem : n ∈ l.st.nf := by rw [nfs]; exact List.mem_cons_self
    have used : s'.nullifierSpent n = true := by
      rw [e.spent]
      refine mark_mem _ (List.mem_append.2 ?_)
      rcases leg with rfl | rfl
      · exact .inl mem
      · exact .inr mem
    rw [fresh n mem] at used
    cases used

end SealPool.Rfq

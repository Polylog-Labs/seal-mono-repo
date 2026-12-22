import SealPool.Frame
import SealPool.SpendBinding

/-!
# Note history at every accepted root

The pool stores a timestamp for a root, without storing a copy of the leaves. Track a
prefix of the current note log for each known root, and retain the prefix used by each
accepted proof. This distinguishes the timestamp of a payment from that of a repeated
commitment elsewhere in the tree.
-/

namespace SealPool

variable {D : Type}

namespace Accepted

def root : Accepted D → D
  | .tx st _ _ => st.root
  | .cons st _ _ => st.root

def scope : Accepted D → Nat
  | .tx st _ _ => st.scope
  | .cons st _ _ => st.scope

def time : Accepted D → Nat
  | .tx _ _ now | .cons _ _ now => now

def refund : Accepted D → Bool
  | .tx st _ _ => st.refund
  | .cons _ _ _ => false

def inputs : Accepted D → List (Input D)
  | .tx _ w _ => w.ins
  | .cons _ w _ => w.ins

def asset : Accepted D → PosId
  | .tx _ w _ => w.asset
  | .cons _ w _ => w.asset

def outputs (H : Hash D) : Accepted D → List (Note D)
  | .tx _ w now => w.outs.map fun o => ⟨o.pre, w.asset, o.shares, now⟩
  | .cons _ w now => [⟨preOf H (pkOf H w.sk) w.outBlind, w.asset, w.outShares, now⟩]

def commitments : Accepted D → List D
  | .tx st _ _ => st.cmOut
  | .cons st _ _ => [st.cmOut]

def redeemed (id : PosId) : Accepted D → Nat
  | .tx st _ _ => if id = st.pubAsset then st.publicOut else 0
  | .cons _ _ _ => 0

def inputValue (id : PosId) (p : Accepted D) : Nat :=
  if id = p.asset then (p.inputs.map (·.shares)).sum else 0

end Accepted

/-- Shares of a position in all notes, including spent ones. -/
def noteValue (id : PosId) (ns : List (Note D)) : Nat :=
  (ns.map fun n => if id = n.asset then n.shares else 0).sum

/-- The root represents notes present by the time recorded for it. -/
def Snapshot (dep : Deployment D) (notes : List (Note D)) (root : D) (time : Nat) : Prop :=
  ∃ ns, ns <+: notes ∧ root = rootOf dep.H (SpendBinding.leaves dep.H ns) ∧
    ∀ n ∈ ns, n.time ≤ time

/-- What the contract checks about each accepted proof and the root it uses. -/
def Recorded (dep : Deployment D) (notes : List (Note D)) (p : Accepted D) : Prop :=
  p.scope = dep.scope ∧ ∃ time, Snapshot dep notes p.root time ∧
    (p.refund = true → time + REFUND_DELAY ≤ p.time)

/-- The tree, root timestamps, accepted statements and per-position share accounting
are consistent with the append-only note log. -/
structure History (dep : Deployment D) (now : Nat) (s : State D) : Prop where
  leaves : s.leaves = SpendBinding.leaves dep.H s.notes
  bounded : ∀ n ∈ s.notes, n.shares < SHARE_BOUND ∧ n.time ≤ now
  known : ∀ root, s.rootTime root ≠ 0 → Snapshot dep s.notes root (s.rootTime root)
  recorded : ∀ p ∈ s.accepted, Recorded dep s.notes p
  accounted : ∀ id, s.totalShares id + (s.accepted.map (Accepted.inputValue id)).sum =
    noteValue id s.notes

namespace History

set_option linter.unusedSectionVars false

variable [DecidableEq D] {dep : Deployment D} {s s' : State D} {now : Nat} {env : Env}

private theorem extend {ns more : List (Note D)} {root : D} {time : Nat}
    (h : Snapshot dep ns root time) : Snapshot dep (ns ++ more) root time := by
  obtain ⟨snap, incl, eq, older⟩ := h
  exact ⟨snap, incl.trans ⟨more, rfl⟩, eq, older⟩

private theorem retain {ns more : List (Note D)} {p : Accepted D}
    (h : Recorded dep ns p) : Recorded dep (ns ++ more) p := by
  obtain ⟨scope, time, snapshot, delay⟩ := h
  exact ⟨scope, time, extend snapshot, delay⟩

private theorem current (h : History dep now s) : Snapshot dep s.notes (currentRoot dep.H s) now :=
  ⟨s.notes, ⟨[], List.append_nil _⟩, by rw [currentRoot, h.leaves], fun n hn => (h.bounded n hn).2⟩

private theorem committed (h : History dep now s) : History dep now (commit dep.H now s) := by
  refine ⟨h.leaves, h.bounded, ?_, h.recorded, h.accounted⟩
  intro root known
  simp only [commit] at known ⊢
  split at known
  · rename_i fresh
    rw [ite_eq_left fresh]
    by_cases eq : root = currentRoot dep.H s
    · subst root; rw [upd_same]; exact h.current
    · rw [upd_other _ _ eq] at known ⊢
      exact h.known _ known
  · rename_i old
    rw [ite_eq_right old]
    exact h.known _ known

private theorem used (h : History dep now s) (root : D) :
    History dep now (useRoot dep.H now s root) := by
  by_cases fresh : s.rootTime root = 0
  · have eq : useRoot dep.H now s root = commit dep.H now s := by
      unfold useRoot
      rw [ite_eq_left fresh]
      rfl
    rw [eq]
    exact h.committed
  · rw [useRoot_known _ _ _ fresh]
    exact h

private theorem selected (h : History dep now s) {root : D}
    (valid : s.rootTime root ≠ 0 ∨ root = currentRoot dep.H s) :
    Snapshot dep s.notes root ((useRoot dep.H now s root).rootTime root) := by
  by_cases known : s.rootTime root = 0
  · have eq := valid.resolve_left (fun ne => ne known)
    subst root
    simpa [useRoot, commit, known] using h.current
  · rw [useRoot_known _ _ _ known]
    exact h.known _ known

private theorem zero_sum (xs : List (Output D)) : (xs.map (fun _ => 0 : Output D → Nat)).sum = 0 := by
  induction xs with
  | nil => rfl
  | cons _ _ ih => simp [ih]

/-- Output commitments and share accounting are facts of the extracted relation.
The contract may burn shares only for the position of that witness. -/
private theorem effects {p : Accepted D} (ex : p.Extracted dep.H) :
    p.commitments = SpendBinding.leaves dep.H (p.outputs dep.H) ∧
    (∀ n ∈ p.outputs dep.H, n.shares < SHARE_BOUND ∧ n.time = p.time) ∧
    ∀ id, p.inputValue id = noteValue id (p.outputs dep.H) + p.redeemed id := by
  cases p with
  | tx st w time =>
    change RTransact dep.H st w at ex
    obtain ⟨_, _, _, _, cm, bounded, _, conserved, _, asset⟩ := ex
    refine ⟨?_, ?_, ?_⟩
    · simp [Accepted.commitments, Accepted.outputs, SpendBinding.leaves, List.map_map, cm]
    · intro n hn
      obtain ⟨o, ho, rfl⟩ := List.mem_map.mp hn
      exact ⟨bounded o ho, rfl⟩
    · intro id
      by_cases pays : st.publicOut = 0 <;> by_cases same : id = w.asset <;>
        simp [Accepted.inputValue, Accepted.inputs, Accepted.asset, noteValue, Accepted.outputs,
          Accepted.redeemed, List.map_map, Function.comp_def, conserved, asset, pays, same, zero_sum]
  | cons st w time =>
    change RConsolidate dep.H st w at ex
    obtain ⟨_, _, _, cm, bounded, conserved, _⟩ := ex
    refine ⟨?_, ?_, ?_⟩
    · simp [Accepted.commitments, Accepted.outputs, SpendBinding.leaves, cm]
    · intro n hn
      rw [Accepted.outputs, List.mem_singleton] at hn
      subst n; exact ⟨bounded, rfl⟩
    · intro id
      simp [Accepted.inputValue, Accepted.inputs, Accepted.asset, Accepted.redeemed,
        noteValue, Accepted.outputs, conserved]

/-- Every successful call preserves old note indices, commitments, proof records
and the first nonzero timestamp of each recorded root. No extractor is needed
for these statements about the transition itself. -/
structure Extension (s s' : State D) : Prop where
  incl : s.accepted <+: s'.accepted
  notes : s.notes <+: s'.notes
  leaves : s.leaves <+: s'.leaves
  times : ∀ r, s.rootTime r ≠ 0 → s'.rootTime r = s.rootTime r

theorem Extension.trans {s₁ s₂ s₃ : State D} (a : Extension s₁ s₂)
    (b : Extension s₂ s₃) : Extension s₁ s₃ := by
  refine ⟨a.incl.trans b.incl, a.notes.trans b.notes, a.leaves.trans b.leaves, ?_⟩
  intro r hr
  have same := a.times r hr
  exact (b.times r (by rw [same]; exact hr)).trans same

theorem commit_time (H : Hash D) {r : D} (known : s.rootTime r ≠ 0) :
    (commit H now s).rootTime r = s.rootTime r := by
  simp only [commit]
  split
  · rename_i fresh
    exact upd_other _ _ (fun eq => known (eq ▸ fresh))
  · rfl

private theorem use_time (H : Hash D) (root : D) {r : D} (known : s.rootTime r ≠ 0) :
    (useRoot H now s root).rootTime r = s.rootTime r := by
  simp only [useRoot]
  split
  · exact commit_time H known
  · rfl

/-- Later witnesses do not affect earlier extraction. This lets the induction work
backwards from extraction at the final state, including across a batch. -/
private structure Growth (dep : Deployment D) (now : Nat) (s s' : State D) : Prop
    extends Extension s s' where
  keeps : Extracted dep s' → History dep now s → History dep now s'

private theorem Growth.trans {s₁ s₂ s₃ : State D}
    (a : Growth dep now s₁ s₂) (b : Growth dep now s₂ s₃) : Growth dep now s₁ s₃ :=
  ⟨a.toExtension.trans b.toExtension, fun ex h =>
    b.keeps ex (a.keeps (fun p hp => ex p (b.incl.subset hp)) h)⟩

private theorem accept {p : Accepted D} (atTime : p.time = now)
    (selectedRoot : History dep now s → Recorded dep s.notes p)
    (proofs : s'.accepted = s.accepted ++ [p])
    (tree : s'.leaves = s.leaves ++ p.commitments)
    (notes : s'.notes = s.notes ++ p.outputs dep.H)
    (times : s'.rootTime = s.rootTime)
    (burn : ∀ id, s'.totalShares id + p.redeemed id = s.totalShares id) :
    Growth dep now s s' := by
  refine ⟨⟨⟨[p], proofs.symm⟩, ⟨_, notes.symm⟩, ⟨_, tree.symm⟩, fun r _ => congrFun times r⟩, ?_⟩
  intro ex h
  have valid := ex p (by rw [proofs]; simp)
  obtain ⟨cm, range, value⟩ := effects (dep := dep) valid
  constructor
  · rw [tree, notes, h.leaves, cm]
    simp [SpendBinding.leaves]
  · rw [notes]
    intro n hn
    rcases List.mem_append.mp hn with old | added
    · exact h.bounded n old
    · obtain ⟨bound, time⟩ := range n added
      exact ⟨bound, Nat.le_of_eq (time.trans atTime)⟩
  · rw [times, notes]
    exact fun r hr => extend (h.known r hr)
  · rw [notes, proofs]
    intro q hq
    rcases List.mem_append.mp hq with old | added
    · exact retain (h.recorded q old)
    · rw [List.mem_singleton] at added
      subst q; exact retain (selectedRoot h)
  · intro id
    have total := h.accounted id
    have spent := burn id
    rw [proofs, notes, List.map_append, List.sum_append, List.map_singleton,
      List.sum_singleton, value]
    simp only [noteValue, List.map_append, List.sum_append] at total ⊢
    omega

/-- Fields that paying the recipient and relayer leaves unchanged. -/
private theorem paid {token to amount : Nat} (hp : pay env s token to amount = some s') :
    s'.leaves = s.leaves ∧ s'.notes = s.notes ∧ s'.rootTime = s.rootTime ∧
    s'.accepted = s.accepted ∧ s'.totalShares = s.totalShares := by
  unfold pay at hp
  split at hp
  · cases hp; exact ⟨rfl, rfl, rfl, rfl, rfl⟩
  · split at hp
    · cases hp; exact ⟨rfl, rfl, rfl, rfl, rfl⟩
    · split at hp
      · cases hp; exact ⟨rfl, rfl, rfl, rfl, rfl⟩
      · cases hp

/-- Paying the recipient and relayer leaves the tree and proof log unchanged. -/
theorem payout_fields {st : TxStmt D} {recipient relayer fee : Nat}
    (hp : if st.publicOut = 0 then s' = s else
      payout dep env s st.pubAsset st.publicOut recipient relayer fee = some s') :
    s'.leaves = s.leaves ∧ s'.notes = s.notes ∧ s'.rootTime = s.rootTime ∧
    s'.accepted = s.accepted ∧
    ∀ id, s'.totalShares id + (if id = st.pubAsset then st.publicOut else 0) = s.totalShares id := by
  split at hp
  · rename_i zero
    subst s'; exact ⟨rfl, rfl, rfl, rfl, by simp [zero]⟩
  unfold payout at hp
  split at hp
  · cases hp
  · rename_i redeemed assets hr
    obtain ⟨book, _, _, enough, burn, _⟩ := redeem_spec hr
    have fields : redeemed.leaves = s.leaves ∧ redeemed.notes = s.notes ∧
        redeemed.rootTime = s.rootTime := by
      unfold redeem at hr
      split at hr
      · cases hr
      · split at hr
        · cases hr; exact ⟨rfl, rfl, rfl⟩
        · split at hr
          · simp only at hr
            split at hr
            · cases hr
            · cases hr; exact ⟨rfl, rfl, rfl⟩
          · cases hr
    split at hp
    · cases hp
    · split at hp
      · cases hp
      · rename_i mid first
        obtain ⟨l₁, n₁, t₁, a₁, sh₁⟩ := paid first
        obtain ⟨l₂, n₂, t₂, a₂, sh₂⟩ := paid hp
        refine ⟨l₂.trans (l₁.trans fields.1), n₂.trans (n₁.trans fields.2.1),
          t₂.trans (t₁.trans fields.2.2), a₂.trans (a₁.trans book.accepted), ?_⟩
        intro id
        rw [sh₂, sh₁, burn]
        by_cases eq : id = st.pubAsset
        · subst id; simp [Nat.sub_add_cancel enough]
        · simp [eq, upd_other _ _ eq]

private theorem after_tx {st : TxStmt D} {w : TxWitness D} {mid : State D}
    {recipient relayer fee : Nat}
    (record : History dep now s → Recorded dep s.notes (.tx st w now))
    (hs : settleTx s st w now = some mid)
    (hp : if st.publicOut = 0 then s' = mid else
      payout dep env mid st.pubAsset st.publicOut recipient relayer fee = some s') :
    Growth dep now s s' := by
  obtain ⟨leaves, notes, times, proofs, burn⟩ := payout_fields hp
  unfold settleTx insertLeaves at hs
  split at hs
  · simp only [Option.map_some, Option.some.injEq] at hs
    subst mid
    exact accept (p := .tx st w now) rfl record proofs leaves notes times burn
  · simp at hs

private theorem direct {st : TxStmt D} {a : CtxArgs} {w : TxWitness D}
    (tx : TxStep dep env s st a w s') : Growth dep env.now s s' := by
  obtain ⟨_, _, scope, _, _, root, delay, _, _, _, mid, hs, hp⟩ := tx
  refine Growth.trans (s₂ := useRoot dep.H env.now s st.root) ?_ (after_tx ?_ hs hp)
  · exact ⟨⟨List.prefix_refl _, List.prefix_refl _, List.prefix_refl _,
      fun _ h => use_time dep.H st.root h⟩, fun _ h => h.used _⟩
  · intro h
    have original : History dep env.now s := by
      refine ⟨h.leaves, h.bounded, ?_, h.recorded, h.accounted⟩
      intro r known
      have retained := use_time (now := env.now) dep.H st.root known
      rw [← retained] at known ⊢
      exact h.known r known
    exact ⟨scope, _, original.selected root, delay⟩

private theorem consolidate {st : ConsStmt D} {w : ConsWitness D}
    {relayer memoHash hint expiry : Nat}
    (tx : ConsStep dep env s st relayer memoHash hint expiry w s') : Growth dep env.now s s' := by
  obtain ⟨_, _, _, scope, _, root, _, _, ins⟩ := tx
  unfold insertLeaves at ins
  split at ins
  · simp only [Option.map_some, Option.some.injEq] at ins
    subst s'
    refine ⟨⟨⟨[.cons st w env.now], rfl⟩, ⟨[_], rfl⟩, ⟨[st.cmOut], rfl⟩,
      fun _ h => use_time dep.H st.root h⟩, ?_⟩
    intro ex h
    have recorded : Recorded dep s.notes (.cons st w env.now) :=
      ⟨scope, _, h.selected root, by simp [Accepted.refund]⟩
    refine Growth.keeps (s := useRoot dep.H env.now s st.root) ?_ ex (h.used _)
    exact accept (p := .cons st w env.now) rfl (fun _ => recorded)
      rfl rfl rfl rfl (fun _ => Nat.add_zero _)
  · simp at ins

private theorem batch {slots : List (Slot D)} (h : Settle dep env s slots s') :
    Growth dep env.now s s' := by
  induction h with
  | nil => exact ⟨⟨List.prefix_refl _, List.prefix_refl _, List.prefix_refl _, fun _ _ => rfl⟩,
      fun _ h => h⟩
  | skip _ _ _ ih => exact ih
  | @settle s sl rest mid paid last checks fresh hs hp _ ih =>
    apply Growth.trans _ ih
    refine after_tx ?_ hs hp
    intro h
    have known : s.rootTime sl.st.root ≠ 0 := fun zero => fresh (Or.inl zero)
    refine ⟨checks.2.1, _, h.known _ known, ?_⟩
    intro refund
    apply Nat.le_of_not_gt
    exact fun early => fresh (Or.inr (Or.inl (Or.inr (Or.inr ⟨refund, early⟩))))

private theorem deposit {n : Note D} (time : n.time = now) (size : n.shares ≤ MAX_SHARES)
    (proofs : s'.accepted = s.accepted)
    (tree : s'.leaves = s.leaves ++ [cmOf dep.H n.pre n.asset n.shares])
    (notes : s'.notes = s.notes ++ [n]) (times : s'.rootTime = s.rootTime)
    (mint : s'.totalShares = upd s.totalShares n.asset (s.totalShares n.asset + n.shares)) :
    Growth dep now s s' := by
  refine ⟨⟨⟨[], (List.append_nil _).trans proofs.symm⟩, ⟨[n], notes.symm⟩,
    ⟨_, tree.symm⟩, fun r _ => congrFun times r⟩, ?_⟩
  intro _ h
  constructor
  · rw [tree, notes, h.leaves]
    simp [SpendBinding.leaves]
  · rw [notes]
    intro x hx
    rcases List.mem_append.mp hx with old | added
    · exact h.bounded x old
    · rw [List.mem_singleton] at added
      subst x
      exact ⟨Nat.lt_of_le_of_lt size (by decide), Nat.le_of_eq time⟩
  · rw [times, notes]
    exact fun r hr => extend (h.known r hr)
  · rw [proofs, notes]
    exact fun p hp => retain (h.recorded p hp)
  · intro id
    have total := h.accounted id
    rw [mint, proofs, notes]
    simp only [noteValue, List.map_append, List.sum_append, List.map_singleton,
      List.sum_singleton] at total ⊢
    by_cases eq : id = n.asset
    · subst id; rw [upd_same, ite_eq_left rfl]; omega
    · rw [upd_other _ _ eq, ite_eq_right eq, Nat.add_zero]; exact total

private theorem step {c : Call D} (h : Step dep env s c s') : Growth dep env.now s s' := by
  cases h with
  | registerPosition | claim | claimFor | donate | accrue =>
    exact ⟨⟨List.prefix_refl _, List.prefix_refl _, List.prefix_refl _, fun _ _ => rfl⟩, fun _ h =>
      ⟨h.leaves, h.bounded, h.known, h.recorded, h.accounted⟩⟩
  | @deposit token amount pre mode hint _ _ _ _ _ _ _ size _ =>
    exact deposit (n := ⟨pre, positionId token mode, depositShares s token amount mode, env.now⟩)
      rfl size rfl rfl rfl rfl rfl
  | commitRoot => exact ⟨⟨List.prefix_refl _, List.prefix_refl _, List.prefix_refl _,
      fun _ h => commit_time dep.H h⟩, fun _ h => h.committed⟩
  | transact _ ht | transactForAction _ ht => exact direct ht
  | consolidate hc => exact consolidate hc
  | settleVerified _ _ _ _ hs => exact batch hs

/-- This includes inline root commitments and settlement with skipped slots. -/
theorem extension {c : Call D} (h : Step dep env s c s') : Extension s s' :=
  (step h).toExtension

/-- Every extracted history has a snapshot for every accepted proof. No hash
premise is needed for this structural statement. -/
theorem reachable (hr : Reachable dep now s) (ex : Extracted dep s) : History dep now s := by
  induction hr with
  | init =>
    refine ⟨rfl, by simp [initState], ?_, by simp [initState], by simp [initState, noteValue]⟩
    intro root known
    simp only [initState, upd] at known ⊢
    split at known
    · rename_i eq
      exact ⟨[], ⟨[], rfl⟩, eq, by simp⟩
    · exact False.elim (known rfl)
  | @step t s env c s' _ later hs ih =>
    have move := step hs
    have old := ih (fun p hp => ex p (move.incl.subset hp))
    exact move.keeps ex ⟨old.leaves, fun n hn => ⟨(old.bounded n hn).1,
      Nat.le_trans (old.bounded n hn).2 later⟩, old.known, old.recorded, old.accounted⟩

end History

end SealPool

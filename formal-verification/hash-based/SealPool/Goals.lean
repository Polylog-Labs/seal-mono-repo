import SealPool.Premises

/-!
# Goals 1–5 of #39, over reachable states

Each goal is a `Prop` over a deployment. `Proved.lean` proves some of them and the lemmas the
others need; README lists which are proved and which remain. Goal 6 (unlinkability) is about
the zero-knowledge of the proofs and is not a statement over this model.
-/

namespace SealPool

variable {D : Type} [DecidableEq D]

/-- `sk` may spend a note with precommitment `pre`: it is `out(TAG_PRE ‖ pk(sk) ‖ blind)`, or a
pending precommitment that names `pk(sk)` as the recipient (a claim) or, for a refund, as the
refund key (§1.4, §1.7). -/
def MaySpend (H : Hash D) (sk : D) (refund : Bool) (pre : D) : Prop :=
  (∃ blind, pre = preOf H (pkOf H sk) blind) ∨
  (∃ rpk fpk rho, pre = pendPreOf H rpk fpk rho ∧ pkOf H sk = if refund then fpk else rpk)

/-- One leaf consumed by an accepted proof: its index, the spending key, whether it was a
refund, and when. -/
structure Spend (D : Type) where
  index : Nat
  sk : D
  refund : Bool
  time : Nat

/-- The enabled inputs of an accepted proof. -/
def Accepted.spends : Accepted D → List (Spend D)
  | .tx st w now => (w.ins.filter (·.dummy = false)).map fun i => ⟨i.index, i.sk, st.refund, now⟩
  | .cons _ w now => (w.ins.filter (·.dummy = false)).map fun i => ⟨i.index, i.sk, false, now⟩

/-- Every leaf index consumed so far. -/
def consumed (s : State D) : List Nat := (s.accepted.flatMap Accepted.spends).map (·.index)

/-- The shares of the live (unconsumed) notes of position `id`. -/
def liveShares (s : State D) (id : PosId) : Nat :=
  ((s.notes.zipIdx.filter fun e => decide (e.1.asset = id ∧ e.2 ∉ consumed s)).map
    (·.1.shares)).sum

/-- The ETH owed to `claim`. -/
def pendingTotal (s : State D) : Nat := (s.pending.map (·.2)).sum

/-- **Goal 1, authorization.** Every leaf an accepted proof consumes was opened with a key the
leaf's note binds. -/
def Goal_authorization (dep : Deployment D) : Prop :=
  ∀ t s, Reachable dep t s → Extracted dep s → HashPremises dep s →
    ∀ p ∈ s.accepted, ∀ e ∈ p.spends, ∃ n, s.notes[e.index]? = some n ∧ MaySpend dep.H e.sk e.refund n.pre

/-- **Goal 1, refund delay.** A refund consumes a leaf at least `REFUND_DELAY` after the leaf was
inserted. The pending key hashes the leaf index (OPEN_QUESTIONS Q10), so another leaf with the
same commitment is its own payment, with its own nullifier and its own delay
(`Goal_refundPerPayment`). -/
def Goal_refundDelay (dep : Deployment D) : Prop :=
  ∀ t s, Reachable dep t s → Extracted dep s → HashPremises dep s →
    ∀ p ∈ s.accepted, ∀ e ∈ p.spends, e.refund = true →
      ∃ n, s.notes[e.index]? = some n ∧ n.time + REFUND_DELAY ≤ e.time

/-- The nullifier of the pending note `n` at leaf `k` (§1.7):
`compress(cm, out(TAG_NF_PEND ‖ pendPre ‖ scope ‖ idx_lo ‖ idx_hi))`. -/
def pendingNullifier (dep : Deployment D) (k : Nat) (n : Note D) : D :=
  compress dep.H (cmOf dep.H n.pre n.asset n.shares) (dep.H.out (.nkPend n.pre k dep.scope))

/-- **Goal 1, refund per payment** (OPEN_QUESTIONS Q10). A live leaf holding a pending note keeps
its nullifier unmarked, whatever was claimed or refunded at other leaves holding the same
commitment, given no collision with the two blocks of that nullifier. So a refund of one leaf
never cancels another payment of the same commitment before that payment's own delay. Before
Q10 the key hashed no index, every leaf of one commitment shared one nullifier, and this goal
failed. `pendingNullifier_perLeaf` (`Proved.lean`) is its core: two leaves of one commitment
have two nullifiers. -/
def Goal_refundPerPayment (dep : Deployment D) : Prop :=
  ∀ t s, Reachable dep t s → Extracted dep s → HashPremises dep s →
    ∀ k n rpk fpk rho, s.notes[k]? = some n → k ∉ consumed s →
      n.pre = pendPreOf dep.H rpk fpk rho →
      CollisionFreeOn dep.H (fun b => Observed dep s b ∨ b = .nkPend n.pre k dep.scope ∨
        b = .node (cmOf dep.H n.pre n.asset n.shares) (dep.H.out (.nkPend n.pre k dep.scope))) →
      s.nullifierSpent (pendingNullifier dep k n) = false

/-- **Goal 2, single spending (nullifiers).** No nullifier is accepted twice. A claim and a
refund of one pending note publish the same nullifier (§1.7), so at most one settles. -/
def Goal_nullifiersOnce (dep : Deployment D) : Prop :=
  ∀ t s, Reachable dep t s → (s.accepted.flatMap Accepted.nfs).Nodup

/-- **Goal 2, single spending (notes).** No leaf is consumed twice. -/
def Goal_singleSpending (dep : Deployment D) : Prop :=
  ∀ t s, Reachable dep t s → Extracted dep s → HashPremises dep s → (consumed s).Nodup

/-- **Goal 3, conservation.** Each position's outstanding shares are the live notes' shares. -/
def Goal_conservation (dep : Deployment D) : Prop :=
  ∀ t s, Reachable dep t s → Extracted dep s → HashPremises dep s →
    ∀ id, s.totalShares id = liveShares s id

/-- **Goal 3, backing of idle positions.** The pool holds every idle share and every ETH credit
(no premise needed). A token is below 2^160: a larger one would name an Aave position. -/
def Goal_backingIdle (dep : Deployment D) : Prop :=
  ∀ t s, Reachable dep t s → ∀ token, token < 2 ^ 160 →
    s.totalShares (positionId token 0) + (if token = 0 then pendingTotal s else 0) ≤ s.bal token

/-- **Goal 3, backing of Aave positions.** Redeeming shares of an Aave position never asks for
more than the pool's aTokens. -/
def Goal_backingAave (_dep : Deployment D) : Prop :=
  ∀ (s : State D) id shares, shares ≤ s.totalShares id → aaveAssets s id shares ≤ s.aBal (tokenOf id)

/-- Paid to the context's recipient, or its fee to its relayer (the caller when 0). -/
def PaidTo (env : Env) (a : CtxArgs) (p : Payment) : Prop :=
  p.payee = a.recipient ∨ (p.payee = relayerOr a.relayer env.sender ∧ p.amount = a.fee)

/-- The payments a call may make: to the recipient or relayer of a context its accepted
statement binds, or the caller's own credit. -/
def PaymentBound (dep : Deployment D) (env : Env) (s : State D) :
    Call D → Payment → Prop
  | .transact st a _, p => st.ctx = dep.ctxHash a ∧ PaidTo env a p
  | .transactForAction st a _, p =>
    st.ctx = dep.ctxHash { a with recipient := env.sender } ∧ PaidTo env { a with recipient := env.sender } p
  | .settleVerified slots, p => ∃ sl ∈ slots, sl.st.ctx = dep.ctxHash sl.side.ctx ∧ PaidTo env sl.side.ctx p
  | .claimFor payee, p => p.payee = payee ∧ p.amount = pendingOf s payee
  | .claim, p => p.payee = env.sender ∧ p.amount = pendingOf s env.sender
  | _, _ => False

/-- **Goal 4, payouts.** Every payment goes to a party, and a fee in an amount, bound into an
accepted statement's `ctx`, or delivers a credit to its owner.
With `CtxBinding` these are the parties the prover chose. -/
def Goal_payoutsBound (dep : Deployment D) : Prop :=
  ∀ env s c s', Step dep env s c s' →
    ∃ new, s'.payments = s.payments ++ new ∧ ∀ p ∈ new, PaymentBound dep env s c p

/-- The nullifier of an ordinary note at index `k` under key `sk` (§1.5). -/
def noteNullifier (dep : Deployment D) (sk : D) (k : Nat) (n : Note D) : D :=
  compress dep.H (cmOf dep.H n.pre n.asset n.shares) (dep.H.out (.nk sk k dep.scope))

/-- **Goal 5, exit (the note is still spendable).** A live note's nullifier is unmarked, given
no collision with the two blocks of that nullifier. -/
def Goal_exitUnspent (dep : Deployment D) : Prop :=
  ∀ t s, Reachable dep t s → Extracted dep s → HashPremises dep s →
    ∀ k n sk blind, s.notes[k]? = some n → k ∉ consumed s → n.pre = preOf dep.H (pkOf dep.H sk) blind →
      CollisionFreeOn dep.H (fun b => Observed dep s b ∨ b = .nk sk k dep.scope ∨
        b = .node (cmOf dep.H n.pre n.asset n.shares) (dep.H.out (.nk sk k dep.scope))) →
      s.nullifierSpent (noteNullifier dep sk k n) = false

/-- A disabled input's nullifier for key `sk` and `rho` at index 0 (§1.5). -/
def dummyNullifier (dep : Deployment D) (sk rho : D) : D :=
  compress dep.H rho (dep.H.out (.nkDummy sk 0 dep.scope))

/-- **Goal 5, exit (no operator).** The holder of a live note in an idle position, whose
nullifier is unmarked, can from any address run `commitRoot` and a `transact` that pays the
note's shares to an address of its choice (credited for `claim` if the push fails). No step
needs the pool manager, and listing is add-only (`registered_monotone`). The share and balance
hypotheses are what conservation and backing (goal 3) give. -/
def Goal_exitLive (dep : Deployment D) : Prop :=
  ∀ t s, Reachable dep t s →
    ∀ k n sk blind rho, s.notes[k]? = some n → n.pre = preOf dep.H (pkOf dep.H sk) blind →
      s.leaves[k]? = some (cmOf dep.H n.pre n.asset n.shares) →
      modeOf n.asset = 0 → n.shares ≠ 0 → n.shares ≤ s.totalShares n.asset →
      n.shares ≤ s.bal (tokenOf n.asset) → s.leaves.length + 3 ≤ MAX_LEAVES →
      s.nullifierSpent (noteNullifier dep sk k n) = false →
      s.nullifierSpent (dummyNullifier dep sk rho) = false →
      dummyNullifier dep sk rho ≠ noteNullifier dep sk k n →
      ∀ env, t ≤ env.now → ∀ to, to ≠ 0 →
        ∃ c s₁ s₂, Step dep env s .commitRoot s₁ ∧ Step dep env s₁ c s₂ ∧
          ∃ p ∈ s₂.payments, p.payee = to ∧ p.amount = n.shares

end SealPool

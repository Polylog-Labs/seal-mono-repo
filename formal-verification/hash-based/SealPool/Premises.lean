import SealPool.Step

/-!
# Premises (named, per history)

Every premise is a hypothesis about one history (the ghost fields of a reachable state), never
an axiom and never a statement about all proofs or all hash inputs:

* `Extracted`: the witness recorded for each accepted statement satisfies its relation.
  `Accepted.HasWitness` instead quantifies over all possible witnesses to that statement.
  `Accepted.VerifierFailure` is acceptance of a statement outside this language.
  Bounding the probability that extraction fails also requires an extractor tied to the real
  prover and verifier. A batch needs extraction through the root, recursive layers, ordered
  statement digest and client proofs.
* `HashPremises`: Poseidon1-16 (`out`) has no collision among the blocks this history hashes
  (`CollisionFreeOn`: tagged against tagged, compress input against compress input), observed
  note commitments with in-range shares avoid the empty digest, and the share-limb encoding is injective.
* `CtxBinding`: premise K240 (SPEC §2.2): the 240-bit `ctx` keccak has no collision among the
  contexts compared.

Environment behaviour that the transitions assume (README, "Environment"): tokens move exactly
the amounts asked (fee-on-transfer is rejected by the balance checks), Aave's `supply` and
`withdraw` move exactly the amounts asked or fail, and aToken balances fall only by the pool's
own withdrawals.
-/

namespace SealPool

variable {D : Type}

/-- The verifier premise for one accepted proof. -/
def Accepted.Extracted (H : Hash D) : Accepted D → Prop
  | .tx st w _ => RTransact H st w
  | .cons st w _ => RConsolidate H st w

/-- Membership in the public language is independent of the recorded ghost witness. -/
def Accepted.HasWitness (H : Hash D) : Accepted D → Prop
  | .tx st _ _ => ∃ w, RTransact H st w
  | .cons st _ _ => ∃ w, RConsolidate H st w

/-- Ordinary soundness failure for an acceptance: the public statement has no witness. -/
def Accepted.VerifierFailure (H : Hash D) (p : Accepted D) : Prop := ¬ p.HasWitness H

theorem Accepted.Extracted.hasWitness {H : Hash D} {p : Accepted D}
    (h : p.Extracted H) : p.HasWitness H := by
  cases p with
  | tx _ w _ => exact ⟨w, h⟩
  | cons _ w _ => exact ⟨w, h⟩

/-- The verifier premise of a history: each recorded witness satisfies its statement. -/
def Extracted (dep : Deployment D) (s : State D) : Prop :=
  ∀ p ∈ s.accepted, p.Extracted dep.H

theorem Extracted.noVerifierFailure {dep : Deployment D} {s : State D}
    (h : Extracted dep s) {p : Accepted D} (hp : p ∈ s.accepted) :
    ¬ p.VerifierFailure dep.H := fun failure => failure (h p hp).hasWitness

/-- The blocks an accepted proof's witness hashes. -/
def Accepted.Blocks (H : Hash D) : Accepted D → Block D → Prop
  | .tx st w _ => w.Blocks H st
  | .cons st w _ => w.Blocks H st

/-- The blocks a history hashes: in the accepted witnesses, in the commitment of each leaf's
opening, and in the tree of every prefix of the leaves (every root ever committed is one). -/
def Observed (dep : Deployment D) (s : State D) (b : Block D) : Prop :=
  (∃ p ∈ s.accepted, p.Blocks dep.H b) ∨
  (∃ n ∈ s.notes, b = .note n.pre n.asset ∨ b = cmBlock dep.H n.pre n.asset n.shares) ∨
  (∃ k ≤ s.leaves.length, TreeBlock dep.H (s.leaves.take k) b)

/-- The hash premises of a history. -/
structure HashPremises (dep : Deployment D) (s : State D) : Prop where
  /-- Poseidon1-16 has no collision among this history's blocks. -/
  collisionFree : CollisionFreeOn dep.H (Observed dep s)
  /-- A bounded note opening used in this history cannot open the empty leaf.
  Internal tree nodes and unrelated permutation calls may have any digest. -/
  noteNonempty : ∀ pre asset shares, shares < SHARE_BOUND →
    Observed dep s (cmBlock dep.H pre asset shares) → cmOf dep.H pre asset shares ≠ dep.H.zero
  /-- Shares below 2^128 have distinct limbs (§1.3: 8 limbs of 16 bits). -/
  sharesInjective : InjOn dep.H.shareLimbs (· < SHARE_BOUND)

/-- Premise K240 (SPEC §2.2, OPEN_QUESTIONS Q1): keccak256 kept to 240 bits has no collision
among the contexts `S`. -/
def CtxBinding (dep : Deployment D) (S : CtxArgs → Prop) : Prop := InjOn dep.ctxHash S

end SealPool

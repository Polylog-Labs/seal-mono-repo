import SealPool.Conservation
import SealPool.Merkle

/-!
# Non-vacuity: the model admits an honest run

`run`: for any hash whose `out` is injective and never gives the empty leaf, the model reaches
a state by

1. `registerPosition(5, idle)` by the manager,
2. `deposit` of 100 units of token 5 by Alice,
3. `commitRoot`,
4. a private transfer of 60 to Bob (change 40 to Alice, a zero fee note, and a dummy input),
5. Bob's withdraw of his 60 to his address, against the uncommitted current root (committed in
   the call),

with an extracted witness satisfying the relation for each accepted proof, the hash premises
holding, and the 60 units paid to Bob. `Term` is such a hash (`termHash_injective`), so the
premises are not contradictory either.
-/

namespace SealPool.Example

open SealPool

set_option linter.unusedSectionVars false

variable {D : Type} [DecidableEq D] (H : Hash D)

/-- No Aave, batches or consolidation; any function serves as the context hash. -/
def dep : Deployment D where
  H := H
  scope := 1
  ctxHash := fun a => a.recipient + a.relayer + a.fee + a.actionHash + a.memoHash + a.hint + a.expiry
  manager := 1
  deployTime := 1
  aaveEnabled := false
  weth := 0
  batchEnabled := false
  consolidateEnabled := false
  listable := fun _ _ => true

def env (now sender : Nat) : Env := ⟨now, sender, fun _ => false, false⟩

def skA : D := H.zero
def skB : D := pkOf H H.zero
def preA : D := preOf H (pkOf H (skA H)) H.zero
def preB : D := preOf H (pkOf H (skB H)) H.zero
def cmA : D := cmOf H (preA H) 5 100

def dummy (sk : D) : Input D := ⟨sk, true, false, H.zero, H.zero, H.zero, 0, 0, [], H.zero⟩

/-- Alice spends her deposit: 60 to Bob, 40 back to her, a zero fee note. -/
def inA : Input D := ⟨skA H, false, false, H.zero, H.zero, H.zero, 100, 0, pathOf H [cmA H] 0, H.zero⟩
def w1 : TxWitness D := ⟨5, [inA H, dummy H (skA H)], [⟨preB H, 60⟩, ⟨preA H, 40⟩, ⟨preA H, 0⟩]⟩
def a1 : CtxArgs := ⟨0, 0, 0, 0, 0, 0, 100⟩
def st1 : TxStmt D :=
  { root := rootOf H [cmA H], nf := (w1 H).ins.map (Input.nf H 1 5),
    cmOut := (w1 H).outs.map (fun o => cmOf H o.pre 5 o.shares),
    pubAsset := 0, publicOut := 0, ctx := (dep H).ctxHash a1, scope := 1, refund := false }

/-- Bob withdraws his note (leaf 1) to address 3. -/
def leaves4 : List D := [cmA H] ++ (st1 H).cmOut
def inB : Input D := ⟨skB H, false, false, H.zero, H.zero, H.zero, 60, 1, pathOf H (leaves4 H) 1, H.zero⟩
def w2 : TxWitness D := ⟨5, [inB H, dummy H (skB H)], [⟨preB H, 0⟩, ⟨preB H, 0⟩, ⟨preB H, 0⟩]⟩
def a2 : CtxArgs := ⟨3, 0, 0, 0, 0, 0, 100⟩
def st2 : TxStmt D :=
  { root := rootOf H (leaves4 H), nf := (w2 H).ins.map (Input.nf H 1 5),
    cmOut := (w2 H).outs.map (fun o => cmOf H o.pre 5 o.shares),
    pubAsset := 5, publicOut := 60, ctx := (dep H).ctxHash a2, scope := 1, refund := false }

section
variable {H}
variable (hinj : ∀ a b : Block D, H.out a = H.out b → a = b) (hz : ∀ b, H.out b ≠ H.zero)
include hinj

theorem out_ne {a b : Block D} (h : a ≠ b) : H.out a ≠ H.out b := fun e => h (hinj _ _ e)

/-- Two nullifiers with different key blocks differ. -/
theorem nf_ne {x y : D} {a b : Block D} (h : a ≠ b) :
    compress H x (H.out a) ≠ compress H y (H.out b) := by
  intro e; have := hinj _ _ e; simp only [Block.node.injEq] at this
  exact out_ne hinj h this.2

include hz

theorem skA_ne_skB : skA H ≠ skB H := fun e => hz (.pk H.zero) e.symm

theorem nodup1 : (st1 H).nf.Nodup := by
  simp only [st1, w1, List.map, List.nodup_cons, List.mem_cons, List.mem_nil_iff, or_false,
    not_false_eq_true, List.nodup_nil, and_true]
  exact nf_ne hinj (by simp [Input.nkBlock, inA, dummy])

theorem nodup2 : (st2 H).nf.Nodup := by
  simp only [st2, w2, List.map, List.nodup_cons, List.mem_cons, List.mem_nil_iff, or_false,
    not_false_eq_true, List.nodup_nil, and_true]
  exact nf_ne hinj (by simp [Input.nkBlock, inB, dummy])

/-- Bob's nullifiers are not Alice's. -/
theorem fresh2 : ∀ n ∈ (st2 H).nf, n ∉ (st1 H).nf := by
  have hk : skB H ≠ skA H := fun e => skA_ne_skB hinj hz e.symm
  simp only [st1, st2, w1, w2, List.map, List.mem_cons, List.mem_nil_iff, or_false,
    forall_eq_or_imp, forall_eq, not_or]
  refine ⟨⟨nf_ne hinj ?_, nf_ne hinj ?_⟩, nf_ne hinj ?_, nf_ne hinj ?_⟩ <;>
    simp [Input.nkBlock, inA, inB, dummy, hk]

theorem rel1 : RTransact H (st1 H) (w1 H) := by
  refine ⟨rfl, rfl, ?_, rfl, rfl, ?_, by show 0 < SHARE_BOUND; decide, rfl, nodup1 hinj hz, rfl⟩
  · intro i hi
    simp only [w1, List.mem_cons, List.mem_nil_iff, or_false] at hi
    rcases hi with rfl | rfl
    · exact ⟨by simp [inA], by simp [inA], member_pathOf H [cmA H] 0 (by decide),
        by show 100 < SHARE_BOUND; decide⟩
    · exact ⟨by simp [dummy], by simp [dummy], by simp [dummy], by show 0 < SHARE_BOUND; decide⟩
  · intro o ho; simp only [w1, List.mem_cons, List.mem_nil_iff, or_false] at ho
    rcases ho with rfl | rfl | rfl
    · show 60 < SHARE_BOUND; decide
    · show 40 < SHARE_BOUND; decide
    · show 0 < SHARE_BOUND; decide

theorem rel2 : RTransact H (st2 H) (w2 H) := by
  refine ⟨rfl, rfl, ?_, rfl, rfl, ?_, by show 60 < SHARE_BOUND; decide, rfl, nodup2 hinj hz, rfl⟩
  · intro i hi
    simp only [w2, List.mem_cons, List.mem_nil_iff, or_false] at hi
    rcases hi with rfl | rfl
    · exact ⟨by simp [inB], by simp [inB], member_pathOf H (leaves4 H) 1 (by decide),
        by show 60 < SHARE_BOUND; decide⟩
    · exact ⟨by simp [dummy], by simp [dummy], by simp [dummy], by show 0 < SHARE_BOUND; decide⟩
  · intro o ho; simp only [w2, List.mem_cons, List.mem_nil_iff, or_false] at ho
    rcases ho with rfl | rfl | rfl <;> (show 0 < SHARE_BOUND; decide)

omit hinj hz in
theorem validPos : ValidPosition (dep H) 5 0 :=
  ⟨by decide, by decide, fun h => absurd h (by decide)⟩

/-- **Non-vacuity.** Register, deposit, commit, transfer, withdraw: reachable, with every
premise holding, and Bob paid. -/
theorem run (hsh : InjOn H.shareLimbs (· < SHARE_BOUND)) :
    ∃ t s, Reachable (dep H) t s ∧ Extracted (dep H) s ∧ HashPremises (dep H) s ∧
      s.payments = [⟨5, 3, 60, false⟩] ∧ s.totalShares 5 = 40 ∧ s.bal 5 = 40 ∧
      consumed s = [0, 1] := by
  have r1 : Reachable (dep H) 1 _ :=
    Reachable.step (env := env 1 1) (c := .registerPosition 5 0) Reachable.init (Nat.le_refl _)
      (Step.registerPosition rfl validPos rfl rfl)
  have r2 : Reachable (dep H) 2 _ :=
    Reachable.step (env := env 2 2) (c := .deposit 5 100 (preA H) 0 0) r1 (by decide)
      (Step.deposit (by decide) (by decide) (hz _) validPos rfl
        (fun h => absurd h (by decide)) (by show (100 : Nat) ≠ 0; decide)
        (by show (100 : Nat) ≤ MAX_SHARES; decide) (by show 0 + 1 ≤ MAX_LEAVES; decide))
  have r3 : Reachable (dep H) 3 _ :=
    Reachable.step (env := env 3 1) (c := .commitRoot) r2 (by decide) Step.commitRoot
  have r4 : Reachable (dep H) 4 _ :=
    Reachable.step (env := env 4 2) (c := .transact (st1 H) a1 (w1 H)) r3 (by decide)
      (Step.transact rfl
        ⟨by decide, rfl, rfl, rfl, rfl, Or.inl (commit_known H _ (by decide)),
          by intro h; simp [st1] at h, nodup1 hinj hz, fun _ _ => rfl, fun _ => ⟨rfl, rfl⟩,
          _, rfl, rfl⟩)
  have r5 : Reachable (dep H) 5 _ :=
    Reachable.step (env := env 5 3) (c := .transact (st2 H) a2 (w2 H)) r4 (by decide)
      (Step.transact rfl
        ⟨by decide, rfl, rfl, rfl, rfl, Or.inr rfl,
          by intro h; simp [st2] at h, nodup2 hinj hz,
          fun n hn => by
            show mark (fun _ => false) (st1 H).nf n = false
            simp [mark, fresh2 hinj hz n hn],
          fun h => by simp [st2] at h,
          _, rfl, by
            rw [ite_eq_right (show (st2 H).publicOut ≠ 0 by simp [st2])]
            exact payout_idle (by show modeOf 5 = 0; decide) (by show (60 : Nat) ≤ 100; decide)
              (by show tokenOf 5 ≠ 0; decide) (by show (60 : Nat) ≤ 100; decide)
              (by show (3 : Nat) ≠ 0; decide) (by show (60 : Nat) ≠ 0; decide)⟩)
  refine ⟨_, _, r5, ?_, ⟨fun a b _ _ _ e => hinj a b e, fun pre asset shares _ _ => hz (cmBlock H pre asset shares), hsh⟩, rfl, rfl, rfl, rfl⟩
  intro p hp
  change p ∈ [] ++ [Accepted.tx (st1 H) (w1 H) 4] ++ [Accepted.tx (st2 H) (w2 H) 5] at hp
  simp only [List.nil_append, List.cons_append, List.mem_cons, List.not_mem_nil,
    or_false] at hp
  rcases hp with rfl | rfl
  · exact rel1 hinj hz
  · exact rel2 hinj hz

end

/-! ## A hash that meets the premises: the free term algebra -/

/-- Digests as terms: every hash input is its own output. -/
inductive Term where
  | zero
  | lim (n : Nat)
  | pk (a : Term)
  | pre (a b : Term)
  | pend (a b : Term)
  | note (a : Term) (asset : Nat)
  | nk (a : Term) (index scope : Nat)
  | nkDummy (a : Term) (index scope : Nat)
  | nkPend (a : Term) (index scope : Nat)
  | node (a b : Term)
  deriving DecidableEq

def termOut : Block Term → Term
  | .pk a => .pk a
  | .pre a b => .pre a b
  | .pend a b => .pend a b
  | .note a n => .note a n
  | .nk a i s => .nk a i s
  | .nkDummy a i s => .nkDummy a i s
  | .nkPend a i s => .nkPend a i s
  | .node a b => .node a b

def termHash : Hash Term := ⟨termOut, .lim, .zero⟩

theorem termHash_injective : ∀ a b : Block Term, termHash.out a = termHash.out b → a = b := by
  intro a b h; cases a <;> cases b <;> simp_all [termHash, termOut]

theorem termHash_ne_zero : ∀ b : Block Term, termHash.out b ≠ termHash.zero := by
  intro b; cases b <;> simp [termHash, termOut]

/-- OPEN_QUESTIONS Q10 under the term hash: two leaves of one pending commitment have two
nullifiers, so a refund of one leaves the other claimable. -/
example (cm pre : Term) (scope : Nat) :
    compress termHash cm (termHash.out (.nkPend pre 0 scope)) ≠
      compress termHash cm (termHash.out (.nkPend pre 1 scope)) := by
  simp [compress, termHash, termOut]

/-- **Non-vacuity**, with no hypothesis left: the run exists for the term hash. -/
theorem nonvacuous :
    ∃ t s, Reachable (dep termHash) t s ∧ Extracted (dep termHash) s ∧
      HashPremises (dep termHash) s ∧ s.payments = [⟨5, 3, 60, false⟩] ∧
      consumed s = [0, 1] ∧ (consumed s).Nodup ∧ liveShares s 5 = 40 := by
  obtain ⟨t, s, hr, ex, hash, paid, supply, _, spent⟩ :=
    run (H := termHash) termHash_injective termHash_ne_zero
      (fun a b _ _ h => by simpa [termHash] using h)
  exact ⟨t, s, hr, ex, hash, paid, spent, singleSpending _ t s hr ex hash,
    (conservation _ t s hr ex hash 5).symm.trans supply⟩

end SealPool.Example

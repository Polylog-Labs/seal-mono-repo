import SealStark.TransactStatement
import SealStark.OrdinaryNullifier
import SealStark.PendingNullifier

/-! Attach extracted TransactAir<2, 3> rows to the public words of exactly
one settlement slot. Recover owner openings for enabled inputs from the
extracted rows. Other snapshot entries need only a note precommitment,
asset and share amount. -/

namespace SealStark.TransactSettlement

open SealPool ShareRows NoteCommitments
open ShareGates (F)

abbrev Slot := TransactStatement.Slot

def inputRow (i : Fin 2) : ℕ := 6+48*i.val
def inputRange (i : Fin 2) : ℕ := 40+48*i.val
def outputRow (j : Fin 3) : ℕ := 97+10*j.val

theorem inputRole (i : Fin 2) : transact.role (inputRow i) = .input := by
  fin_cases i <;> decide

theorem inputRange_checked (i : Fin 2) : (inputRow i, inputRange i) ∈ transact.inputs ++ transact.outputs := by
  fin_cases i <;> decide

theorem outputRole (j : Fin 3) : transact.role (outputRow j) = .output := by
  fin_cases j <;> decide

structure AmountRows (hash : Input → Digest) (pv : Slot) where
  shares : ShareGates.Trace
  accumulator : ShareGates.Trace
  bits : ShareGates.Trace
  cm1 : ℕ → Input
  cm : ℕ → Input
  asset : Asset
  range : ∀ row start, (row,start) ∈ transact.inputs ++ transact.outputs →
    ShareGates.AmountGates shares bits row start
  commitments : ∀ row, transact.role row ≠ .idle →
    NoteCommitments.Rows hash (cm1 row) (cm row) (shares row) asset
  publicCommitment : ∀ j, hash (cm (outputRow j)) = TransactStatement.commitment pv j
  payout : ∀ k < 8, TransactStatement.paid pv k = shares transact.carryRow k
  payoutRange : ShareGates.AmountGates shares bits transact.carryRow 127
  payoutFlag : F
  payoutInverse : F
  flagTest : TransactStatement.payoutSum pv * (1-payoutFlag) = 0
  flagWitness : payoutFlag = TransactStatement.payoutSum pv * payoutInverse
  assetGate : ∀ i, TransactStatement.publicAsset pv i = payoutFlag * asset i
  initial : ∀ k < 8, accumulator 0 k = 0
  accumulate : ∀ i < transact.carryRow, ∀ k < 8,
    accumulator (i+1) k = accumulator i k + ShareGates.signed (transact.role i) (shares i k)
  carryBits : ∀ i < 7, ∀ j < 3,
    ShareGates.carryLane transact bits i j * (ShareGates.carryLane transact bits i j - 1) = 0
  carry : ∀ k < 8, accumulator transact.carryRow k - TransactStatement.paid pv k +
    ShareGates.carry transact bits k = 65536 * ShareGates.carry transact bits (k+1)

theorem AmountRows.payoutBound {hash pv} (a : AmountRows hash pv) (k : ℕ) (hk : k < 8) :
    (TransactStatement.paid pv k).val < 2^16 := by
  have bound := (a.payoutRange.toRows.limbBound k hk).2
  change ((a.shares transact.carryRow k).val : Int) ≤ 65535 at bound
  rw [a.payout k hk]
  change _ < 65536
  omega

theorem AmountRows.settledAsset {hash pv} (a : AmountRows hash pv) :
    TransactStatement.publicAsset pv = if TransactStatement.publicOut pv = 0 then 0 else a.asset :=
  TransactStatement.publicAsset_eq pv a.asset a.payoutFlag a.payoutInverse a.payoutBound
    a.flagTest a.flagWitness a.assetGate

private theorem outputOpening {hash pv} (a : AmountRows hash pv) (r : ℕ)
    (role : transact.role r = .output) :
    ∃ n, n.asset = a.asset ∧ commit hash n = hash (a.cm r) := by
  have on : transact.role r ≠ .idle := fun h => by cases (role.symm.trans h)
  obtain ⟨start, active⟩ := active_schedule transact r on
  obtain ⟨n, asset, _, _, _, bound⟩ := NoteCommitments.opens (a.range r start active) (a.commitments r on)
  exact ⟨n, asset, bound⟩

/-- Output note openings come from the satisfying commitment and range rows. -/
noncomputable def AmountRows.outputs {hash pv} (a : AmountRows hash pv) (r : ℕ) : Note :=
  if h : transact.role r = .output then Classical.choose (outputOpening a r h)
  else ⟨0, 0, 0⟩

private theorem AmountRows.outputBinding {hash pv} (a : AmountRows hash pv) (r : ℕ)
    (on : transact.role r = .output) :
    (a.outputs r).asset = a.asset ∧ commit hash (a.outputs r) = hash (a.cm r) := by
  simpa only [AmountRows.outputs, dite_eq_left on] using
    Classical.choose_spec (outputOpening a r on)

theorem AmountRows.outputs_settled {hash pv} (a : AmountRows hash pv) (j : Fin 3) :
    (a.outputs (outputRow j)).asset = a.asset ∧
      commit hash (a.outputs (outputRow j)) = TransactStatement.commitment pv j := by
  obtain ⟨asset, bound⟩ := a.outputBinding _ (outputRole j)
  exact ⟨asset, bound.trans (a.publicCommitment j)⟩

structure KeyRows (hash : Input → Digest) (pv : Slot) (i : Fin 2) (cm1 cm : Input)
    (lo hi dummy : F) where
  sk : Digest
  nk : Input
  nkp : Input
  nf : Input
  kind : F
  owner : OwnerRows.Rows hash sk (TransactStatement.refund pv) cm1 kind
  ordinary : OrdinaryNullifier.Rows hash (TransactStatement.scope pv)
    nk cm nf sk lo hi kind dummy (TransactStatement.nullifier pv i)
  pending : PendingNullifier.Rows hash (TransactStatement.scope pv)
    nkp cm1 cm nf lo hi kind dummy (TransactStatement.nullifier pv i)

structure Extracted (H : SealPool.Hash Digest) (hash : Input → Digest)
    (ledger : List Note) (pv : Slot) where
  amounts : AmountRows hash pv
  publicRoot : TransactStatement.root pv = rootOf H (ledger.map (commit hash))
  refundGate : TransactStatement.refundWord pv * (TransactStatement.refundWord pv - 1) = 0
  path : ∀ r, transact.role r = .input →
    NotePath.InputRows hash (hash (amounts.cm r)) (amounts.shares r) (rootOf H (ledger.map (commit hash)))
  weights : ℕ → Digest
  nonzero : ∀ r hr,
    NotePath.CommitmentGate (hash (amounts.cm r)) (weights r) (path r hr).dummy
  keys : ∀ i : Fin 2, KeyRows hash pv i (amounts.cm1 (inputRow i)) (amounts.cm (inputRow i))
    (path (inputRow i) (inputRole i)).lo (path (inputRow i) (inputRole i)).hi
    (path (inputRow i) (inputRole i)).dummy

/-- The permission and public nullifier selected by a particular opening.
The secret used for an ordinary nullifier is also the key checked for
ownership. Both pending spends use the same indexed nullifier. -/
def Authorized (hash : Input → Digest) (pv : Slot) (i : Fin 2) (index : ℕ)
    (sk : Digest) (n : Note) (owner : OwnerRows.Owner) : Prop :=
  OwnerRows.permits (OwnerRows.pk hash sk) (TransactStatement.refund pv) owner ∧
  TransactStatement.nullifier pv i =
    match owner with
    | .ordinary _ => OrdinaryNullifier.publicValue hash n sk (TransactStatement.scope pv) index
    | .pending _ _ => PendingNullifier.publicValue hash n (TransactStatement.scope pv) index

private theorem KeyRows.authorized {hash pv i cm1 cm lo hi dummy}
    (k : KeyRows hash pv i cm1 cm lo hi dummy)
    {index : ℕ} (low : lo = ((index % 65536 : ℕ) : F))
    (high : hi = ((index / 65536 : ℕ) : F)) (enabled : dummy = 0)
    (n : Note) (pre : n.pre = preimage cm1) (leaf : commit hash n = hash cm)
    (o : OwnerRows.Owner) (kind : OwnerRows.kind o = k.kind)
    (allowed : OwnerRows.permits (OwnerRows.pk hash k.sk) (TransactStatement.refund pv) o) :
    Authorized hash pv i index k.sk n o := by
  subst dummy
  refine ⟨allowed, ?_⟩
  cases o with
  | ordinary recipient =>
    have rows := k.ordinary
    change (0 : F) = k.kind at kind
    rw [← kind] at rows
    exact rows.output.trans (congrArg hash
      (congrArg₂ pair leaf.symm (congrArg hash
        (congrArg₂ (OrdinaryNullifier.keyBlock k.sk (TransactStatement.scope pv)) low high))))
  | pending recipient refundKey =>
    have rows := k.pending
    change (1 : F) = k.kind at kind
    rw [← kind] at rows
    exact rows.output.trans (congrArg hash
      (congrArg₂ pair leaf.symm (congrArg hash (by rw [pre, low, high]))))

/-- First recover an opening from the spending rows. Any independently
supplied opening of that same note selects the same authorization rule
unless the two ownership computations exhibit a collision. A commitment
collision must use the CM1 and CM blocks of this enabled input. -/
def InputEvidence {H hash ledger pv} (x : Extracted H hash ledger pv) (i : Fin 2) : Prop :=
  let r := x.path (inputRow i) (inputRole i)
  let a := x.amounts
  let k := x.keys i
  (∃ m, ledger[r.position]? = some m ∧ commit hash m = hash (a.cm (inputRow i)) ∧
    ((m.asset = a.asset ∧
      (m.shares.val : Int) = ShareCarries.netValue
        (fun j => ShareGates.rep (a.shares (inputRow i) j)) 0 8 ∧
      ∃ o b, m.pre = hash (OwnerRows.block hash o b) ∧ OwnerRows.kind o = k.kind ∧
        Authorized hash pv i r.position k.sk m o ∧
        ∀ creator d, m.pre = hash (OwnerRows.block hash creator d) →
          Authorized hash pv i r.position k.sk m creator ∨
            OwnerRows.Conflicting hash o creator b d) ∨
      ∃ n : Note, first n.pre n.asset = a.cm1 (inputRow i) ∧ second hash n = a.cm (inputRow i) ∧
        commit hash n = commit hash m ∧ NoteCommitments.Collision hash n m)) ∨
    NoteAuthentication.SnapshotCollision H hash (ledger.map (commit hash))
      (hash (a.cm (inputRow i))) r.position r.siblings

theorem input_evidence {H hash ledger pv} (x : Extracted H hash ledger pv)
    (node : ∀ a b, H.out (.node a b) = hash (pair a b)) (zero : H.zero = 0)
    (i : Fin 2) (enabled : (x.path (inputRow i) (inputRole i)).dummy = 0) :
    InputEvidence x i := by
  let r := x.path (inputRow i) (inputRole i)
  rcases r.occupied H ledger node zero enabled _ (x.nonzero (inputRow i) (inputRole i)) with
    ⟨m, found, leaf⟩ | collision
  · refine Or.inl ⟨m, found, leaf.symm, ?_⟩
    have cm := x.amounts.commitments (inputRow i) (by rw [inputRole]; decide)
    obtain ⟨n, asset, pre, shares, outer, digest⟩ :=
      NoteCommitments.opens (x.amounts.range _ _ (inputRange_checked i)) cm
    rcases commitment_binding hash n m (digest.trans leaf) with rfl | collision
    · obtain ⟨o, b, kind, allowed, opened⟩ := OwnerRows.opens (x.keys i).owner
      have auth := (x.keys i).authorized r.index_words.1 r.index_words.2 enabled
        n pre digest o kind allowed
      refine Or.inl ⟨asset, shares, o, b, pre.trans opened, kind, auth, ?_⟩
      intro creator d created
      exact (OwnerRows.binding hash o creator b d
        ((pre.trans opened).symm.trans created)).imp (fun same => by rw [← same]; exact auth) id
    · refine Or.inr ⟨n, ?_, outer, digest.trans leaf, collision⟩
      rw [asset, pre, cm.first_input]
  · exact Or.inr collision

def position {H hash ledger pv} (x : Extracted H hash ledger pv) (r : ℕ) : ℕ :=
  if h : transact.role r = .input then (x.path r h).position else 0

def enabled {H hash ledger pv} (x : Extracted H hash ledger pv) (r : ℕ) : Bool :=
  if h : transact.role r = .input then decide ((x.path r h).dummy ≠ 1) else false

def Conservation {H hash ledger pv} (x : Extracted H hash ledger pv) : Prop :=
    let book := NotePath.records transact ledger x.amounts.outputs (enabled x) (position x)
    totalShares .input book 0 transact.rows =
      totalShares .output book 0 transact.rows + (TransactStatement.publicOut pv : Int) ∨
    (∃ r n m, book r = some m ∧ second hash n = x.amounts.cm r ∧
      first n.pre n.asset = x.amounts.cm1 r ∧ NoteCommitments.Collision hash n m) ∨
    ∃ r hr, enabled x r = true ∧ NoteAuthentication.SnapshotCollision H hash (ledger.map (commit hash))
      (hash (x.amounts.cm r)) (position x r) (x.path r hr).siblings

/-- The same public slot field that the pool reads as a payout is the
integer payout in the share conservation result. -/
theorem conserves {H hash ledger pv} (x : Extracted H hash ledger pv)
    (node : ∀ a b, H.out (.node a b) = hash (pair a b)) (zero : H.zero = 0) :
    Conservation x := by
  unfold Conservation
  let a := x.amounts
  rw [TransactStatement.payout_eq pv a.payoutBound]
  apply NotePath.ledger_conservation transact (Or.inl rfl) H hash node zero ledger a.outputs a.shares
    a.accumulator a.bits (TransactStatement.paid pv) a.cm1 a.cm a.asset a.range a.commitments
    x.path x.weights x.nonzero (position x) (enabled x)
  · intro r hr
    simp [position, hr]
  · intro r hr
    simp [enabled, hr]
  · exact fun r on => (a.outputBinding r on).2.symm
  · exact a.payout
  · intro start eq
    have hs : start = 127 := by simpa [transact] using eq.symm
    subst start
    exact a.payoutRange
  · exact a.initial
  · exact a.accumulate
  · exact a.carryBits
  · exact a.carry

/-- The public values used by the spend results are the decoded settlement
words. Each cryptographic alternative identifies the compared hash calls. -/
structure Certified {H hash ledger pv} (x : Extracted H hash ledger pv) : Prop where
  root : TransactStatement.root pv = rootOf H (ledger.map (commit hash))
  refund : TransactStatement.refundWord pv = if TransactStatement.refund pv then 1 else 0
  asset : TransactStatement.publicAsset pv =
    if TransactStatement.publicOut pv = 0 then 0 else x.amounts.asset
  outputs : ∀ j, (x.amounts.outputs (outputRow j)).asset = x.amounts.asset ∧
    commit hash (x.amounts.outputs (outputRow j)) = TransactStatement.commitment pv j
  inputs : ∀ i,
    (x.path (inputRow i) (inputRole i)).dummy = 0 →
    InputEvidence x i
  balance : Conservation x

theorem certify {H hash ledger pv} (x : Extracted H hash ledger pv)
    (node : ∀ a b, H.out (.node a b) = hash (pair a b)) (zero : H.zero = 0) :
    Certified x :=
  ⟨x.publicRoot, TransactStatement.refund_eq pv x.refundGate, x.amounts.settledAsset,
    x.amounts.outputs_settled, input_evidence x node zero,
    conserves x node zero⟩

end SealStark.TransactSettlement

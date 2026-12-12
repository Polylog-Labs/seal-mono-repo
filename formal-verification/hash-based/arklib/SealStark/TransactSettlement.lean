import SealStark.TransactStatement
import SealStark.OrdinaryNullifier
import SealStark.PendingNullifier

/-! Attach extracted TransactAir<2, 3> rows to the public words of exactly
one settlement slot. The snapshot and its recorded owner openings are ledger
evidence. The AIR evidence consists of the field equations on extracted rows. -/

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

/-- Ledger evidence about the creator's opening at the authenticated index.
The supplied owner is independent of the spending key chosen in the trace. -/
structure RecordedOwner (hash : Input → Digest) (ledger : List Note) (index : ℕ) where
  owner : OwnerRows.Owner
  blind : OwnerRows.Blind
  created : ∀ note, ledger[index]? = some note →
    note.pre = hash (OwnerRows.block hash owner blind)

/-- The creator's opening is recorded for every populated snapshot position. -/
abbrev LedgerOwners (hash : Input → Digest) (ledger : List Note) :=
  ∀ i : Fin ledger.length, RecordedOwner hash ledger i.val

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

/-- Select the nullifier relation by the recorded owner type. The scope,
refund bit and published nullifier come from the same settlement words. -/
def Authorized (hash : Input → Digest) (ledger : List Note) (pv : Slot) (i : Fin 2)
    (index : ℕ) (sk : Digest) (recorded : RecordedOwner hash ledger index) : Prop :=
  match recorded.owner with
  | .ordinary recipient =>
    OrdinaryNullifier.Certified hash (TransactStatement.scope pv) ledger index
      (TransactStatement.nullifier pv i) sk recipient recorded.blind
  | .pending recipient refundKey =>
    PendingNullifier.Certified hash (TransactStatement.scope pv) ledger index
      (TransactStatement.nullifier pv i) (OwnerRows.pk hash sk) (TransactStatement.refund pv)
      (.pending recipient refundKey) recorded.blind

theorem authorized_input {H hash ledger pv} (x : Extracted H hash ledger pv)
    (node : ∀ a b, H.out (.node a b) = hash (pair a b)) (zero : H.zero = 0)
    (i : Fin 2) (enabled : (x.path (inputRow i) (inputRole i)).dummy = 0)
    (recorded : RecordedOwner hash ledger (x.path (inputRow i) (inputRole i)).position) :
    Authorized hash ledger pv i (x.path (inputRow i) (inputRole i)).position (x.keys i).sk recorded ∨
      NoteAuthentication.SnapshotCollision H hash (ledger.map (commit hash))
        (hash (x.amounts.cm (inputRow i))) (x.path (inputRow i) (inputRole i)).position
        (x.path (inputRow i) (inputRole i)).siblings := by
  have range := x.amounts.range _ _ (inputRange_checked i)
  have cm := x.amounts.commitments (inputRow i) (by rw [inputRole]; decide)
  have nonzero := x.nonzero (inputRow i) (inputRole i)
  have created := recorded.created
  unfold Authorized
  cases owner : recorded.owner with
  | ordinary recipient =>
    rw [owner] at created
    exact OrdinaryNullifier.certified H hash node zero ledger range cm _ enabled
      _ nonzero (x.keys i).owner (x.keys i).ordinary recipient recorded.blind created
  | pending recipient refundKey =>
    rw [owner] at created
    exact PendingNullifier.certified H hash node zero ledger range cm _ enabled
      _ nonzero (x.keys i).owner (x.keys i).pending recipient refundKey recorded.blind created

/-- Recover the creator's opening only after establishing that the enabled
input authenticates a populated position in the snapshot. -/
theorem recorded_input {H hash ledger pv} (x : Extracted H hash ledger pv)
    (node : ∀ a b, H.out (.node a b) = hash (pair a b)) (zero : H.zero = 0)
    (owners : LedgerOwners hash ledger) (i : Fin 2)
    (enabled : (x.path (inputRow i) (inputRole i)).dummy = 0) :
    (∃ recorded, Authorized hash ledger pv i (x.path (inputRow i) (inputRole i)).position
      (x.keys i).sk recorded) ∨
      NoteAuthentication.SnapshotCollision H hash (ledger.map (commit hash))
        (hash (x.amounts.cm (inputRow i))) (x.path (inputRow i) (inputRole i)).position
        (x.path (inputRow i) (inputRole i)).siblings := by
  let r := x.path (inputRow i) (inputRole i)
  rcases r.occupied H ledger node zero enabled _ (x.nonzero (inputRow i) (inputRole i)) with
    ⟨_, found, _⟩ | collision
  · obtain ⟨bound, _⟩ := List.getElem?_eq_some_iff.mp found
    let recorded := owners ⟨r.position, bound⟩
    exact (authorized_input x node zero i enabled recorded).imp (fun auth => ⟨recorded, auth⟩) id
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
    (∃ recorded, Authorized hash ledger pv i (x.path (inputRow i) (inputRole i)).position
      (x.keys i).sk recorded) ∨
    NoteAuthentication.SnapshotCollision H hash (ledger.map (commit hash))
      (hash (x.amounts.cm (inputRow i))) (x.path (inputRow i) (inputRole i)).position
      (x.path (inputRow i) (inputRole i)).siblings
  balance : Conservation x

theorem certify {H hash ledger pv} (x : Extracted H hash ledger pv)
    (node : ∀ a b, H.out (.node a b) = hash (pair a b)) (zero : H.zero = 0)
    (owners : LedgerOwners hash ledger) :
    Certified x :=
  ⟨x.publicRoot, TransactStatement.refund_eq pv x.refundGate, x.amounts.settledAsset,
    x.amounts.outputs_settled, recorded_input x node zero owners,
    conserves x node zero⟩

end SealStark.TransactSettlement

import SealPool.StatementSponge
import SealPool.Step
import SealStark.KAbsorb
import SealStark.PackedSettlementDecode
import SealStark.StatementReexport
import SealStark.RootSplit
import SealStark.TransactSettlement

/-! Compose the generated settlement models after recursive STARK extraction.
A configured extractor supplies the actual local AIR equations for the
authenticated openings and transcript. Hash failures have concrete preimages. -/

namespace SealStark.BatchSettlementSoundness

open KoalaBear SealPool NoteCommitments
open RecursiveStatements (Slots)

abbrev Slot := BatchStatement.Slot
abbrev Byte := CalldataField.Byte
abbrev Permute := StatementSponge.State Field → StatementSponge.State Field

inductive Capacity where
  | eight
  | sixteen

def Capacity.height : Capacity → ℕ
  | .eight => 3
  | .sixteen => 4

abbrev Capacity.slots (c : Capacity) := 2^c.height

/-- The note commitment takes the first eight lanes of the same reference
Poseidon permutation used by the recursive digest tree. -/
def noteHash (permute : Permute) : Input → Digest :=
  fun input i => permute input (i.castLE (by decide))

def keccak : BatchStatement.Hash := KAbsorb.referenceHash KAbsorb.keccakPermutation

def canonicalSlot (s : RecursiveStatements.Slot Field) : Slot :=
  fun i => ⟨(s.get i).val, ZMod.val_lt _⟩

def canonicalSlots {h : ℕ} (s : Slots Field h) : Fin (2^h) → Slot :=
  fun i => canonicalSlot (RecursiveStatements.atSlot s i)

/-- For a root present in the pool, extraction supplies the spend equations
for its committed snapshot. Padding can have a root that is absent. -/
def Client (H : Hash Digest) (permute : Permute) (s : RecursiveStatements.Slot Field) : Prop :=
  ∀ notes : List Note,
    TransactStatement.root (canonicalSlot s) = rootOf H (notes.map (commit (noteHash permute))) →
    Nonempty (TransactSettlement.Extracted H (noteHash permute) notes (canonicalSlot s))

/-- Local evidence extracted from a root proof and its recursive children.
Each published digest is linked to its producing circuit rows. -/
structure BatchRows (valid : RecursiveStatements.Slot Field → Prop) (permute : Permute) (c : Capacity)
    (publicDigest : Fin 16 → Field) where
  slots : Slots Field c.height
  childDigest : RecursiveStatements.Digest Field
  children : StatementReexport.PublishedTree permute valid c.height childDigest
  kTree : StatementSponge.TreeRun 0 permute slots childDigest
  wires : Fin (152*c.slots) → KStatement.Limb
  bits : Fin c.slots → Fin 76 → KStatement.Bits 31
  words : ∀ s j, KStatement.WordGates (canonicalSlots slots s j) (bits s j)
    (KStatement.piecesAt wires s j)
  states : ℕ → KAbsorb.LimbState
  absorb : KAbsorb.Run wires KAbsorb.keccakPermutation states
  wrapLayer : StatementReexport.Layer Field 16
  rootLayer : StatementReexport.Layer Field 16
  wrapped : Fin 16 → Field
  wrap : StatementReexport.Checks wrapLayer
    (fun j => (states (KAbsorb.blocks c.slots) (j.castLE (by decide))).toNat) wrapped
  root : StatementReexport.Checks rootLayer wrapped publicDigest

/-- The batch argument only needs the settlement consequences of each leaf.
A more concrete extractor can supply the trace checks instead. -/
abbrev ExtractedBatch (H : Hash Digest) (permute : Permute) :=
  BatchRows (Client H permute) permute

def PerSlot (H : Hash Digest) (permute : Permute) {n : ℕ}
    (rows : Fin n → Slot) (ledger : Fin n → List Note) (settled : Fin n → Prop) : Prop :=
  ∀ i, settled i → ∃ x : TransactSettlement.Extracted H (noteHash permute) (ledger i) (rows i),
    TransactSettlement.Certified x

def PoseidonCollision (permute : Permute) : Prop :=
  ∃ a b : List Field, a ≠ b ∧ StatementSponge.sponge 0 permute a = StatementSponge.sponge 0 permute b

def KeccakCollision : Prop := ∃ a b : List Byte, a ≠ b ∧ keccak a = keccak b

/-- Bind the public rows and their spend consequences to the root's digest.
The padding bytes are those hashed by the route. The settled predicate
selects the rows the pool executes (`Settles` on the packed route). -/
theorem certify {H : Hash Digest} {permute : Permute} {c : Capacity} {n : ℕ}
    (bound : n ≤ c.slots) (rows : Fin n → Slot) (padding : List Byte)
    (x : ExtractedBatch H permute c (StatementReexport.digestValues (keccak (BatchStatement.encode rows ++ padding))))
    (ledger : Fin n → List Note) (settled : Fin n → Prop)
    (registered : ∀ i, settled i →
      TransactStatement.root (rows i) = rootOf H ((ledger i).map (commit (noteHash permute))))
    (node : ∀ a b, H.out (.node a b) = noteHash permute (pair a b)) (zero : H.zero = 0)
    (owners : ∀ i, settled i → TransactSettlement.LedgerOwners (noteHash permute) (ledger i)) :
    PerSlot H permute rows ledger settled ∨ PoseidonCollision permute ∨ KeccakCollision := by
  let full := canonicalSlots x.slots
  have kDigest : (fun j : Fin 16 => ((x.states (KAbsorb.blocks c.slots)
      (j.castLE (by decide))).toNat : Field)) =
      StatementReexport.digestValues (keccak (BatchStatement.encode full)) := by
    funext j
    exact congrArg (fun k : ℕ => (k : Field))
      (KAbsorb.statement_digest full x.wires x.bits x.words x.absorb j)
  have rootDigest := (StatementReexport.wrap_root x.wrap x.root).trans kDigest
  have heads := congrArg BatchStatement.limbs
    (StatementReexport.digestValues_injective rootDigest)
  rcases BatchStatement.prefix_binding bound rows full padding keccak heads with exactRows | mismatch
  · rcases StatementSponge.verified_slots x.kTree x.children.verified with all | spongeCollision
    · left
      intro i active
      have known := registered i active
      have same : rows i = full (Fin.castLE bound i) := funext (exactRows i)
      have valid := RecursiveStatements.all_at all (Fin.castLE bound i)
      change ∀ notes : List Note, TransactStatement.root (full (Fin.castLE bound i)) =
        rootOf H (notes.map (commit (noteHash permute))) →
        Nonempty (TransactSettlement.Extracted H (noteHash permute) notes (full (Fin.castLE bound i))) at valid
      rw [← same] at valid
      obtain ⟨client⟩ := valid (ledger i) known
      exact ⟨client, TransactSettlement.certify client node zero (owners i active)⟩
    · obtain ⟨_, _, a, _, b, _, distinct, equal⟩ := spongeCollision
      exact Or.inr (Or.inl ⟨a, b, distinct, equal⟩)
  · exact Or.inr (Or.inr ⟨_, _, mismatch⟩)

/-- Path acceptance for the two root capacities. Only the sixteen-slot root
exposes the two-cache split path. -/
inductive Route (hash : RootSplit.Hash) (preprocessed : OpeningBinding.Digest) (heads : RootSplit.Heads) :
    Capacity → Prop where
  | inline {c siblings} (ok : RootSplit.inline hash preprocessed heads siblings = some []) :
    Route hash preprocessed heads c
  | split {cache} (reach : RootSplit.Reachable hash preprocessed cache)
      (ok : RootSplit.split hash cache heads) : Route hash preprocessed heads .sixteen

def CacheCollision (hash : RootSplit.Hash) (preprocessed : OpeningBinding.Digest)
    (heads : RootSplit.Heads) : Prop :=
  ∃ (fri : Bool) (h : RootSplit.Head fri) (siblings : List OpeningBinding.Digest),
    RootSplit.checkPath hash preprocessed fri h siblings = some [] ∧
    RootSplit.Collision hash (RootSplit.encode h) (RootSplit.encode (heads.at fri))

/-- Apply the extraction assumption to the rows authenticated by either path.
The shared prefix evidence carries the transcript indices and duplicate
checks. Extraction must establish the actual batch/tree/statement equations
for those rows and the public digest, before any spend conclusions are used. -/
theorem statement_to_settlement {H : Hash Digest} {permute : Permute} {c : Capacity}
    {hash : RootSplit.Hash} {preprocessed : OpeningBinding.Digest} {heads : RootSplit.Heads} {words}
    (evaluated : RootSplit.EvaluatedClaims heads words)
    (route : Route hash preprocessed heads c) {n : ℕ} (bound : n ≤ c.slots)
    (rows : Fin n → Slot) (padding : List Byte)
    (extract : RootSplit.AuthenticatedRows hash preprocessed heads words →
      Nonempty (ExtractedBatch H permute c (StatementReexport.digestValues
        (keccak (BatchStatement.encode rows ++ padding)))))
    (ledger : Fin n → List Note) (settled : Fin n → Prop)
    (registered : ∀ i, settled i →
      TransactStatement.root (rows i) = rootOf H ((ledger i).map (commit (noteHash permute))))
    (node : ∀ a b, H.out (.node a b) = noteHash permute (pair a b)) (zero : H.zero = 0)
    (owners : ∀ i, settled i → TransactSettlement.LedgerOwners (noteHash permute) (ledger i)) :
    (PerSlot H permute rows ledger settled ∨ PoseidonCollision permute ∨ KeccakCollision) ∨
      CacheCollision hash preprocessed heads := by
  have proceed (auth : RootSplit.AuthenticatedRows hash preprocessed heads words) :
      PerSlot H permute rows ledger settled ∨ PoseidonCollision permute ∨ KeccakCollision := by
    obtain ⟨x⟩ := extract auth
    exact certify bound rows padding x ledger settled registered node zero owners
  cases route with
  | inline ok => exact Or.inl (proceed (RootSplit.inline_authenticates evaluated ok))
  | split reach ok =>
    exact (RootSplit.split_authenticates evaluated reach ok).imp proceed id

/-- With fewer than sixteen slots the pool expands one padding row to
fill the remaining slots before hashing. A full batch adds no bytes. -/
def packedPadding (n : ℕ) (pad : Fin 304 → Byte) : List Byte :=
  (List.replicate (16-n) (List.ofFn pad)).flatten

def packedPayload {n : ℕ} (raw : Fin (304*n) → Byte) (pad : Fin 304 → Byte) : List Byte :=
  List.ofFn raw ++ (if n < 16 then List.ofFn pad else [])

/-- The rows `settleVerified` settles (§B.4, `SealPool.Settle`): row `i`, as the pool reads it
(`pool i`), passes the static checks and is not skipped in the state `before i` in which the
loop reaches it. A row with a root the pool never committed, padding included, is skipped. -/
def Settles {D : Type} [DecidableEq D] (dep : SealPool.Deployment D) (env : SealPool.Env)
    {n : ℕ} (pool : Fin n → SealPool.Slot D) (before : Fin n → SealPool.State D) (i : Fin n) :
    Prop :=
  SealPool.SlotChecks dep (pool i) ∧ ¬ SealPool.SlotSkips dep env (before i) (pool i)

/-- On the packed route every row that settles is certified, and only those rows need a
registered root. The Keccak preimage used here is the expanded calldata, before Montgomery
decoding. -/
theorem sixteen_packed {H : Hash Digest} {permute : Permute} {hash : RootSplit.Hash}
    {preprocessed : OpeningBinding.Digest} {heads : RootSplit.Heads} {words} {n : ℕ}
    {D : Type} [DecidableEq D] (dep : SealPool.Deployment D) (env : SealPool.Env)
    (pool : Fin n → SealPool.Slot D) (before : Fin n → SealPool.State D)
    (evaluated : RootSplit.EvaluatedClaims heads words)
    (route : Route hash preprocessed heads .sixteen) (bound : n ≤ 16)
    (raw : Fin (304*n) → Byte) (pad : Fin 304 → Byte)
    (checked : ∀ (s : Fin n) g i,
      (PackedSettlementDecode.read (packedPayload raw pad) s g i).toNat < fieldSize)
    (extract : RootSplit.AuthenticatedRows hash preprocessed heads words →
      Nonempty (ExtractedBatch H permute .sixteen (StatementReexport.digestValues
        (keccak (List.ofFn raw ++ packedPadding n pad)))))
    (ledger : Fin n → List Note)
    (registered : ∀ i, Settles dep env pool before i →
      TransactStatement.root (BatchStatement.decode raw i) =
        rootOf H ((ledger i).map (commit (noteHash permute))))
    (node : ∀ a b, H.out (.node a b) = noteHash permute (pair a b)) (zero : H.zero = 0)
    (owners : ∀ i, Settles dep env pool before i →
      TransactSettlement.LedgerOwners (noteHash permute) (ledger i)) :
    (PerSlot H permute (BatchStatement.decode raw) ledger (Settles dep env pool before) ∨
      PoseidonCollision permute ∨ KeccakCollision) ∨ CacheCollision hash preprocessed heads := by
  have fits : 304*n < 2^256 := (Nat.mul_le_mul_left 304 bound).trans_lt (by decide)
  have canonical := PackedSettlementDecode.canonical_of_checked raw _ fits checked
  have decoded := BatchStatement.encode_decode raw canonical
  exact statement_to_settlement evaluated route bound (BatchStatement.decode raw) (packedPadding n pad)
    (fun auth => decoded.symm ▸ extract auth) ledger (Settles dep env pool before) registered node
    zero owners

end SealStark.BatchSettlementSoundness

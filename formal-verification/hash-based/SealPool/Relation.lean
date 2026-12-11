import SealPool.Hash

/-!
# The spend relations (SPEC §2.2–§2.3, §6.2–§6.3)

`RTransact` is `TransactAir<2, 3>`'s relation and `RConsolidate` is `ConsolidateAir<8, 1>`'s,
over integers and abstract digests. Statements hold what the pool reads from the public values;
the limb encodings (`ctx` as 8 limbs of 30 bits, `scope` as 5, shares as 8 of 16) are folded
into one value each. That the AIR constraints imply these relations is FV-2 (#41).
-/

namespace SealPool

variable {D : Type}

/-- A transact statement: the 76 public values (§2.2), as the pool reads them. -/
structure TxStmt (D : Type) where
  root : D
  /-- `nf[2]`. -/
  nf : List D
  /-- `cmOut[3]`: payment, change, relayer fee note. -/
  cmOut : List D
  /-- `pubAsset`: the position id when `publicOut ≠ 0`, else 0. -/
  pubAsset : PosId
  /-- Shares leaving the pool. -/
  publicOut : Nat
  /-- `ctx`, the (truncated) keccak of the call's context (§2.2). -/
  ctx : Nat
  scope : Nat
  refund : Bool

/-- A consolidation statement: the 93 public values (§6.2). -/
structure ConsStmt (D : Type) where
  root : D
  /-- `nf[8]`. -/
  nf : List D
  cmOut : D
  ctx : Nat
  scope : Nat

/-- The private values of one input (§2.3, §6.3). -/
structure Input (D : Type) where
  sk : D
  /-- `d`: the input is disabled (a dummy). -/
  dummy : Bool
  /-- `k`: the input is a pending note (§1.7). Always false in a consolidation. -/
  pending : Bool
  /-- `blind` of an ordinary note, `rho` of a pending note's precommitment. -/
  blind : D
  /-- The pair of a pending note. -/
  recipientPk : D
  refundPk : D
  shares : Nat
  index : Nat
  /-- Siblings, leaf level first. -/
  path : List D
  /-- `X` of a disabled input (its `rho` in §1.5). -/
  x : D

/-- The private values of one transact output: `(pre_j, shares_j)`, with `pre_j` opaque. -/
structure Output (D : Type) where
  pre : D
  shares : Nat

structure TxWitness (D : Type) where
  asset : PosId
  ins : List (Input D)
  outs : List (Output D)

structure ConsWitness (D : Type) where
  sk : D
  asset : PosId
  ins : List (Input D)
  outBlind : D
  outShares : Nat

section
variable (H : Hash D)

/-- The precommitment an input opens: ordinary `out(TAG_PRE ‖ pk(sk) ‖ blind)` or pending
`out(TAG_PEND ‖ compress(recipientPk, refundPk) ‖ rho)` (§2.3 item 3). -/
def Input.pre (i : Input D) : D :=
  if i.pending then pendPreOf H i.recipientPk i.refundPk i.blind else preOf H (pkOf H i.sk) i.blind

/-- `cm_i = cm(pre_i, asset, shares_i)` (§2.3 item 4). -/
def Input.cm (asset : PosId) (i : Input D) : D := cmOf H (i.pre H) asset i.shares

/-- The nullifier key block `C_i` (§2.3 item 2). -/
def Input.nkBlock (scope : Nat) (i : Input D) : Block D :=
  if i.pending then .nkPend (i.pre H) i.index scope
  else if i.dummy then .nkDummy i.sk i.index scope else .nk i.sk i.index scope

/-- `X_i`: the commitment of an enabled input, `rho` of a disabled one. -/
def Input.X (asset : PosId) (i : Input D) : D := if i.dummy then i.x else i.cm H asset

/-- `nf_i = compress(X_i, C_i)`. -/
def Input.nf (scope : Nat) (asset : PosId) (i : Input D) : D :=
  compress H (i.X H asset) (H.out (i.nkBlock H scope))

/-- The per-input conditions of §2.3 items 1–6 (and §6.3 items 1–5 with `pending = false`). -/
def Input.Valid (root : D) (asset : PosId) (refund : Bool) (i : Input D) : Prop :=
  ¬ (i.dummy = true ∧ i.pending = true) ∧
  (i.pending = true → pkOf H i.sk = (if refund then i.refundPk else i.recipientPk)) ∧
  (if i.dummy then i.shares = 0 else MemberPath H root (i.cm H asset) i.index i.path) ∧
  i.shares < SHARE_BOUND

/-- The transact relation R (§2.3). -/
def RTransact (st : TxStmt D) (w : TxWitness D) : Prop :=
  w.ins.length = 2 ∧ w.outs.length = 3 ∧
  (∀ i ∈ w.ins, i.Valid H st.root w.asset st.refund) ∧
  st.nf = w.ins.map (Input.nf H st.scope w.asset) ∧
  st.cmOut = w.outs.map (fun o => cmOf H o.pre w.asset o.shares) ∧
  (∀ o ∈ w.outs, o.shares < SHARE_BOUND) ∧ st.publicOut < SHARE_BOUND ∧
  (w.ins.map (·.shares)).sum = (w.outs.map (·.shares)).sum + st.publicOut ∧
  st.nf.Nodup ∧
  st.pubAsset = (if st.publicOut = 0 then 0 else w.asset)

/-- The consolidation relation (§6.3): one key, one position, ordinary inputs, the output a
note of the same key. -/
def RConsolidate (st : ConsStmt D) (w : ConsWitness D) : Prop :=
  w.ins.length = 8 ∧
  (∀ i ∈ w.ins, i.sk = w.sk ∧ i.pending = false ∧ i.Valid H st.root w.asset false) ∧
  st.nf = w.ins.map (Input.nf H st.scope w.asset) ∧
  st.cmOut = cmOf H (preOf H (pkOf H w.sk) w.outBlind) w.asset w.outShares ∧
  w.outShares < SHARE_BOUND ∧
  (w.ins.map (·.shares)).sum = w.outShares ∧
  st.nf.Nodup

/-- The blocks the relation evaluates for one input. -/
def Input.Blocks (scope : Nat) (asset : PosId) (i : Input D) (b : Block D) : Prop :=
  b = .pk i.sk ∨ b = .pre (pkOf H i.sk) i.blind ∨ b = .node i.recipientPk i.refundPk ∨
  b = .pend (compress H i.recipientPk i.refundPk) i.blind ∨ b = .note (i.pre H) asset ∨
  b = cmBlock H (i.pre H) asset i.shares ∨ b = i.nkBlock H scope ∨
  b = .node (i.X H asset) (H.out (i.nkBlock H scope)) ∨ b ∈ pathBlocks H (i.cm H asset) i.index i.path

def TxWitness.Blocks (st : TxStmt D) (w : TxWitness D) (b : Block D) : Prop :=
  (∃ i ∈ w.ins, i.Blocks H st.scope w.asset b) ∨
  (∃ o ∈ w.outs, b = .note o.pre w.asset ∨ b = cmBlock H o.pre w.asset o.shares)

def ConsWitness.Blocks (st : ConsStmt D) (w : ConsWitness D) (b : Block D) : Prop :=
  (∃ i ∈ w.ins, i.Blocks H st.scope w.asset b) ∨ b = .pk w.sk ∨
  b = .pre (pkOf H w.sk) w.outBlind ∨ b = .note (preOf H (pkOf H w.sk) w.outBlind) w.asset ∨
  b = cmBlock H (preOf H (pkOf H w.sk) w.outBlind) w.asset w.outShares

end

end SealPool

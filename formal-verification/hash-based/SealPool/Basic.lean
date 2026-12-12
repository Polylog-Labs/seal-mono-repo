/-!
# Constants and helpers

The protocol constants of `SealPool.sol` and docs/SPEC.md, and two small helpers. Values are
natural numbers: the relation of SPEC §2.3 and §6.3 is stated over integers, and the lift from
KoalaBear limbs to integers is the AIR's job (FV-2, #41).
-/

namespace SealPool

/-- An EVM address (160 bits). Token 0 is ETH. -/
abbrev Addr := Nat

/-- A position id, `token | mode << 160` (SPEC §1.3). It is also a note's `asset`. -/
abbrev PosId := Nat

/-- Tree depth (SPEC §0.3, OPEN_QUESTIONS Q5). -/
def TREE_DEPTH : Nat := 32

/-- `_insert` reverts `TreeFull` at index `2^32 − 1`, so a tree holds at most this many leaves. -/
def MAX_LEAVES : Nat := 2 ^ 32 - 1

/-- Shares and `publicOut` are below this bound (SPEC §1.3, §2.3 item 6). -/
def SHARE_BOUND : Nat := 2 ^ 128

/-- `MAX_SHARES = type(uint128).max`: the largest deposit amount and share count. -/
def MAX_SHARES : Nat := 2 ^ 128 - 1

/-- `REFUND_DELAY = 7 days` (SPEC §1.7). -/
def REFUND_DELAY : Nat := 7 * 24 * 60 * 60

/-- `VIRTUAL_SHARES` of an Aave position (SPEC §1.3). -/
def VIRTUAL_SHARES : Nat := 10 ^ 6

/-- `BATCH_SLOTS`: the most rows one batch settles (SPEC §B.4). -/
def BATCH_SLOTS : Nat := 16

/-- `BATCH_TAG = "seal/batch"` as a left-aligned, zero-padded bytes32: the actionHash of every
batch client proof (SPEC §B.4). -/
def BATCH_TAG : Nat := 0x7365616c2f6261746368 * 2 ^ 176

/-- `BATCH_MAX_AAVE_PAYOUTS` (SPEC §B.4). -/
def BATCH_MAX_AAVE_PAYOUTS : Nat := 2

/-- `positionId(token, mode) = token | mode << 160` for `token < 2^160`. -/
def positionId (token mode : Nat) : PosId := token + mode * 2 ^ 160

/-- The token of a position: its low 160 bits (`_token`). -/
def tokenOf (id : PosId) : Addr := id % 2 ^ 160

/-- The mode of a position: `id >> 160` (0 idle, 1 Aave). -/
def modeOf (id : PosId) : Nat := id / 2 ^ 160

/-- `f` is injective on the values that satisfy `S`. Every collision premise has this form,
over the finite set of values one history uses (never over the whole domain, where it would
be false for a real hash). -/
def InjOn {α β : Type} (f : α → β) (S : α → Prop) : Prop :=
  ∀ a b, S a → S b → f a = f b → a = b

/-- Point update of a map. -/
def upd {α β : Type} [DecidableEq α] (f : α → β) (a : α) (v : β) : α → β :=
  fun x => if x = a then v else f x

@[simp] theorem upd_same {α β : Type} [DecidableEq α] (f : α → β) (a : α) (v : β) :
    upd f a v a = v := by simp [upd]

theorem upd_other {α β : Type} [DecidableEq α] (f : α → β) {a x : α} (v : β) (h : x ≠ a) :
    upd f a v x = f x := by simp [upd, h]

end SealPool

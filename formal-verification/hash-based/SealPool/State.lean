import SealPool.Relation

/-!
# Deployment and state (SPEC §0.4, §1.3, §1.7, §4.9)

The state holds `SealPool`'s storage, the balances that back it, and ghost fields: the opening
of each leaf as its creator knows it, the accepted proofs with their extracted witnesses, and
the payments made. Ghost fields never influence a transition; they are what the goals talk
about.
-/

namespace SealPool

variable {D : Type}

/-- The words of a transact or consolidation `ctx` that vary per call (§2.2). `CTX_TAG`,
`chainId` and `pool` are folded into `Deployment.ctxHash`; the model fixes the chain id (§1.6). -/
structure CtxArgs where
  recipient : Addr
  relayer : Addr
  fee : Nat
  actionHash : Nat
  memoHash : Nat
  hint : Nat
  expiry : Nat
  deriving DecidableEq

/-- The parameters of one pool, fixed for its lifetime. `scope` and `ctxHash` include the chain
id: the contracts read `block.chainid` on every call, and the model takes it as fixed (§1.6). -/
structure Deployment (D : Type) where
  H : Hash D
  /-- This pool's scope (§1.6), `keccak256(SCOPE_TAG, chainId, pool)` in 5 limbs. -/
  scope : Nat
  /-- `keccak256(abi.encode(CTX_TAG, chainId, pool, …))` kept to 240 bits (§2.2). -/
  ctxHash : CtxArgs → Nat
  /-- `POOL_MANAGER` (§4.9). -/
  manager : Addr
  /-- The constructor's `block.timestamp`, when the empty root is marked known. -/
  deployTime : Nat
  /-- `aavePool ≠ 0`. -/
  aaveEnabled : Bool
  /-- `weth`, the reserve of ETH's Aave position (0: none). -/
  weth : Addr
  /-- `rootVerifier ≠ 0`. -/
  batchEnabled : Bool
  /-- `consolidateVerifier ≠ 0`. -/
  consolidateEnabled : Bool
  /-- `registerPosition`'s checks on the token: code, neither the pool nor an aToken of the
  Aave market, and for an Aave listing a reserve whose aToken checks out (§4.9). -/
  listable : Addr → Nat → Bool

/-- `positionId(token, mode)` does not revert (§1.3): a known, enabled mode, and no Aave
position for WETH or for ETH without WETH. -/
def ValidPosition (dep : Deployment D) (token mode : Nat) : Prop :=
  token < 2 ^ 160 ∧ mode ≤ 1 ∧
  (mode = 1 → dep.aaveEnabled = true ∧ (if token = 0 then dep.weth ≠ 0 else token ≠ dep.weth))

/-- The opening of a leaf as its creator knows it (ghost): `cm = cm(pre, asset, shares)`. -/
structure Note (D : Type) where
  pre : D
  asset : PosId
  shares : Nat
  /-- When it was inserted. -/
  time : Nat

/-- A proof the pool accepted at time `now`, with the witness extracted for it (ghost). -/
inductive Accepted (D : Type) where
  | tx (st : TxStmt D) (w : TxWitness D) (now : Nat)
  | cons (st : ConsStmt D) (w : ConsWitness D) (now : Nat)

/-- The nullifiers an accepted proof marked. -/
def Accepted.nfs : Accepted D → List D
  | .tx st _ _ => st.nf
  | .cons st _ _ => st.nf

/-- A token movement out of the pool (ghost log). -/
structure Payment where
  token : Addr
  payee : Addr
  amount : Nat
  /-- An ETH push that failed and was credited to `pending` instead. -/
  deferred : Bool

structure State (D : Type) where
  /-- The tree's leaves in insertion order; `nextIndex = leaves.length`. The contract stores
  only the frontier (`branch`), which `rootOf` abstracts. -/
  leaves : List D
  /-- First commit time of each root, 0 if unknown (`rootTime`). -/
  rootTime : D → Nat
  nullifierSpent : D → Bool
  totalShares : PosId → Nat
  registered : PosId → Bool
  /-- ETH credits for `claim`, as (payee, amount) entries (`pending`). -/
  pending : List (Addr × Nat)
  /-- The pool's balance of each token; ETH is token 0. -/
  bal : Addr → Nat
  /-- The pool's aToken balance per reserve token (aWETH under token 0). -/
  aBal : Addr → Nat
  /-- Ghost: the opening of each leaf, parallel to `leaves`. -/
  notes : List (Note D)
  /-- Ghost: the accepted proofs and their extracted witnesses, in order. -/
  accepted : List (Accepted D)
  /-- Ghost: every payment, in order. -/
  payments : List Payment

/-- `pending[payee]`. -/
def pendingOf (s : State D) (a : Addr) : Nat :=
  ((s.pending.filter (·.1 = a)).map (·.2)).sum

/-- `currentRoot()`. -/
def currentRoot (H : Hash D) (s : State D) : D := rootOf H s.leaves

/-- The state the constructor leaves: the empty tree's root is known (§0.4). -/
def initState [DecidableEq D] (dep : Deployment D) : State D where
  leaves := []
  rootTime := upd (fun _ => 0) (rootOf dep.H []) dep.deployTime
  nullifierSpent := fun _ => false
  totalShares := fun _ => 0
  registered := fun _ => false
  pending := []
  bal := fun _ => 0
  aBal := fun _ => 0
  notes := []
  accepted := []
  payments := []

end SealPool

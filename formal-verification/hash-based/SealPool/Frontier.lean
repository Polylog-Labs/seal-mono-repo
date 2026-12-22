import SealPool.Merkle
import SealPool.History

/-!
# Equivalence of the append frontier and the full Merkle tree

Model the two loops of `SealPool._insert` and `currentRoot` at the level of hashes.
The register at level h is relevant only if bit h of the count is one. It then stores
the root of the last complete left subtree at that level. All other register values
can be arbitrary, including stale values left by a carry.
-/

namespace SealPool.Frontier

variable {D : Type} (H : Hash D)

/-- Only the first `TREE_DEPTH` entries of `branch` are read. -/
structure Cache (D : Type) where
  count : Nat
  branch : Nat → D

def empty : Cache D := ⟨0, fun _ => H.zero⟩

private def tail (b : Nat → D) (i : Nat) := b (i + 1)

private def push (x : D) (b : Nat → D) : Nat → D
  | 0 => x
  | i + 1 => b i

/-- `_insert` starts with size = index + 1. Stop and write on the first odd size.
An even size completes the current subtree and carries its hash to the next level. -/
def carry : Nat → Nat → D → (Nat → D) → (Nat → D)
  | 0, _, _, b => b
  | n + 1, size, node, b =>
    if size % 2 = 1 then push node (tail b)
    else push (b 0) (carry n (size / 2) (compress H (b 0) node) (tail b))

def insert (c : Cache D) (x : D) : Option (Cache D) :=
  if c.count ≥ MAX_LEAVES then none
  else some ⟨c.count + 1, carry H TREE_DEPTH (c.count + 1) x c.branch⟩

/-- `currentRoot` supplies one sibling to the path hasher for each bit of the count.
The shifted count at height h is the original count divided by 2^h. -/
def siblings : Nat → Nat → Nat → (Nat → D) → List D
  | 0, _, _, _ => []
  | n + 1, h, j, b =>
    (if j % 2 = 1 then b 0 else zeroAt H h) :: siblings n (h + 1) (j / 2) (tail b)

def root (c : Cache D) : D :=
  climb H H.zero c.count (siblings H TREE_DEPTH 0 c.count c.branch)

/-- At height h and subtree index j, the occupied register is the subtree to
the left of j. The parent has index j / 2. -/
def Stores (xs : List D) : Nat → Nat → Nat → (Nat → D) → Prop
  | 0, _, _, _ => True
  | n + 1, h, j, b =>
    (j % 2 = 1 → b 0 = nodeAt H xs h (j - 1)) ∧ Stores xs n (h + 1) (j / 2) (tail b)

structure Correct (xs : List D) (c : Cache D) : Prop where
  count : c.count = xs.length
  fits : xs.length ≤ MAX_LEAVES
  stores : Stores H xs TREE_DEPTH 0 c.count c.branch

/-- Appending to the right cannot change the root of a complete subtree. -/
private theorem complete (xs ys : List D) : ∀ h j,
    (j + 1) * 2 ^ h ≤ xs.length → nodeAt H (xs ++ ys) h j = nodeAt H xs h j
  | 0, j, done => by
    have lt : j < xs.length := by simp at done; omega
    simp only [nodeAt, List.getD_eq_getElem?_getD, List.getElem?_append_left lt]
  | h + 1, j, done => by
    rw [Nat.pow_succ', ← Nat.mul_assoc] at done
    have left := Nat.le_trans (Nat.mul_le_mul_right (2 ^ h) (show 2 * j + 1 ≤ (j + 1) * 2 by omega)) done
    have right := Nat.le_trans (Nat.mul_le_mul_right (2 ^ h) (show 2 * j + 1 + 1 ≤ (j + 1) * 2 by omega)) done
    rw [nodeAt_succ, nodeAt_succ, complete xs ys h _ left, complete xs ys h _ right]

private theorem lower_parent {j h len : Nat} (lower : j * 2 ^ h ≤ len) :
    j / 2 * 2 ^ (h + 1) ≤ len := by
  rw [Nat.pow_succ', ← Nat.mul_assoc]
  exact Nat.le_trans (Nat.mul_le_mul_right _ (by omega)) lower

private theorem upper_parent {j h len : Nat} (upper : len < (j + 1) * 2 ^ h) :
    len < (j / 2 + 1) * 2 ^ (h + 1) := by
  rw [Nat.pow_succ', ← Nat.mul_assoc]
  exact Nat.lt_of_lt_of_le upper (Nat.mul_le_mul_right _ (by omega))

private theorem stable (xs ys : List D) : ∀ n h j b,
    Stores H xs n h j b → j * 2 ^ h ≤ xs.length → Stores H (xs ++ ys) n h j b
  | 0, _, _, _, _, _ => trivial
  | n + 1, h, j, b, stored, lower => by
    obtain ⟨left, rest⟩ := stored
    refine ⟨fun odd => ?_, stable xs ys n (h + 1) (j / 2) (tail b) rest (lower_parent lower)⟩
    rw [left odd, complete H xs ys]
    rwa [show j - 1 + 1 = j by omega]

/-- During insertion, the running value is the rightmost completed subtree of
the extended list. The old frontier supplies its left sibling at each carry. -/
private theorem carry_stores (xs : List D) (x : D) : ∀ n h j b,
    Stores H xs n h j b → j * 2 ^ h ≤ xs.length →
    Stores H (xs ++ [x]) n h (j + 1)
      (carry H n (j + 1) (nodeAt H (xs ++ [x]) h j) b)
  | 0, _, _, _, _, _ => trivial
  | n + 1, h, j, b, stored, lower => by
    obtain ⟨left, rest⟩ := stored
    rw [carry]
    split
    · rename_i stop
      refine ⟨fun _ => rfl, ?_⟩
      rw [show (j + 1) / 2 = j / 2 by omega]
      exact stable H xs [x] n (h + 1) (j / 2) (tail b) rest (lower_parent lower)
    · rename_i even
      have odd : j % 2 = 1 := by omega
      have parent : compress H (b 0) (nodeAt H (xs ++ [x]) h j) =
          nodeAt H (xs ++ [x]) (h + 1) (j / 2) := by
        rw [nodeAt_succ, show 2 * (j / 2) + 1 = j by omega,
          show 2 * (j / 2) = j - 1 by omega, left odd, complete H xs [x] h (j - 1)]
        rwa [show j - 1 + 1 = j by omega]
      refine ⟨fun impossible => (even impossible).elim, ?_⟩
      rw [parent, show (j + 1) / 2 = j / 2 + 1 by omega]
      exact carry_stores xs x n (h + 1) (j / 2) (tail b) rest (lower_parent lower)

/-- Even indices have empty right siblings. Odd indices use the stored left sibling.
Thus every sibling supplied to the path hasher is the one in the full tree. -/
private theorem path (xs : List D) : ∀ n h j b,
    Stores H xs n h j b → xs.length < (j + 1) * 2 ^ h →
    siblings H n h j b = sibs H xs h n j
  | 0, _, _, _, _, _ => rfl
  | n + 1, h, j, b, stored, upper => by
    obtain ⟨left, rest⟩ := stored
    rw [siblings, sibs, path xs n (h + 1) (j / 2) (tail b) rest (upper_parent upper)]
    by_cases odd : j % 2 = 1
    · simp [sib, odd, left odd]
    · have none := nodeAt_empty H xs h (j + 1) (Nat.le_of_lt upper)
      simp [sib, show j % 2 = 0 by omega, none]

private theorem blank (xs : List D) : ∀ n h b, Stores H xs n h 0 b
  | 0, _, _ => trivial
  | n + 1, h, b => ⟨by simp, blank xs n (h + 1) (tail b)⟩

theorem initial : Correct H [] (empty H) := ⟨rfl, Nat.zero_le _, blank H [] _ _ _⟩

variable {H : Hash D} {xs : List D} {c : Cache D}

/-- Every permitted insertion maintains the count and branch invariant. -/
theorem Correct.append (ok : Correct H xs c) (x : D) (room : xs.length < MAX_LEAVES) :
    ∃ next, insert H c x = some next ∧ Correct H (xs ++ [x]) next := by
  have fits : ¬ c.count ≥ MAX_LEAVES := by rw [ok.count]; omega
  refine ⟨_, by rw [insert, ite_eq_right fits], ?_⟩
  have next := carry_stores H xs x TREE_DEPTH 0 c.count c.branch ok.stores (by simp [ok.count])
  have last : nodeAt H (xs ++ [x]) 0 c.count = x := by
    simp [nodeAt, List.getD_eq_getElem?_getD, ok.count]
  rw [last] at next
  exact ⟨by simp [ok.count], by simp; omega, next⟩

theorem Correct.full (ok : Correct H xs c) (full : xs.length = MAX_LEAVES) (x : D) :
    insert H c x = none := by simp [insert, ok.count, full]

/-- The zero leaf at the next insertion index, hashed with the selected siblings,
gives the model's full root for every cache satisfying the invariant. -/
theorem Correct.currentRoot (ok : Correct H xs c) : root H c = rootOf H xs := by
  have index : c.count < 2 ^ TREE_DEPTH := by
    have fits := ok.fits
    rw [ok.count]
    unfold TREE_DEPTH
    unfold MAX_LEAVES at fits
    omega
  have vacant : nodeAt H xs 0 c.count = H.zero := by
    simp [nodeAt, List.getD_eq_getElem?_getD, ok.count]
  have proof := path H xs TREE_DEPTH 0 c.count c.branch ok.stores (by simp [ok.count])
  rw [root, proof, ← vacant, climb_sibs, Nat.div_eq_of_lt index, Nat.zero_add, rootOf]

/-- A sequence of insertions either maintains the invariant for all new leaves
or hits TreeFull. No prefix of a failed sequence is returned to its caller. -/
theorem Correct.appendMany (ok : Correct H xs c) (ys : List D) :
    if xs.length + ys.length ≤ MAX_LEAVES then
      ∃ next, ys.foldlM (insert H) c = some next ∧ Correct H (xs ++ ys) next
    else ys.foldlM (insert H) c = none := by
  induction ys generalizing xs c with
  | nil =>
    rw [List.length_nil, Nat.add_zero, ite_eq_left ok.fits]
    exact ⟨c, rfl, by simpa using ok⟩
  | cons y ys ih =>
    rw [List.length_cons, List.foldlM_cons]
    by_cases room : xs.length < MAX_LEAVES
    · obtain ⟨mid, step, valid⟩ := ok.append y room
      rw [step]
      have rest := ih valid
      simpa [List.append_assoc, Nat.add_right_comm, Nat.add_assoc, Nat.add_comm,
        Nat.add_left_comm] using rest
    · have full := ok.fits
      rw [ite_eq_right (by omega), ok.full (by omega) y]
      rfl

/-- Starting from the empty frontier, the incremental loop computes the full
tree's count and root for any sequence fitting the contract's depth-32 limit. -/
theorem fold_root (H : Hash D) (leaves : List D) (fits : leaves.length ≤ MAX_LEAVES) :
    ∃ c, leaves.foldlM (insert H) (empty H) = some c ∧ c.count = leaves.length ∧
      root H c = rootOf H leaves := by
  have run := (initial H).appendMany leaves
  rw [List.length_nil, Nat.zero_add, ite_eq_left fits, List.nil_append] at run
  obtain ⟨c, built, valid⟩ := run
  exact ⟨c, built, valid.count, valid.currentRoot⟩

/-- The state transition used for transaction outputs and consolidations agrees
with the cache loop on success or failure, leaf count and current root. -/
theorem insertLeaves_agree {s : State D} (ok : Correct H s.leaves c)
    (cs : List D) (ns : List (Note D)) :
    (cs.foldlM (insert H) c).map (fun t => (t.count, root H t)) =
    (insertLeaves s cs ns).map (fun t => (t.leaves.length, currentRoot H t)) := by
  have run := ok.appendMany cs
  unfold insertLeaves
  split
  · rename_i fits
    rw [ite_eq_left fits] at run
    obtain ⟨t, built, valid⟩ := run
    rw [built, Option.map_some, Option.map_some, valid.count, valid.currentRoot]
    rfl
  · rename_i full
    rw [ite_eq_right full] at run
    rw [run]
    rfl

private theorem output_bound [DecidableEq D] {s mid s' : State D} {dep : Deployment D} {env : Env}
    {st : TxStmt D} {w : TxWitness D} {recipient relayer fee : Nat}
    (settled : settleTx s st w env.now = some mid)
    (paid : if st.publicOut = 0 then s' = mid else
      payout dep env mid st.pubAsset st.publicOut recipient relayer fee = some s') :
    s'.leaves.length ≤ MAX_LEAVES := by
  rw [(History.payout_fields paid).1]
  unfold settleTx insertLeaves at settled
  split at settled
  · rename_i room
    simp only [Option.map_some, Option.some.injEq] at settled
    subst mid
    simpa only [List.length_append] using room
  · simp at settled

variable [DecidableEq D] {dep : Deployment D} {env : Env} {s s' : State D}

private theorem batch_bound {slots : List (Slot D)} (rows : Settle dep env s slots s') :
    s.leaves.length ≤ MAX_LEAVES → s'.leaves.length ≤ MAX_LEAVES := by
  induction rows with
  | nil => exact id
  | skip _ _ _ ih => exact ih
  | settle _ _ hs hp _ ih => exact fun _ => ih (output_bound hs hp)

/-- A reachable frontier has at most the number of leaves the pool can insert. -/
theorem capacity {now : Nat} (reached : Reachable dep now s) :
    s.leaves.length ≤ MAX_LEAVES := by
  induction reached with
  | init => exact Nat.zero_le _
  | step _ _ move ih =>
    cases move with
    | registerPosition | commitRoot | claim | claimFor | donate | accrue => exact ih
    | deposit _ _ _ _ _ _ _ _ space => simpa only [List.length_append, List.length_singleton] using space
    | transact _ ht | transactForAction _ ht =>
      obtain ⟨_, _, _, _, _, _, _, _, _, _, _, hs, hp⟩ := ht
      exact output_bound hs hp
    | consolidate hc =>
      obtain ⟨_, _, _, _, _, _, _, _, ins⟩ := hc
      unfold insertLeaves at ins
      split at ins
      · rename_i room
        simp only [Option.map_some, Option.some.injEq] at ins
        cases ins
        simpa only [List.length_append] using room
      · simp at ins
    | settleVerified _ _ _ _ rows => exact batch_bound rows ih

/-- Replaying the leaf log of any reachable pool state through the incremental
algorithm succeeds and yields its current root. This includes skipped batch rows
and requires no premise about the verifier or hash collision resistance. -/
theorem reachable_root {now : Nat} (reached : Reachable dep now s) :
    ∃ c, s.leaves.foldlM (insert dep.H) (empty dep.H) = some c ∧
      c.count = s.leaves.length ∧ root dep.H c = currentRoot dep.H s :=
  fold_root dep.H s.leaves (capacity reached)

end SealPool.Frontier

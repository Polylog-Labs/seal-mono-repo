module

public import SealStark.CalldataField
public import Mathlib.Algebra.Order.BigOperators.Group.Finset
public import Mathlib.Data.Fin.Tuple.Basic

/-! Adaptive oracle queries before the first guess of a hidden leaf salt.
Fix the adversary's coins and the reference oracle's independent randomness.
Its state can include the full query transcript and the oracle cache. -/

@[expose] public section

namespace SealStark.SaltQueries

open KoalaBear

abbrev Salt := Fin 5 → Fin fieldSize

variable {State Query : Type*}

/-- The reference interaction chooses a query and returns its next state.
An alternative oracle can replace that next state according to its response. -/
def run (step : State → Option (Query × State)) (reply : State → Query → State → State) :
    ℕ → State → State
  | 0, s => s
  | t+1, s => match step s with
    | none => s
    | some (q, v) => run step reply t (reply s q v)

/-- Distinct candidate salts along the reference path. A query with no
decodable suffix contributes none. Repeated guesses count once. -/
def guesses (step : State → Option (Query × State)) (suffix : Query → Option Salt) :
    ℕ → State → Finset Salt
  | 0, _ => ∅
  | t+1, s => match step s with
    | none => ∅
    | some (q, v) => match suffix q with
      | none => guesses step suffix t v
      | some g => insert g (guesses step suffix t v)

theorem guesses_card (step : State → Option (Query × State)) (suffix : Query → Option Salt)
    (t : ℕ) (s : State) : (guesses step suffix t s).card ≤ t := by
  induction t generalizing s with
  | zero => simp [guesses]
  | succ t ih =>
    cases h : step s with
    | none => simp [guesses, h]
    | some pair =>
      obtain ⟨q,v⟩ := pair
      cases hs : suffix q with
      | none => simpa [guesses, h, hs] using (ih v).trans (Nat.le_succ t)
      | some g =>
        simpa only [guesses, h, hs] using
          (Finset.card_insert_le g (guesses step suffix t v)).trans (Nat.succ_le_succ (ih v))

/-- The reference and alternative views agree unless a query on the reference
path guesses a designated salt. This allows subsequent queries to depend on
all previous oracle replies. -/
theorem agree_until_guess {n : ℕ} (hidden : Fin n → Salt)
    (step : State → Option (Query × State)) (suffix : Query → Option Salt)
    (reply : State → Query → State → State)
    (miss : ∀ s q v, step s = some (q,v) → (∀ i, suffix q ≠ some (hidden i)) → reply s q v = v)
    (t : ℕ) (s : State) (nohit : ∀ i, hidden i ∉ guesses step suffix t s) :
    run step reply t s = run step (fun _ _ v => v) t s := by
  induction t generalizing s with
  | zero => rfl
  | succ t ih =>
    cases h : step s with
    | none => simp [run,h]
    | some pair =>
      obtain ⟨q,v⟩ := pair
      have tail : ∀ i, hidden i ∉ guesses step suffix t v := by
        intro i hi
        apply nohit i
        cases g : suffix q <;> simp [guesses,h,g,hi]
      have different (i) : suffix q ≠ some (hidden i) := by
        intro g
        exact nohit i (by simp [guesses,h,g])
      simpa only [run,h,miss s q v h different] using ih v tail

private theorem target_card {α : Type} [Fintype α] [DecidableEq α] (n : ℕ) (G : Finset α) (i : Fin (n+1)) :
    (Finset.univ.filter (fun x : Fin (n+1) → α => x i ∈ G)).card ≤
      G.card * (Fintype.card α)^n := by
  let S := Finset.univ.filter (fun x : Fin (n+1) → α => x i ∈ G)
  let encode (x : ↥S) : ↥G × (Fin n → α) :=
    (⟨x.val i, (Finset.mem_filter.mp x.property).2⟩, i.removeNth x.val)
  have inj : Function.Injective encode := by
    intro x y eq
    apply Subtype.ext
    apply (Fin.insertNthEquiv (fun _ : Fin (n+1) => α) i).symm.injective
    change (x.val i, i.removeNth x.val) = (y.val i, i.removeNth y.val)
    exact Prod.ext (congrArg (fun z : ↥G × (Fin n → α) => z.1.val) eq)
      (congrArg (fun z : ↥G × (Fin n → α) => z.2) eq)
  have bound := Fintype.card_le_of_injective encode inj
  simpa only [Fintype.card_coe, Fintype.card_prod, Fintype.card_fun, Fintype.card_fin, S] using bound

/-- Counts assignments where some target belongs to a fixed set of guesses. -/
theorem candidate_count_finset {α : Type} [Fintype α] [DecidableEq α] (n : ℕ) (G : Finset α) :
    (Finset.univ.filter (fun x : Fin (n+1) → α => ∃ i, x i ∈ G)).card ≤
      (n+1)*G.card*(Fintype.card α)^n := by
  let targets := fun i : Fin (n+1) => Finset.univ.filter (fun x : Fin (n+1) → α => x i ∈ G)
  apply (Finset.card_le_card (t := Finset.univ.biUnion targets) _).trans
  · simpa only [Finset.card_univ, Fintype.card_fin, Nat.mul_assoc] using
      Finset.card_biUnion_le_card_mul Finset.univ targets _
        (fun i _ => target_card n G i)
  · intro x hx
    obtain ⟨i,hi⟩ := (Finset.mem_filter.mp hx).2
    exact Finset.mem_biUnion.mpr ⟨i,Finset.mem_univ _,Finset.mem_filter.mpr ⟨Finset.mem_univ _,hi⟩⟩

theorem candidate_count (n : ℕ) (G : Finset Salt) :
    (Finset.univ.filter (fun x : Fin (n+1) → Salt => ∃ i, x i ∈ G)).card ≤
      (n+1)*G.card*(fieldSize^5)^n := by
  simpa only [Salt, Fintype.card_fun, Fintype.card_fin] using candidate_count_finset n G

/-- For n+1 independently uniform five-residue salts, count assignments that
can distinguish the two final states. The reference execution and initial
state are common to all assignments. Divide by (p^5)^(n+1) to obtain the
probability bound (n+1)*t/p^5. -/
theorem distinguishing_count (n t : ℕ) (initial : State)
    (step : State → Option (Query × State)) (suffix : Query → Option Salt)
    (reply : (Fin (n+1) → Salt) → State → Query → State → State)
    (miss : ∀ x s q v, step s = some (q,v) → (∀ i, suffix q ≠ some (x i)) → reply x s q v = v)
    [DecidableEq State] :
    (Finset.univ.filter (fun x => run step (reply x) t initial ≠
      run step (fun _ _ v => v) t initial)).card ≤ (n+1)*t*(fieldSize^5)^n := by
  let G := guesses step suffix t initial
  apply (Finset.card_le_card (t := Finset.univ.filter (fun x : Fin (n+1) → Salt => ∃ i, x i ∈ G)) _).trans
  · exact (candidate_count n G).trans (Nat.mul_le_mul_right _ (Nat.mul_le_mul_left _ (guesses_card _ _ _ _)))
  · intro x hx
    apply Finset.mem_filter.mpr
    refine ⟨Finset.mem_univ _, ?_⟩
    by_contra nohit
    exact (Finset.mem_filter.mp hx).2
      (agree_until_guess x step suffix (reply x) (miss x) t initial (not_exists.mp nohit))

open CalldataField

/-- The direct leaf serializer appends five Montgomery residues in little-endian
u32s. The salt in the game consists of the five underlying field values. -/
def montgomery (x : Fin fieldSize) : Fin (256^4) :=
  ⟨x.val * 2^32 % fieldSize, (Nat.mod_lt _ (by decide : 0 < fieldSize)).trans_le (by decide)⟩

theorem convert_back (x : Fin fieldSize) : fromMonty (montgomery x).val = x := by
  apply Fin.ext
  change ((x.val * 2^32 % fieldSize)*1057030144) % fieldSize = x.val
  rw [Nat.mod_mul_mod, Nat.mul_assoc, ← Nat.mul_mod_mod,
    show 2^32*1057030144 % fieldSize = 1 by decide, Nat.mul_one, Nat.mod_eq_of_lt x.isLt]

def saltBytes (x : Salt) : List Byte :=
  List.ofFn fun k : Fin 20 =>
    finFunctionFinEquiv.symm (montgomery (x ⟨k.val/4, by omega⟩)) ⟨k.val%4, Nat.mod_lt _ (by decide)⟩

def readTail (q : List Byte) (i : Fin 5) : Fin (256^4) :=
  finFunctionFinEquiv fun j : Fin 4 => q[q.length-20+4*i.val+j.val]?.getD 0

def directSuffix (q : List Byte) : Option Salt :=
  if 20 ≤ q.length ∧ ∀ i, (readTail q i).val < fieldSize then
    some (fun i => fromMonty (readTail q i).val)
  else none

private theorem read_appended (row : List Byte) (x : Salt) (i : Fin 5) :
    readTail (row ++ saltBytes x) i = montgomery (x i) := by
  apply finFunctionFinEquiv.symm.injective
  unfold readTail
  rw [Equiv.symm_apply_apply]
  funext j
  simp only [saltBytes, List.length_append, List.length_ofFn, Nat.add_sub_cancel]
  rw [List.getElem?_append_right (by omega), show row.length+4*i.val+j.val-row.length = 4*i.val+j.val by omega,
    List.getElem?_ofFn, dite_eq_left (by omega : 4*i.val+j.val < 20)]
  change finFunctionFinEquiv.symm (montgomery (x ⟨(4*i.val+j.val)/4, _⟩)) ⟨(4*i.val+j.val)%4, _⟩ = _
  have hi : (⟨(4*i.val+j.val)/4, by omega⟩ : Fin 5) = i := Fin.ext (by
    change (4*i.val+j.val)/4 = i.val
    omega)
  have hj : (⟨(4*i.val+j.val)%4, Nat.mod_lt _ (by decide)⟩ : Fin 4) = j := Fin.ext (by
    change (4*i.val+j.val)%4 = j.val
    omega)
  rw [hi, hj]

theorem directSuffix_append (row : List Byte) (x : Salt) :
    directSuffix (row ++ saltBytes x) = some x := by
  have len : 20 ≤ (row ++ saltBytes x).length := by simp [saltBytes]
  have canon (i : Fin 5) : (readTail (row ++ saltBytes x) i).val < fieldSize := by
    rw [read_appended]
    exact Nat.mod_lt _ (by decide)
  rw [directSuffix, ite_eq_left (And.intro len canon)]
  simp only [read_appended, convert_back]

/-- Substitute the concrete byte serializer into the distinguishing game.
The alternative oracle may differ only on a complete designated leaf preimage.
Each prefix may depend on the assignment, as in a multi-matrix leaf. -/
theorem direct_leaf_count (n t : ℕ) (initial : State) (step : State → Option (List Byte × State))
    (row : (Fin (n+1) → Salt) → Fin (n+1) → List Byte)
    (reply : (Fin (n+1) → Salt) → State → List Byte → State → State)
    (miss : ∀ x s q v, step s = some (q,v) →
      (∀ i, q ≠ row x i ++ saltBytes (x i)) → reply x s q v = v)
    [DecidableEq State] :
    (Finset.univ.filter (fun x => run step (reply x) t initial ≠
      run step (fun _ _ v => v) t initial)).card ≤ (n+1)*t*(fieldSize^5)^n := by
  apply distinguishing_count n t initial step directSuffix reply
  intro x s q v hs different
  apply miss x s q v hs
  intro i eq
  exact different i (eq ▸ directSuffix_append (row x i) (x i))

/-- Parameter arithmetic for the targeted guessing term. Bounding the number
of relevant hidden targets in a Merkle-tree simulation is a separate step. -/
theorem salt_budget {targets : ℕ} (h : targets ≤ 120) :
    targets * 2^148 ≤ fieldSize^5 :=
  (Nat.mul_le_mul_right _ h).trans (by decide)

/-- Salt-space bound for six leaf positions per query at 22 queries. -/
theorem replacement_salt_budget {targets : ℕ} (h : targets ≤ 6*22) :
    targets * 2^147 ≤ fieldSize^5 :=
  (Nat.mul_le_mul_right _ h).trans (by decide)

/-- The observer's advantage is at most the number of guesses divided by
the designated salt-space security factor, under the stated miss coupling. -/
theorem observer_budget (n t bits : ℕ) (space : (n+1)*2^bits ≤ fieldSize^5) (initial : State)
    (step : State → Option (List Byte × State)) (view : State → Bool)
    (row : (Fin (n+1) → Salt) → Fin (n+1) → List Byte)
    (reply : (Fin (n+1) → Salt) → State → List Byte → State → State)
    (miss : ∀ x s q v, step s = some (q,v) →
      (∀ i, q ≠ row x i ++ saltBytes (x i)) → reply x s q v = v)
    [DecidableEq State] :
    (Finset.univ.filter (fun x => view (run step (reply x) t initial) ≠
      view (run step (fun _ _ v => v) t initial))).card * 2^bits ≤
        t * Fintype.card (Fin (n+1) → Salt) := by
  let alt := fun x => run step (reply x) t initial
  let ref := run step (fun _ _ v => v) t initial
  have subset : (Finset.univ.filter (fun x => view (alt x) ≠ view ref)).card ≤
      (Finset.univ.filter (fun x => alt x ≠ ref)).card :=
    Finset.card_le_card (Finset.monotone_filter_right _ (fun _ _ h eq => h (congrArg view eq)))
  have bound := Nat.mul_le_mul_right (2^bits)
    (subset.trans (direct_leaf_count n t initial step row reply miss))
  simp only [Salt, Fintype.card_fun, Fintype.card_fin]
  rw [pow_succ (fieldSize^5)]
  calc
    _ ≤ (n+1)*t*(fieldSize^5)^n*2^bits := bound
    _ = (n+1)*2^bits*(t*(fieldSize^5)^n) := by ac_rfl
    _ ≤ fieldSize^5*(t*(fieldSize^5)^n) := Nat.mul_le_mul_right _ space
    _ = _ := by ac_rfl

/-- The probability that any Boolean observer distinguishes the two coupled
runs is at most t/2^148 for at most 120 designated leaves. The right-hand
factor is the cardinality of the full, uniform salt-assignment space. -/
theorem direct_observer_budget (n t : ℕ) (few : n+1 ≤ 120) (initial : State)
    (step : State → Option (List Byte × State)) (view : State → Bool)
    (row : (Fin (n+1) → Salt) → Fin (n+1) → List Byte)
    (reply : (Fin (n+1) → Salt) → State → List Byte → State → State)
    (miss : ∀ x s q v, step s = some (q,v) →
      (∀ i, q ≠ row x i ++ saltBytes (x i)) → reply x s q v = v)
    [DecidableEq State] :
    (Finset.univ.filter (fun x => view (run step (reply x) t initial) ≠
      view (run step (fun _ _ v => v) t initial))).card * 2^148 ≤
        t * Fintype.card (Fin (n+1) → Salt) :=
  observer_budget n t 148 (salt_budget few) initial step view row reply miss

end SealStark.SaltQueries

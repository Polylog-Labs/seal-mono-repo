module

public import SealStark.TraceBudget

/-! Statistical privacy of the salted trace experiment through two draws,
before opening any rows. The reference observer never learns the salts.
Condition on a reference transcript before counting candidate assignments. -/

@[expose] public section

namespace SealStark.TraceObserver

open TraceAlpha LeafCache LeafOracle SaltQueries KoalaBear OracleComp OracleSpec MeasureTheory
open SealPool.OpeningBinding
open scoped Classical ProbabilityTheory ENNReal

noncomputable section

local instance : SampleableType Digest := SampleableType.ofFintype _

variable {β : Type} {n : ℕ} {c : Bool}

abbrev Salts (n : ℕ) := Fin n → Salt
abbrev Rows (n : ℕ) := Salts n → Fin n → Wire

local instance (n : ℕ) : SampleableType (Salts n) := SampleableType.ofFintype _

/-- Sample one vector uniformly over all assignments to the rows. -/
def freshSalts (n : ℕ) : ProbComp (Salts n) := ($ᵗ Salts n)

def keys (row : Rows n) (x : Salts n) (i : Fin n) : Wire :=
  row x i ++ saltBytes (x i)

def failure (row : Rows n) (p : Salts n × MerkleSpec.QueryCache) : Prop :=
  ¬ Function.Injective (keys row p.1) ∨ touched (keys row p.1) p.2

def cost (n Q : ℕ) : ℝ≥0∞ := ↑(n.choose 2 + n * Q) / ↑(fieldSize ^ 5)

private theorem fixed_cache (row : Rows n) (pos : 0 < n)
    (lengths : ∀ x i, (keys row x i).length = traceBytes c)
    (cache : MerkleSpec.QueryCache) (Q : ℕ) (small : (occupied c cache).encard ≤ Q) :
    Pr{let x ← ($ᵗ Salts n)}[failure row (x,cache)] ≤ cost n Q := by
  cases n with
  | zero => omega
  | succ m =>
    have finite := Set.finite_of_encard_le_coe small
    let prior := finite.toFinset
    have size : prior.card ≤ Q := by
      rw [finite.encard_eq_coe_toFinset_card] at small
      exact_mod_cast small
    have count := preparation_failure m prior row
    have cover : ∀ x, failure row (x,cache) →
        ¬ Function.Injective (keys row x) ∨ ∃ i, keys row x i ∈ prior := by
      rintro x (bad | ⟨i,hi⟩)
      · exact .inl bad
      · exact .inr ⟨i,finite.mem_toFinset.mpr ⟨lengths x i,hi⟩⟩
    refine (prEvent_mono _ _ _ cover).trans ?_
    rw [SampleableType.prEvent_uniformSample]
    have positive : fieldSize ^ 5 ≠ 0 := by decide
    have total : Fintype.card (Salts (m+1)) = (fieldSize ^ 5)^(m+1) := by
      simp only [Salts,Salt,Fintype.card_fun,Fintype.card_fin]
    have nonzero : (↑(Fintype.card (Salts (m+1))) : ℝ≥0∞) ≠ 0 := by
      exact_mod_cast Fintype.card_ne_zero
    unfold cost
    rw [ENNReal.div_le_iff nonzero (by finiteness),← ENNReal.mul_div_right_comm,
      ENNReal.le_div_iff_mul_le (.inl (by exact_mod_cast positive)) (.inl (by finiteness)),
      total,← Nat.cast_mul,← Nat.cast_mul,Nat.cast_le]
    exact le_trans count (Nat.mul_le_mul_right _ (Nat.add_le_add_left (Nat.mul_le_mul_left _ size) _))

variable (seed : Seed) (pv : Fin (publicCount c) → FieldWord)
  (a z : ℕ) (commit : TraceZeta.Commit) (cache : MerkleSpec.QueryCache)
  (next : TraceZeta.Prefix → Labels c → OracleComp MerkleSpec β)

private theorem retained (q : Wire) (hit : (cache q).isSome)
    (out : β × MerkleSpec.QueryCache)
    (h : out ∈ support (reference seed pv a z commit cache next)) :
    (out.2 q).isSome := by
  simp only [reference,TraceZeta.simulator,TraceAlpha.simulator,bind_assoc,pure_bind,
    mem_support_bind_iff] at h
  obtain ⟨labels,_,⟨view,mid⟩,h₁,⟨r,last⟩,h₂,h₃⟩ := h
  have first := persists q (stage seed pv a labels) cache hit (view,mid) h₁
  have second := persists q (TraceZeta.second z commit view) mid first (r,last) h₂
  exact persists q (next (view,r) labels) last second out h₃

private theorem fixed_salts (row : Rows (count c)) (x : Salts (count c))
    (lengths : ∀ i, (keys row x i).length = traceBytes c) :
    ENNReal.ofReal (discreteTVDist (actual seed pv a z commit cache next (keys row x))
      (simulated seed pv a z commit cache next)) ≤
    Pr{let p ← reference seed pv a z commit cache next}[failure row (x,p.2)] := by
  by_cases bad : ¬ Function.Injective (keys row x) ∨ touched (keys row x) cache
  · rw [prEvent_eq_one_of_forall_mem_support _ _ ?_]
    · simpa using ENNReal.ofReal_le_ofReal (discreteTVDist.le_one _ _)
    intro p h
    rcases bad with dup | ⟨i,hi⟩
    · exact .inl dup
    · exact .inr ⟨i,retained seed pv a z commit cache next _ hi p h⟩
  · have inj := not_not.mp (not_or.mp bad).1
    have miss (i) : cache (keys row x i) = none := by
      cases h : cache (keys row x i) with
      | none => rfl
      | some d => exact (bad (.inr ⟨i,by simp [h]⟩)).elim
    exact (fresh seed pv a z commit cache next (keys row x) inj lengths miss).trans
      (prEvent_mono _ _ _ fun _ h => .inr h)

/-- Each row may depend on the entire salt vector. The statement,
commitment rule, observer and prior cache are fixed before sampling. -/
def salted (row : Rows (count c)) : ProbComp β := do
  let x ← freshSalts (count c)
  actual seed pv a z commit cache next (keys row x)

/-- The distance between real observations and the salt-free reference
is bounded by a birthday term plus a charge for earlier and later calls.
No fresh-leaf hypothesis is required. This stops before any openings. -/
theorem privacy (row : Rows (count c))
    (lengths : ∀ x i, (keys row x i).length = traceBytes c)
    (P Q : ℕ) (prior : (occupied c cache).encard ≤ P)
    (bound : ∀ p labels, IsQueryBoundP (next p labels) (fun q => q.length = traceBytes c) Q) :
    ENNReal.ofReal (discreteTVDist (salted seed pv a z commit cache next row)
      (simulated seed pv a z commit cache next)) ≤ cost (count c) (P + Q) := by
  let salts : ProbComp (Salts (count c)) := ($ᵗ Salts (count c))
  let ref := reference seed pv a z commit cache next
  let ideal := simulated seed pv a z commit cache next
  let real := fun x => actual seed pv a z commit cache next (keys row x)
  let pair := fun (x : Salts (count c)) (p : β × MerkleSpec.QueryCache) => (x,p.2)
  have first := discreteTVDist.ofReal_bind_bind_le_prEvent salts real (fun _ => ideal)
    (fun x => pair x <$> ref) (failure row) (fun x => by
      rw [prEvent_map]
      exact fixed_salts seed pv a z commit cache next row x (lengths x))
  have erase : (salts >>= fun _ => ideal) =ᵈ ideal := by
    let : MeasurableSpace β := ⊤
    exact evalDistEq_iff_evalDist_eq.mpr (OracleComp.evalDist_bind_const salts ideal)
  rw [discreteTVDist.congr_evalDistEq (EvalDistEq.refl _) erase] at first
  refine first.trans ?_
  have swap : (salts >>= fun x => pair x <$> ref) =ᵈ
      (ref >>= fun p => (fun x => pair x p) <$> salts) := by
    let : MeasurableSpace (Salts (count c) × MerkleSpec.QueryCache) := ⊤
    simp only [← bind_pure_comp]
    exact evalDistEq_iff_evalDist_eq.mpr (OracleComp.evalDist_bind_bind_swap salts ref
      (fun x p => pure (pair x p)))
  rw [swap.prEvent_eq]
  apply prEvent_bind_le_of_forall_le_of_support
  intro p hp
  rw [prEvent_map]
  have growth := reference_budget seed pv a z commit cache next Q bound p hp
  apply fixed_cache row (by unfold count; exact pow_pos (by decide) _) lengths p.2
  rw [Nat.cast_add]
  exact growth.trans (add_le_add_left prior _)

end

end SealStark.TraceObserver

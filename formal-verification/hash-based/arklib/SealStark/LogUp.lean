module

public import ArkLib.Data.List.NetMult
public import ArkLib.ToMathlib.Algebra.CharP.NatCast
public import CompPoly.Fields.KoalaBear.Ext5
public import Mathlib.Algebra.Polynomial.Roots
public import Mathlib.Algebra.Polynomial.BigOperators
public import Mathlib.Data.Fintype.Prod
public import Mathlib.Tactic.FieldSimp
public import Mathlib.Tactic.Ring

/-! Fixed-trace LogUp for the shared compression and denominator challenges.
Group signed occurrences by their message polynomial using ArkLib's net
multiplicity. A single unbalanced message suffices: after excluding collisions
with that message, the cleared numerator is nonzero at its own pole. -/

@[expose] public section

namespace SealStark.LogUp

open Polynomial Finset

variable {F : Type*} [Field F]

/-- Payload polynomial from its coefficients in order of increasing degree. -/
noncomputable def payloadPolynomial : List F → F[X]
  | [] => 0
  | x :: xs => payloadPolynomial xs * X + C x

private theorem high_coeff (xs : List F) (k : ℕ) (high : xs.length ≤ k) : (payloadPolynomial xs).coeff k = 0 := by
  induction xs generalizing k with
  | nil => simp [payloadPolynomial]
  | cons x xs ih =>
    cases k with
    | zero => simp at high
    | succ k => simp [payloadPolynomial,coeff_mul_X,ih k (by simpa using high)]

private theorem recover (xs ys : List F) (arity : xs.length = ys.length)
    (same : payloadPolynomial xs = payloadPolynomial ys) : xs = ys := by
  induction xs generalizing ys with
  | nil => simpa using arity.symm
  | cons x xs ih =>
    cases ys with
    | nil => simp at arity
    | cons y ys =>
      have head := congrArg (Polynomial.eval 0) same
      have eq : x = y := by simpa [payloadPolynomial] using head
      subst y
      have tail : payloadPolynomial xs = payloadPolynomial ys := by simpa [payloadPolynomial] using same
      rw [ih ys (by simpa using arity) tail]

/-- Payloads are supplied in Horner wire order. The bus term has a minus
sign because the verifier adds the bus offset to the denominator. -/
noncomputable def message (W : ℕ) (tag : F) (wire : List F) : F[X] :=
  payloadPolynomial wire.reverse - monomial W tag

/-- The actual arity can vary across buses. Only payloads on the same bus
must share an arity, exactly the relation check at setup. -/
theorem message_injective {W : ℕ} {tag tag' : F} {v v' : List F}
    (hv : v.length ≤ W) (hv' : v'.length ≤ W) (arity : tag = tag' → v.length = v'.length)
    (eq : message W tag v = message W tag' v') : tag = tag' ∧ v = v' := by
  have h := congrArg (fun p : F[X] => p.coeff W) eq
  have tags : tag = tag' := by
    simpa [message,high_coeff _ _ (show v.reverse.length ≤ W by simpa using hv),
      high_coeff _ _ (show v'.reverse.length ≤ W by simpa using hv')] using h
  subst tag'
  have payload : payloadPolynomial v.reverse = payloadPolynomial v'.reverse := by simpa [message] using eq
  have same := recover _ _ (by simpa using arity rfl) payload
  exact ⟨rfl, by simpa using congrArg List.reverse same⟩

theorem message_degree {W : ℕ} {v : List F} (hv : v.length ≤ W) (tag : F) :
    (message W tag v).natDegree ≤ W := by
  apply (natDegree_sub_le ..).trans
  apply max_le
  · exact natDegree_le_iff_coeff_eq_zero.mpr (fun k hk => high_coeff _ _ (by simpa using hv.trans hk.le))
  · exact natDegree_monomial_le ..

theorem denominator (W : ℕ) (tag β α : F) (v : List F) :
    α - (message W tag v).eval β =
      (α + tag * β^W) - v.foldl (fun acc x => acc*β + x) 0 := by
  have e : (payloadPolynomial v.reverse).eval β = v.foldl (fun acc x => acc*β+x) 0 := by
    rw [List.foldl_eq_foldr_reverse]
    induction v.reverse with
    | nil => simp [payloadPolynomial]
    | cons x xs ih => simp [payloadPolynomial,ih]
  simp only [message,eval_sub,eval_monomial,e]
  ring

abbrev Trace (F : Type*) [Field F] := List (F[X] × F)

variable [DecidableEq F]

/-- A missing positive query has nonzero net weight when query counts are
below the characteristic. Provider weights may be arbitrary field elements. -/
theorem missing_query {queries : List F[X]} {providers : Trace F} {p : F[X]}
    (requested : p ∈ queries) (absent : p ∉ providers.map Prod.fst)
    (nowrap : NatCastNeZeroUpTo F queries.maxCount) :
    ¬ ((queries.map (·, (1:F))) ++ providers).Balanced := by
  intro balanced
  have h := balanced p
  rw [List.netMult_append,List.netMult_map_one,List.netMult_of_not_mem absent,add_zero] at h
  exact nowrap _ (List.count_pos_iff.mpr requested) (List.count_le_maxCount _ _) h

/-- The evaluated sum of the individual signed interaction fractions. -/
noncomputable def fractions (t : Trace F) (β α : F) :=
  (t.map fun (p, m) => m / (α - p.eval β)).sum

section
omit [DecidableEq F]

/-- The pinned additive fraction equation resolves to the sum of the row's
terms, including repeated payloads and empty columns. -/
theorem additive_row {n : ℕ} (d m : Fin n → F) (frac : F) (regular : ∀ i, d i ≠ 0)
    (pin : (∏ i, d i)*frac - ∑ i, m i * ∏ j ∈ univ.erase i, d j = 0) :
    frac = ∑ i, m i / d i := by
  apply mul_left_cancel₀ (prod_ne_zero_iff.mpr (fun i _ => regular i) : (∏ i, d i) ≠ 0)
  rw [sub_eq_zero.mp pin,mul_sum]
  refine sum_congr rfl fun i _ => ?_
  rw [← prod_erase_mul univ d (mem_univ i)]
  field_simp [regular i]

/-- An exclusive column selects one denominator, or the constant one when
inactive. The caller supplies the one-hot or all-zero selector condition. -/
theorem exclusive_row {n : ℕ} (d m flag : Fin n → F) (active : Option (Fin n)) (frac : F)
    (selects : ∀ i, flag i = if active = some i then 1 else 0)
    (regular : ∀ i, active = some i → d i ≠ 0)
    (pin : ((∑ i, flag i*d i) + (1 - ∑ i, flag i))*frac - ∑ i, flag i*m i = 0) :
    frac = active.elim 0 (fun i => m i / d i) := by
  cases active with
  | none => simpa [selects] using pin
  | some j =>
    have h : d j * frac = m j := by simpa [selects,ite_mul] using sub_eq_zero.mp pin
    exact (eq_div_iff (regular j rfl)).mpr ((mul_comm frac (d j)).trans h)

/-- Telescope the first-row, transition and last-row equations, including a
one-row table whose transition selector never fires. -/
theorem table_terminal (last : ℕ) (acc row : ℕ → F) (terminal : F) (first : acc 0 = 0)
    (transition : ∀ i < last, acc (i+1) - acc i - row i = 0)
    (finish : terminal - acc last - row last = 0) :
    terminal = ∑ i ∈ range (last+1), row i := by
  have prefixSum (k) (hk : k ≤ last) : acc k = ∑ i ∈ range k, row i := by
    induction k with
    | zero => simpa using first
    | succ k ih =>
      rw [sum_range_succ,← ih (by omega)]
      exact sub_eq_iff_eq_add'.mp (sub_eq_zero.mp (transition k (by omega)))
  rw [sum_range_succ,← prefixSum last le_rfl]
  exact sub_eq_iff_eq_add'.mp (sub_eq_zero.mp finish)

end

private noncomputable def numerator (s : Finset F[X]) (m : F[X] → F) (β : F) : F[X] :=
  ∑ p ∈ s, C (m p) * ∏ q ∈ s.erase p, (X - C (q.eval β))

private theorem numerator_degree (s : Finset F[X]) (m : F[X] → F) (β : F) :
    (numerator s m β).natDegree ≤ s.card - 1 := by
  apply natDegree_sum_le_of_forall_le
  intro p hp
  apply natDegree_mul_le.trans
  simp only [natDegree_C, zero_add]
  apply (natDegree_prod_le ..).trans
  simp [Finset.card_erase_of_mem hp]

private theorem numerator_at_pole {s : Finset F[X]} {p : F[X]} (hp : p ∈ s)
    (m : F[X] → F) (hm : m p ≠ 0) (β : F)
    (unique : ∀ q ∈ s.erase p, q.eval β ≠ p.eval β) : numerator s m β ≠ 0 := by
  intro hz
  have h := congrArg (Polynomial.eval (p.eval β)) hz
  rw [numerator,eval_finsetSum,sum_eq_single_of_mem p hp] at h
  · simp only [eval_mul,eval_C,eval_prod,eval_sub,eval_X,eval_zero] at h
    exact (mul_ne_zero hm (prod_ne_zero_iff.mpr (fun q hq =>
      sub_ne_zero.mpr (unique q hq).symm))) h
  · intro q hq hne
    rw [eval_mul,eval_prod,prod_eq_zero (mem_erase.mpr ⟨hne.symm,hp⟩) (by simp),mul_zero]

private theorem clear_denominators (t : Trace F) (s : Finset F[X])
    (covers : ∀ r ∈ t, r.1 ∈ s) (β α : F) (regular : ∀ p ∈ s, α ≠ p.eval β) :
    (numerator s t.netMult β).eval α =
      fractions t β α * ∏ p ∈ s, (α - p.eval β) := by
  let g : F[X] → F →+ F := fun p => {
    toFun := fun m => m / (α - p.eval β)
    map_zero' := zero_div _
    map_add' := fun x y => add_div x y _ }
  have grouped := List.sum_map_eq_sum_netMult g t s covers
  change fractions t β α = ∑ p ∈ s, t.netMult p / (α - p.eval β) at grouped
  rw [grouped,sum_mul,numerator,eval_finsetSum]
  refine sum_congr rfl fun p hp => ?_
  simp only [eval_mul,eval_C,eval_prod,eval_sub,eval_X]
  rw [← prod_erase_mul s _ hp]
  field_simp [sub_ne_zero.mpr (regular p hp)]

/-- For one fixed unbalanced trace, the number of bad (β,α) pairs is at most
|F| times n(W+2), where n counts distinct message polynomials of degree ≤ W.
The bad event includes every denominator pole, even for net-zero messages. -/
theorem fixed_trace [Fintype F] (t : Trace F) (W : ℕ)
    (width : ∀ r ∈ t, r.1.natDegree ≤ W) (unbalanced : ¬ t.Balanced) :
    let s := (t.map Prod.fst).toFinset
    ∃ bad : Finset (F × F), bad.card ≤ Fintype.card F * (s.card*(W+2)) ∧
      ∀ β α, (β,α) ∉ bad → (∀ r ∈ t, α ≠ r.1.eval β) ∧ fractions t β α ≠ 0 := by
  classical
  intro s
  have covers (r) (hr : r ∈ t) : r.1 ∈ s := List.mem_toFinset.mpr (List.mem_map.mpr ⟨r,hr,rfl⟩)
  obtain ⟨p, hm⟩ : ∃ p, t.netMult p ≠ 0 := Classical.not_forall.mp unbalanced
  have hp : p ∈ s := by
    by_contra h
    exact hm (List.netMult_of_not_mem (fun h' => h (List.mem_toFinset.mpr h')))
  have deg (q) (h : q ∈ s) : q.natDegree ≤ W := by
    obtain ⟨r,hr,rfl⟩ := List.mem_map.mp (List.mem_toFinset.mp h)
    exact width r hr
  let collisions := s.biUnion fun q => (q-p).roots.toFinset
  have nc : collisions.card ≤ s.card*W := by
    apply card_biUnion_le_card_mul
    intro q hq
    exact (Multiset.toFinset_card_le _).trans ((card_roots' _).trans
      ((natDegree_sub_le ..).trans (max_le (deg q hq) (deg p hp))))
  let exceptional := fun β => (s.image fun q => q.eval β) ∪ (numerator s t.netMult β).roots.toFinset
  have nexc (β) : (exceptional β).card ≤ s.card*2 := by
    apply (card_union_le ..).trans
    have h := (Multiset.toFinset_card_le _).trans ((card_roots' _).trans (numerator_degree s t.netMult β))
    have hi : (s.image fun q => q.eval β).card ≤ s.card := card_image_le
    omega
  let fibres := (univ : Finset F).biUnion fun β => (exceptional β).image fun α => (β,α)
  have nf : fibres.card ≤ Fintype.card F * (s.card*2) := by
    simpa only [card_univ] using card_biUnion_le_card_mul (univ : Finset F)
      (fun β => (exceptional β).image fun α => (β,α)) _ (fun β _ => card_image_le.trans (nexc β))
  refine ⟨(collisions ×ˢ univ) ∪ fibres,?_,?_⟩
  · apply (card_union_le ..).trans
    rw [card_product,card_univ]
    calc
      _ ≤ s.card*W*Fintype.card F + Fintype.card F*(s.card*2) := Nat.add_le_add (Nat.mul_le_mul_right _ nc) nf
      _ = _ := by ring
  · intro β α clean
    have outside : β ∉ collisions := fun hb => clean (mem_union_left _ (mem_product.mpr ⟨hb,mem_univ _⟩))
    have good : α ∉ exceptional β := fun ha => clean (mem_union_right _ (mem_biUnion.mpr
      ⟨β,mem_univ _,mem_image.mpr ⟨α,ha,rfl⟩⟩))
    have regular (q) (hq : q ∈ s) : α ≠ q.eval β := fun eq =>
      good (mem_union_left _ (mem_image.mpr ⟨q,hq,eq.symm⟩))
    refine ⟨fun r hr => regular r.1 (covers r hr),fun vanish => ?_⟩
    have nz := numerator_at_pole hp _ hm β (by
      intro q hq eq
      obtain ⟨hne,hmem⟩ := mem_erase.mp hq
      exact outside (mem_biUnion.mpr ⟨q,hmem,Multiset.mem_toFinset.mpr
        ((mem_roots (sub_ne_zero.mpr hne)).mpr (by simp [IsRoot.def,eq]))⟩))
    apply good <| mem_union_right _ <| Multiset.mem_toFinset.mpr ((mem_roots nz).mpr ?_)
    rw [IsRoot.def,clear_denominators t s covers β α regular,vanish,zero_mul]

/-- A pre-challenge list of candidate traces may share the same challenge
pair. A union bound costs the list length even without independent candidates. -/
theorem fixed_list [Fintype F] {L N W : ℕ} (traces : Fin L → Trace F)
    (size : ∀ l, (traces l).length ≤ N)
    (width : ∀ l, ∀ r ∈ traces l, r.1.natDegree ≤ W) :
    ∃ bad : Finset (F × F), bad.card ≤ L*(Fintype.card F*(N*(W+2))) ∧
      ∀ β α, (β,α) ∉ bad → ∀ l, ¬ (traces l).Balanced →
        (∀ r ∈ traces l, α ≠ r.1.eval β) ∧ fractions (traces l) β α ≠ 0 := by
  classical
  have localBound (l : Fin L) : ∃ b : Finset (F × F),
      b.card ≤ Fintype.card F*(N*(W+2)) ∧ ∀ β α, (β,α) ∉ b → ¬ (traces l).Balanced →
        (∀ r ∈ traces l, α ≠ r.1.eval β) ∧ fractions (traces l) β α ≠ 0 := by
    by_cases h : (traces l).Balanced
    · exact ⟨∅,by simp,fun _ _ _ nh => False.elim (nh h)⟩
    obtain ⟨b,hb,ok⟩ := fixed_trace (traces l) W (width l) h
    have hn : ((traces l).map Prod.fst).toFinset.card ≤ N := by
      simpa only [List.length_map] using (List.toFinset_card_le _).trans
        (show ((traces l).map Prod.fst).length ≤ N by simpa using size l)
    exact ⟨b,hb.trans (Nat.mul_le_mul_left _ (Nat.mul_le_mul_right _ hn)),fun β α hg _ => ok β α hg⟩
  choose b card ok using localBound
  refine ⟨univ.biUnion b,?_,fun β α hg l => ok l β α (fun h => hg (mem_biUnion.mpr ⟨l,mem_univ _,h⟩))⟩
  simpa only [card_univ,Fintype.card_fin] using card_biUnion_le_card_mul univ b _ (fun l _ => card l)

open KoalaBear

/-- The first bound covers the 16-slot Ethereum root. The second covers
the separate eight-slot reference. Shorter fixed lists need no padding. -/
def RootBudget (L bits : ℕ) : Prop :=
  (L ≤ 48 ∧ bits = 126) ∨ (L ≤ 154 ∧ bits = 124)

/-- Uniform independent quintic challenges for a fixed list. -/
theorem root_budget {L bits : ℕ} (cap : RootBudget L bits)
    (traces : Fin L → Trace Ext5) (size : ∀ l, (traces l).length ≤ 2^20)
    (width : ∀ l, ∀ r ∈ traces l, r.1.natDegree ≤ 6) :
    ∃ bad : Finset (Ext5 × Ext5), bad.card * 2^bits ≤ Fintype.card (Ext5 × Ext5) ∧
      ∀ β α, (β,α) ∉ bad → ∀ l, ¬ (traces l).Balanced →
        (∀ r ∈ traces l, α ≠ r.1.eval β) ∧ fractions (traces l) β α ≠ 0 := by
  obtain ⟨bad,bound,ok⟩ := fixed_list traces size width
  refine ⟨bad,(Nat.mul_le_mul_right _ bound).trans ?_,ok⟩
  rw [Fintype.card_prod,card_ext5]
  rcases cap with ⟨h,rfl⟩ | ⟨h,rfl⟩ <;>
    exact (Nat.mul_le_mul_right _ (Nat.mul_le_mul_right _ h)).trans (by decide)

end SealStark.LogUp

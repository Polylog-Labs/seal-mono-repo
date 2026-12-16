module

public import SealStark.KeccakChallenge
public import SealStark.LogUp

/-! The settlement verifier reads ten accepted coefficients from one Keccak
stream for its two consecutive LogUp challenges. Four digest blocks suffice
except on a bounded tail. The shared refill oracle can revisit its cache. -/

@[expose] public section
namespace SealStark.LogUpTranscript

open HashRefill KeccakSampling KeccakChallenge KoalaBear
open scoped Classical

abbrev Four (D : Type) := Blocks D × D
private abbrev Wide (D : Type) := World D × D

variable {D : Type} [DecidableEq D]

def four (cache : D → Option D) (x : D) (f : D → D) : Four D :=
  let b := refills cache x f
  (b, (cache b.2.2).getD (f b.2.2))

private theorem stable (cache : D → Option D) (x : D) (f : D → D) (z w : D)
    (first : x ≠ z) (second : (refills cache x f).2.1 ≠ z) :
    refills cache x (Function.update f z w) = refills cache x f := by
  change (cache x).getD (f x) ≠ z at second
  simp [refills,Function.update_of_ne first,Function.update_of_ne second]

private def exchange (cache : D → Option D) (s : Wide D) : Wide D :=
  let ((b,f),w) := s
  let chain := refills cache b.1 f
  let z := chain.2.2
  if b.1 = z ∨ chain.2.1 = z then s else ((b,Function.update f z w),f z)

private theorem exchange_twice (cache : D → Option D) (s : Wide D) : exchange cache (exchange cache s) = s := by
  obtain ⟨⟨b,f⟩, w⟩ := s
  by_cases h : b.1 = (refills cache b.1 f).2.2 ∨ (refills cache b.1 f).2.1 = (refills cache b.1 f).2.2
  · have id : exchange cache ((b,f),w) = ((b,f),w) := ite_eq_left h
    rw [id,id]
  · let z := (refills cache b.1 f).2.2
    have stay := stable cache b.1 f z w (fun e => h (.inl e)) (fun e => h (.inr e))
    have step : exchange cache ((b,f),w) = ((b,Function.update f z w),f z) := ite_eq_right h
    rw [step]
    simp [exchange,stay,h,Function.update_idem,z] at *

private def initial (s : Wide D) : Four D := (s.1.1,s.2)
private def actual (cache : D → Option D) (s : Wide D) := four cache s.1.1.1 s.1.2

private theorem coupling (cache : D → Option D) :
    ∃ e : Wide D ≃ Wide D, ∀ s, let b := s.1.1
      cache b.1 = none → cache b.2.1 = none → cache b.2.2 = none →
      b.2.1 ≠ b.1 → b.1 ≠ b.2.2 → b.2.1 ≠ b.2.2 → actual cache (e s) = initial s := by
  obtain ⟨e,he⟩ := three_block_coupling cache
  refine ⟨(e.prodCongr (Equiv.refl D)).trans (Function.Involutive.toPerm _ (exchange_twice cache)),?_⟩
  rintro ⟨⟨b,f⟩,w⟩
  dsimp only
  intro hx hy hz hxy hxz hyz
  obtain ⟨start,chain⟩ := he (b,f)
  have real := chain hx hy hxy
  let v := e (b,f)
  change v.1.1 = b.1 at start
  change refills cache v.1.1 v.2 = b at real
  have stay := stable cache v.1.1 v.2 b.2.2 w (by rw [start]; exact hxz) (by rw [real]; exact hyz)
  change actual cache (exchange cache (v,w)) = (b,w)
  have diff : v.1.1 ≠ b.2.2 := start ▸ hxz
  simp only [actual,exchange,real,diff,hyz,or_self,↓reduceIte,four,stay,hz,
    Function.update_self,Option.getD_none]

variable [Fintype D]

private theorem count (cache : D → Option D) (seen : Finset D) (fresh : ∀ x ∉ seen, cache x = none)
    (P : Four D → Prop) [DecidablePred P] :
    Fintype.card {s : Wide D // P (actual cache s)} ≤
      (Fintype.card {b : Four D // P b} + (3*seen.card+3)*(Fintype.card D)^3) * Fintype.card (D → D) := by
  obtain ⟨e,coincide⟩ := coupling cache
  let Hit := ↥seen × D × D × D
  let Repeat := D × D × D
  let Fail := (Fin 3 × Hit) ⊕ (Fin 3 × Repeat)
  let Out := ({b : Four D // P b} ⊕ Fail) × (D → D)
  let encode (s : {s : Wide D // P (actual cache (e s))}) : Out :=
    let x := s.val.1.1.1
    let y := s.val.1.1.2.1
    let z := s.val.1.1.2.2
    let f := s.val.1.2
    let w := s.val.2
    if hx : x ∈ seen then (.inr (.inl (0,⟨x,hx⟩,y,z,w)),f)
    else if hy : y ∈ seen then (.inr (.inl (1,⟨y,hy⟩,x,z,w)),f)
    else if hz : z ∈ seen then (.inr (.inl (2,⟨z,hz⟩,x,y,w)),f)
    else if eq : y = x then (.inr (.inr (0,x,z,w)),f)
    else if xz : x = z then (.inr (.inr (1,x,y,w)),f)
    else if yz : y = z then (.inr (.inr (2,x,y,w)),f)
    else (.inl ⟨((x,y,z),w),by
      change P (initial s.val)
      rw [← coincide s.val (fresh _ hx) (fresh _ hy) (fresh _ hz) eq xz yz]
      exact s.property⟩,f)
  let decode (o : Out) : Wide D :=
    let (b,w) : Four D := match o.1 with
      | .inl b => b.val
      | .inr (.inl (i,v,a,b,w)) => if i = 0 then ((v.val,a,b),w) else if i = 1 then ((a,v.val,b),w) else ((a,b,v.val),w)
      | .inr (.inr (i,a,b,w)) => if i = 0 then ((a,a,b),w) else if i = 1 then ((a,b,a),w) else ((a,b,b),w)
    ((b,o.2),w)
  have left (s) : decode (encode s) = s.val := by
    obtain ⟨⟨⟨⟨x,y,z⟩,f⟩,w⟩,h⟩ := s
    simp only [encode]
    split_ifs <;> simp_all [decode]
  have inj : Function.Injective encode := fun a b h => Subtype.ext ((left a).symm.trans ((congrArg decode h).trans (left b)))
  rw [← Fintype.card_congr (e.subtypeEquivOfSubtype (p := fun s => P (actual cache s)))]
  apply (Fintype.card_le_of_injective encode inj).trans
  simp only [Out,Fail,Hit,Repeat,Fintype.card_prod,Fintype.card_sum,Fintype.card_coe,Fintype.card_fin]
  exact le_of_eq (by ring)

/-- Transfer a predicate on four independent blocks to a fresh first digest
and three evaluations of the same cached random function. -/
theorem four_bound [Nonempty D] (cache : D → Option D) (seen : Finset D)
    (fresh : ∀ x ∉ seen, cache x = none) (P : Four D → Prop) [DecidablePred P] :
    (Fintype.card {w : D × (D → D) // P (four cache w.1 w.2)} : ℝ) /
      Fintype.card (D × (D → D)) ≤
      Fintype.card {b : Four D // P b} / (Fintype.card (Four D) : ℝ) +
      (3*seen.card+3)/Fintype.card D := by
  let real := {w : D × (D → D) // P (four cache w.1 w.2)}
  let e : {s : Wide D // P (actual cache s)} ≃ real × (D × D × D) :=
    ⟨fun s => (⟨(s.val.1.1.1,s.val.1.2),s.property⟩,s.val.1.1.2.1,s.val.1.1.2.2,s.val.2),
     fun v => ⟨(((v.1.val.1,v.2.1,v.2.2.1),v.1.val.2),v.2.2.2),v.1.property⟩,
     fun _ => rfl,fun _ => rfl⟩
  let n := Fintype.card D
  let T := Fintype.card (D → D)
  let a := Fintype.card real
  let b := Fintype.card {x : Four D // P x}
  have hc := count cache seen fresh P
  rw [Fintype.card_congr e] at hc
  have h : a*(n*(n*(n:ℝ))) ≤ (b + (3*(seen.card:ℝ)+3)*n^3)*T := by
    exact_mod_cast (by simpa only [Fintype.card_prod] using hc :
      a*(n*(n*n)) ≤ (b+(3*seen.card+3)*n^3)*T)
  have pos : (0:ℝ) < n := by exact_mod_cast (Fintype.card_pos : 0 < Fintype.card D)
  have tpos : (0:ℝ) < T := by exact_mod_cast (Fintype.card_pos : 0 < Fintype.card (D → D))
  simp only [Four,Blocks,Fintype.card_prod,Nat.cast_mul]
  change (a:ℝ)/(n*T) ≤ (b:ℝ)/(n*(n*n)*n) + (3*seen.card+3)/n
  field_simp
  nlinarith only [h]

def blocks : Four Digest ≃ (Fin 4 → Digest) :=
  ((triple.prodCongr (Equiv.refl Digest)).trans (Equiv.prodComm _ _)).trans
    (Fin.snocEquiv (fun _ : Fin 4 => Digest))

theorem blocks_order (x y z w : Digest) :
    blocks ((x,y,z),w) 0 = x ∧ blocks ((x,y,z),w) 1 = y ∧
    blocks ((x,y,z),w) 2 = z ∧ blocks ((x,y,z),w) 3 = w := by
  exact ⟨rfl,rfl,rfl,rfl⟩

def words4 : Four Digest ≃ (Fin 32 → Word) :=
  blocks.trans ((Equiv.piCongrRight fun _ => digestWords).trans
    ((Equiv.curry (Fin 4) (Fin 8) Word).symm.trans
      (finProdFinEquiv.arrowCongr (Equiv.refl Word))))

theorem word_at (b : Four Digest) (i : Fin 32) :
    (words4 b i).val = (((blocks b ⟨i.val / 8, by omega⟩).val >>> (32*(i.val % 8))) &&& 0xffffffff) :=
  digest_word _ _

/-- The first five lanes are α, the next five β. The LogUp bound indexes
pairs by (β, α), so reverse the pair after decoding in transcript order. -/
noncomputable def pair : (Fin 10 → Lane) ≃ Ext5 × Ext5 :=
  ((Fin.appendEquiv 5 5).symm.trans (quintic.prodCongr quintic)).trans (Equiv.prodComm _ _)

theorem pair_order (a b : Fin 5 → Lane) : pair (Fin.append a b) = (quintic b,quintic a) := by
  exact congrArg (fun x => (quintic x.2,quintic x.1)) ((Fin.appendEquiv 5 5).symm_apply_apply (a,b))

theorem reads_pair (w : Fin 32 → Word) (a b : Fin 5 → Lane) :
    reads 32 10 w (Fin.append a b) ↔ readLanes (List.ofFn w) (List.ofFn a ++ List.ofFn b) := by
  rw [reads_iff_readLanes,List.ofFn_fin_append]

set_option maxRecDepth 16384 in
set_option maxHeartbeats 4500000 in
private theorem cap : ((2^32)^32 - fieldSize^10*fibreCount 32 10)*2^136 ≤ (2^32)^32 := by decide

noncomputable def uncertainPair (bad : Finset (Ext5 × Ext5)) (w : Fin 32 → Word) :=
  ¬ ∃ a, pair a ∉ bad ∧ reads 32 10 w a

theorem pair_bound (bad : Finset (Ext5 × Ext5)) (cache : Digest → Option Digest)
    (seen : Finset Digest) (fresh : ∀ x ∉ seen, cache x = none) :
    (Fintype.card {w : Digest × (Digest → Digest) // uncertainPair bad (words4 (four cache w.1 w.2))} : ℝ) /
      Fintype.card (Digest × (Digest → Digest)) ≤
      bad.card / (Fintype.card (Ext5 × Ext5) : ℝ) + 1/(2:ℝ)^136 + (3*seen.card+3)/(2:ℝ)^256 := by
  refine (four_bound cache seen fresh (fun b => uncertainPair bad (words4 b))).trans ?_
  rw [Fintype.card_congr (words4.subtypeEquivOfSubtype (p := uncertainPair bad)),Fintype.card_congr words4]
  have h := stream_bound (n := 32) (k := 10) (bits := 136) pair cap bad (uncertainPair bad) (fun _ => Iff.rfl)
  exact add_le_add h (by simp only [Digest,Fintype.card_fin,Nat.cast_pow,Nat.cast_ofNat,le_refl])

/-- The represented main-trace list must be fixed before a fresh first
digest. The bound charges every rare stream that takes more than 32 words,
irrespective of later refills. -/
theorem root_challenges {L bits : ℕ} (cap : LogUp.RootBudget L bits)
    (traces : Fin L → LogUp.Trace Ext5)
    (size : ∀ l, (traces l).length ≤ 2^20) (width : ∀ l, ∀ r ∈ traces l, r.1.natDegree ≤ 6)
    (cache : Digest → Option Digest) (seen : Finset Digest) (fresh : ∀ x ∉ seen, cache x = none) :
    ∃ bad : Finset (Ext5 × Ext5),
      (∀ β α, (β, α) ∉ bad → ∀ l, ¬ (traces l).Balanced →
        (∀ r ∈ traces l, α ≠ r.1.eval β) ∧ LogUp.fractions (traces l) β α ≠ 0) ∧
      (Fintype.card {w : Digest × (Digest → Digest) //
        uncertainPair bad (words4 (four cache w.1 w.2))} : ℝ) /
        Fintype.card (Digest × (Digest → Digest)) ≤
          1/(2:ℝ)^bits + 1/(2:ℝ)^136 + (3*seen.card+3)/(2:ℝ)^256 := by
  obtain ⟨bad,hb,ok⟩ := LogUp.root_budget cap traces size width
  have frac : (bad.card:ℝ)/Fintype.card (Ext5 × Ext5) ≤ 1/(2:ℝ)^bits := by
    apply (div_le_div_iff₀ (by positivity) (by positivity)).mpr
    rw [one_mul]
    exact_mod_cast hb
  refine ⟨bad, ok, (pair_bound bad cache seen fresh).trans ?_⟩
  linarith

end SealStark.LogUpTranscript

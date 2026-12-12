module

public import SealStark.FriDomain

/-! Concrete direct-verifier arities and two-adic subgroup coordinates. -/

@[expose] public section

namespace SealStark.ClientFri

open KoalaBear KoalaDomains FriDomain FriFold
open CompPoly.CPolynomial.NTT.Transform

abbrev emb := algebraMap KoalaBear.Field Ext5

def generator (h : Height) : Ext5 := emb (root h)

theorem primitiveGenerator (h : Height) : IsPrimitiveRoot (generator h) (2^h.val) :=
  (primitive h).map_of_injective emb.injective

private theorem generator_square (i : ℕ) (h : i < twoAdicity) :
    generator ⟨i+1, by omega⟩ ^ 2 = generator ⟨i, by omega⟩ := by
  have hb := root_square i h
  simpa only [generator, map_pow] using congrArg (fun x : KoalaBear.Field => emb x) hb

theorem generator_shift (k hi : ℕ) (ok : k+hi ≤ twoAdicity) :
    generator ⟨k+hi, by omega⟩ ^ (2^hi) = generator ⟨k, by omega⟩ := by
  induction hi with
  | zero => simp
  | succ hi ih =>
    have sq : generator ⟨k+(hi+1), by omega⟩ ^ 2 = generator ⟨k+hi, by omega⟩ :=
      generator_square (k+hi) (by omega)
    rw [pow_succ' 2 hi, pow_mul, sq, ih (by omega)]

inductive Arity where | two | four | eight

def Arity.log : Arity → ℕ | .two => 1 | .four => 2 | .eight => 3

private theorem Arity.room (a : Arity) : a.log ≤ twoAdicity := by cases a <;> decide

/-- The generated verifier uses the inverse eighth-root table for both the
four- and eight-entry routines. -/
def applyRound (β t : Ext5) : (a : Arity) → (Fin (2^a.log) → Ext5) → Ext5
  | .two, v => fold2 β t v
  | .four, v => fold4 β t ((generator 3)⁻¹^2) v
  | .eight, v => fold8 β t (generator 3)⁻¹ v

private theorem two_ne : (2:Ext5) ≠ 0 := by
  have h : (2:KoalaBear.Field) ≠ 0 := by decide
  simpa only [map_ofNat, map_zero] using emb.injective.ne h

private theorem apply_correct (a : Arity) (s β : Ext5) (hs : s ≠ 0)
    (v : Fin (2^a.log) → Ext5) :
    applyRound β s⁻¹ a v = reference a.log β s (generator ⟨a.log, by have := a.room; omega⟩) v := by
  cases a with
  | two => exact fold2_correct _ _ _ hs (primitiveGenerator 1) two_ne v
  | four =>
    have table : (generator 3)⁻¹^2 = (generator 2)⁻¹ := by
      rw [inv_pow]
      exact congrArg Inv.inv (generator_shift 2 1 (by decide))
    change fold4 _ _ _ _ = _
    rw [table]
    exact fold4_correct _ _ _ hs (primitiveGenerator 2) two_ne v
  | eight => exact fold8_correct _ _ _ hs (primitiveGenerator 3) two_ne v

/-- The Yul index calculation selects the inverse of the current coset's
starting point even after earlier rounds have shifted the physical index. -/
theorem inverseStart (k hi prev : ℕ) (height : (k+hi)+prev ≤ twoAdicity)
    (slot : Fin (2^hi)) (suffix : Fin (2^(prev+k))) :
    let e := bitRevNat ((prev+k)+hi) (slot.val*2^(prev+k)+suffix.val)
    let W := generator ⟨(k+hi)+prev, by omega⟩
    let s := generator ⟨k+hi, by omega⟩ ^ bitRevNat hi slot.val
    (W ^ (2^prev*(e % (2^hi))))⁻¹ = s⁻¹ := by
  intro e W s
  have low : e % (2^hi) = bitRevNat hi slot.val := by
    dsimp [e]
    rw [reverse_append _ _ _ _ suffix.isLt, Nat.add_mul_mod_self_left,
      Nat.mod_eq_of_lt (bitRevNat_lt _ _)]
  rw [low, pow_mul]
  exact congrArg Inv.inv (congrArg (· ^ bitRevNat hi slot.val) (generator_shift (k+hi) prev height))

/-- Against an arbitrary word, decoding a full coset row and applying the
generated field formula yields precisely ArkLib's folded value. -/
theorem round_eq_foldValue [DecidableEq Ext5] (a : Arity) (hi : ℕ)
    (height : a.log+hi ≤ twoAdicity) (slot : Fin (2^hi))
    (f : Fin (2^(a.log+hi)) → Ext5) (β : Ext5) :
    let H : Height := ⟨a.log+hi, by omega⟩
    let w := generator H
    let s := w^bitRevNat hi slot.val
    applyRound β s⁻¹ a (fun j => f (location a.log hi slot j)) =
      ProximityGap.foldValue (subgroup _ w (primitiveGenerator H)) f a.log β (s^(2^a.log)) := by
  intro H w s
  have hs : s ≠ 0 := pow_ne_zero _ ((primitiveGenerator H).ne_zero (by positivity))
  rw [apply_correct a s β hs]
  have h := reference_eq_foldValue a.log hi w (primitiveGenerator H) slot f β
  simpa only [show w^(2^hi) = _ from generator_shift a.log hi height] using h

/-- Present the computed folded rows in ArkLib's natural exponent order. -/
def foldedRows (a : Arity) (hi : ℕ) (height : a.log+hi ≤ twoAdicity)
    (f : Fin (2^(a.log+hi)) → Ext5) (β : Ext5)
    (i : Fin (2^(a.log+hi-a.log))) : Ext5 :=
  let slot : Fin (2^hi) := ⟨bitRevNat hi i.val, bitRevNat_lt _ _⟩
  let s := generator ⟨a.log+hi, by omega⟩ ^ bitRevNat hi slot.val
  applyRound β s⁻¹ a (fun j => f (location a.log hi slot j))

theorem foldedRows_eq [DecidableEq Ext5] (a : Arity) (hi : ℕ) (pos : 0 < hi)
    (height : a.log+hi ≤ twoAdicity) (f : Fin (2^(a.log+hi)) → Ext5) (β : Ext5) :
    let H : Height := ⟨a.log+hi, by omega⟩
    foldedRows a hi height f β =
      ProximityGap.foldWord (subgroup _ (generator H) (primitiveGenerator H)) f a.log β := by
  intro H
  funext i
  let slot : Fin (2^hi) := ⟨bitRevNat hi i.val, bitRevNat_lt _ _⟩
  let w := generator H
  let d := subgroup _ w (primitiveGenerator H)
  change applyRound _ _ _ _ = ProximityGap.foldValue d f a.log β _
  rw [round_eq_foldValue a hi height slot f β]
  apply congrArg (ProximityGap.foldValue d f a.log β)
  have hi' : i.val < 2^hi := by simpa using i.isLt
  change (w^(bitRevNat hi (bitRevNat hi i.val)))^(2^a.log) = d.subdomain a.log i
  rw [reverse_twice hi i.val hi', Domain.CosetFftDomainClass.subdomain_apply]
  change _ = d 0 ^ (2^a.log) * ((d 0)⁻¹ * d _)
  simp only [d, subgroup_at, Fin.val_zero, pow_zero, one_pow, inv_one, one_mul]
  rw [← pow_mul, Nat.mul_comm i.val]
  congr 1
  simp [Domain.CosetFftDomainClass.subdomain_embed, H, show ¬ a.log ≥ a.log+hi by omega]

end SealStark.ClientFri

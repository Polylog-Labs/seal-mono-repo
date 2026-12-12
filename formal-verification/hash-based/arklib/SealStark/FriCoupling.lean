module

public import SealStark.ClientOpenings

/-! Couple all five randomizer polynomials at once. A translation of the
original, unconditional mask space preserves the initial FRI polynomial,
its entire subsequent view and every disclosed randomizer value. -/

@[expose] public section

namespace SealStark.FriCoupling

open Polynomial KoalaBear RandomizerOpenings DeepReduction FriSimulator

abbrev Lanes (n : ℕ) := Fin 5 → degreeLT F n

noncomputable def initial {m h : ℕ} (ζ α : G) (offset : ℕ) (w t : Fin m → G)
    (cols : Fin m → F[X]) (r : Lanes h) : G[X] :=
  word w t (fun j => (cols j).map embed) +
    word (fun j : Fin 5 => α^(offset+j.val)) (fun _ => ζ) (fun j => (r j).val.map embed)

private theorem word_add {m : ℕ} (w t : Fin m → G) (p q : Fin m → G[X]) :
    word w t (fun i => p i + q i) = word w t p + word w t q := by
  simp [word,deep,add_divByMonic,mul_add,Finset.sum_add_distrib]

/-- The translation depends only on the two data-column collections and
the observations they share. Its value is independent of the randomizer
coins being translated. -/
theorem translate {m h : ℕ} (ζ α : G) (zo : ζ ∉ embed.range) (ao : α ∉ embed.range)
    (g : F) (gnz : g ≠ 0) (go : g^5 ≠ 1) (xs : Finset F) (room : (modulus ζ xs).natDegree ≤ h)
    (offset : ℕ) (w : Fin m → G) (next : Fin m → Bool)
    (p q : Fin m → F[X]) (bp : ∀ i, (p i).degree < h) (bq : ∀ i, (q i).degree < h)
    (res : ∀ i, p i %ₘ modulus ζ xs = q i %ₘ modulus ζ xs)
    (atPoint : ∀ i, ((p i).map embed).eval (point ζ g (next i)) =
      ((q i).map embed).eval (point ζ g (next i))) :
    ∃ shift : Lanes h, ∀ r : Lanes h,
      (∀ j, sameOpenings ζ xs (r j).val ((r+shift) j).val) ∧
      initial ζ α offset w (fun i => point ζ g (next i)) p r =
        initial ζ α offset w (fun i => point ζ g (next i)) q (r+shift) := by
  let M := modulus ζ xs
  let n := h-M.natDegree
  have len : M.natDegree+n = h := Nat.add_sub_of_le room
  let zeroA : Fin 5 → degreeLT F M.natDegree := 0
  let bound (f : Fin m → F[X]) (b : ∀ i, (f i).degree < h) (i : Fin m) :
      degreeLT F (M.natDegree+n) := ⟨f i,mem_degreeLT.mpr (len ▸ b i)⟩
  obtain ⟨ep,hp⟩ := simulates ζ α zo ao g gnz go xs offset w next (bound p bp) zeroA
  obtain ⟨eq,hq⟩ := simulates ζ α zo ao g gnz go xs offset w next (bound q bq) zeroA
  let b := eq.symm (ep 0)
  let shift : Lanes h := fun j => ⟨M*(b j).val,mem_degreeLT.mpr (by
    rw [← len]
    simpa using Conditioning.join_lt M (monic ζ xs) (0 : degreeLT F M.natDegree) (b j))⟩
  use shift
  intro r
  constructor
  · intro j
    apply (openings_iff ζ zo xs _ _).2
    change (r j).val %ₘ M = ((r j).val + M*(b j).val) %ₘ M
    simp [add_modByMonic,monic ζ xs,M]
  · have a := hp 0
    have c := hq b
    have pub : publicWord ζ xs w (fun i => point ζ g (next i))
          (fun i => p i %ₘ M) (fun i => ((p i).map embed).eval (point ζ g (next i))) =
        publicWord ζ xs w (fun i => point ζ g (next i))
          (fun i => q i %ₘ M) (fun i => ((q i).map embed).eval (point ζ g (next i))) := by
      rw [funext res,funext atPoint]
    simp only [bound,zeroA,Pi.zero_apply,ZeroMemClass.coe_zero,zero_add,mul_zero,
      Polynomial.map_zero,b,Equiv.apply_symm_apply] at a c
    rw [show modulus ζ xs = M from rfl,pub] at a
    have matchWords := a.trans c.symm
    simp only [word,deep,zero_divByMonic,mul_zero,Finset.sum_const_zero,add_zero] at matchWords
    unfold initial
    change _ = _ + word _ _ (fun j => ((r j).val + M*(b j).val).map embed)
    simp only [Polynomial.map_add,word_add]
    unfold word deep
    linear_combination matchWords

end SealStark.FriCoupling

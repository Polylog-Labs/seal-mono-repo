module

public import SealStark.AdaptiveFri

/-! The hiding PCS interleaves original trace rows with independent base-field
samples before interpolating on the doubled subgroup. These samples induce
exactly the degree-bounded polynomial masks used by the client simulator. -/

@[expose] public section

namespace SealStark.TraceRows

open Polynomial KoalaBear KoalaDomains ClientOpenings RandomizerOpenings TraceQuotient

noncomputable def evaluations {n : ℕ} (x : Fin n → F) (inj : Function.Injective x) :
    degreeLT F n ≃ (Fin n → F) where
  toFun r i := r.val.eval (x i)
  invFun y := ⟨Lagrange.interpolate Finset.univ x y,mem_degreeLT.mpr (by
    simpa using Lagrange.degree_interpolate_lt (s := Finset.univ) y inj.injOn)⟩
  left_inv r := Subtype.ext (Lagrange.eq_interpolate inj.injOn (by
    simpa using mem_degreeLT.mp r.property)).symm
  right_inv y := funext fun i => Lagrange.eval_interpolate_at_node y inj.injOn (Finset.mem_univ i)

def even (p : Profile) (i : Fin p.rows) : F := p.step^i.val

def odd (p : Profile) (i : Fin p.rows) : F := root p.sampleLog * even p i

private theorem double_size (p : Profile) : 2^p.sampleLog.val = 2*p.rows := by cases p <;> decide

private theorem sample_ne_zero (p : Profile) : root p.sampleLog ≠ 0 :=
  (primitive p.sampleLog).ne_zero (by positivity)

theorem row_coordinates (p : Profile) (i : Fin p.rows) :
    root p.sampleLog ^ (2*i.val) = even p i ∧ root p.sampleLog ^ (2*i.val+1) = odd p i := by
  have sq : root p.sampleLog ^ 2 = p.step := by
    cases p <;> apply root_square <;> decide
  have ev : root p.sampleLog ^ (2*i.val) = even p i := by rw [pow_mul,sq,even]
  exact ⟨ev,by rw [pow_succ,ev,odd,mul_comm]⟩

theorem odd_inj (p : Profile) : Function.Injective (odd p) := by
  intro i j eq
  exact Fin.ext ((primitive p.traceLog).pow_inj i.isLt j.isLt (mul_left_cancel₀ (sample_ne_zero p) eq))

private theorem even_pow (p : Profile) (i : Fin p.rows) : (even p i)^p.rows = 1 := by
  rw [even,← pow_mul,Nat.mul_comm,pow_mul]
  simp [Profile.step, Profile.rows, (primitive p.traceLog).pow_eq_one]

theorem odd_pow (p : Profile) (i : Fin p.rows) : (odd p i)^p.rows - 1 ≠ 0 := by
  rw [odd,mul_pow,even_pow,mul_one]
  exact sub_ne_zero.mpr ((primitive p.sampleLog).pow_ne_one_of_pos_of_lt (by cases p <;> decide)
    (by cases p <;> decide))

/-- Evaluation of the masked trace on the freshly sampled odd rows is an
affine bijection for every original trace column. -/
noncomputable def oddSamples (p : Profile) (w : F[X]) : degreeLT F p.rows ≃ (Fin p.rows → F) :=
  (evaluations (odd p) (odd_inj p)).trans (Equiv.piCongrRight fun i =>
    (Equiv.mulLeft₀ _ (odd_pow p i)).trans (Equiv.addLeft (w.eval (odd p i))))

/-- Both halves of the reshaped matrix are evaluations of the very same
polynomial used in the simulator, including the original witness rows. -/
theorem interleaved (p : Profile) (w : Fin p.width → F[X]) (samples : Fin p.width → Fin p.rows → F)
    (j : Fin p.width) (i : Fin p.rows) :
    let masks := fun col => (oddSamples p (w col)).symm (samples col)
    let T := trace (X^p.rows-1) w masks j
    T.eval (root p.sampleLog^(2*i.val)) = (w j).eval (even p i) ∧
      T.eval (root p.sampleLog^(2*i.val+1)) = samples j i := by
  intro masks T
  rw [(row_coordinates p i).1,(row_coordinates p i).2]
  constructor
  · simp [T, trace, even_pow]
  · have eq := congrFun ((oddSamples p (w j)).apply_symm_apply (samples j)) i
    simpa [T,trace,masks,oddSamples,evaluations] using eq

/-- The doubled trace domain in row order, before the LDE and bit reversal. -/
def node (p : Profile) (i : Fin (2*p.rows)) : F := root p.sampleLog ^ i.val

theorem node_inj (p : Profile) : Function.Injective (node p) := by
  intro i j h
  exact Fin.ext ((primitive p.sampleLog).pow_inj (by simpa only [double_size] using i.isLt)
    (by simpa only [double_size] using j.isLt) h)

def reshaped (p : Profile) (w : F[X]) (samples : Fin p.rows → F) (k : Fin (2*p.rows)) : F :=
  let i : Fin p.rows := ⟨k.val/2,by have := k.isLt; omega⟩
  if k.val%2 = 0 then w.eval (even p i) else samples i

/-- Interpolating the interleaved matrix yields the complete masked column,
so agreement holds off the original trace domain as well. -/
theorem interpolate_trace (p : Profile) (w : Fin p.width → F[X]) (hw : ∀ j, (w j).degree < p.rows)
    (samples : Fin p.width → Fin p.rows → F) (j : Fin p.width) :
    let masks := fun col => (oddSamples p (w col)).symm (samples col)
    ((evaluations (node p) (node_inj p)).symm (reshaped p (w j) (samples j))).val =
      trace (X^p.rows-1) w masks j := by
  intro masks
  let T := trace (X^p.rows-1) w masks j
  have bound : T ∈ degreeLT F (2*p.rows) := by
    apply mem_degreeLT.mpr
    simpa only [T,trace,map_one,Nat.cast_mul,Nat.cast_ofNat] using
      ClientFriWord.masked_degree p 1 (w j) (hw j) (masks j)
  let f : degreeLT F (2*p.rows) := ⟨T,bound⟩
  change _ = f.val
  apply congrArg Subtype.val
  apply (evaluations (node p) (node_inj p)).injective
  rw [Equiv.apply_symm_apply]
  funext k
  let i : Fin p.rows := ⟨k.val/2,by have := k.isLt; omega⟩
  have h := interleaved p w samples j i
  change (if k.val%2 = 0 then (w j).eval (even p i) else samples j i) =
    T.eval (root p.sampleLog ^ k.val)
  split
  · rename_i parity
    rw [show k.val = 2*i.val by dsimp [i]; omega]
    exact h.1.symm
  · rename_i parity
    rw [show k.val = 2*i.val+1 by dsimp [i]; omega]
    exact h.2.symm

/-- Field samples, grouped by lane: odd trace rows, seven free quotient
coefficient arrays per coordinate, and evaluations of the five FRI randomizers.
Additional codeword and salt samples are held fixed in this experiment. -/
abbrev Samples (p : Profile) :=
  ((Fin p.width → Fin p.rows → F) × (Fin 5 → Fin 7 → Fin p.rows → F)) ×
    (Fin 5 → Fin (2*p.rows) → F)

noncomputable def toSamples (p : Profile) (w : Fin p.width → F[X]) : AdaptiveFri.Tape p ≃ Samples p :=
  Equiv.prodCongr (Equiv.prodCongr (Equiv.piCongrRight fun j => oddSamples p (w j))
    (Equiv.piCongrRight fun _ => Equiv.piCongrRight fun _ => (degreeLTEquiv F p.rows).toEquiv))
    (Equiv.piCongrRight fun _ => evaluations (node p) (node_inj p))

/-- Transport a view-preserving permutation, including the adaptive FRI
simulation, from polynomial masks to the original uniform field samples.
The public simulator uses the zero trace. -/
theorem raw_coupling {V : Type*} (p : Profile) (w : Fin p.width → F[X])
    (honest simulated : AdaptiveFri.Tape p → V) (e : AdaptiveFri.Tape p ≃ AdaptiveFri.Tape p)
    (same : ∀ t, honest t = simulated (e t)) :
    ∃ perm : Samples p ≃ Samples p, ∀ s,
      honest ((toSamples p w).symm s) = simulated ((toSamples p 0).symm (perm s)) := by
  refine ⟨((toSamples p w).symm.trans e).trans (toSamples p 0),fun s => ?_⟩
  simpa only [Equiv.trans_apply,Equiv.symm_apply_apply] using same ((toSamples p w).symm s)

open AdaptiveData AdaptiveFri ClientFriWord ObservationGeometry DeepReduction

abbrev Good := {α : G // α ∉ embed.range}

/-- Run the algebraic transcript in message order. The real prover keeps its
original columns. The simulator extends them once it knows the selected rows. -/
noncomputable def view (p : Profile) (ζ : G) (aux : Extra p)
    (batch : Early p × (Fin 5 → G) → Good) (select : Good → EarlyView p → Request p)
    (before : Coins p → Columns p) (after : Request p → Coins p → Columns p)
    (amend : Good → Request p → Coins p → Random p) (r : Tape p) :=
  let a := batch (ood p ζ (before r.1),fun j => aeval ζ (r.2 j).val)
  let first := early p ζ a.val aux (before r.1) r.2
  let idx := select a first
  (a, first, idx, late p ζ idx (after idx r.1) (r.2 + amend a idx r.1))

/-- The complete adaptive algebraic view agrees on a permutation of the raw
field draws. The public correction and its zero-trace sampler are independent
of the witness. The verifier can select its good batching challenge from the
early openings and its requested rows from the complete initial FRI word. -/
theorem simulate_samples (p : Profile) (ζ : G) (zo : ζ ∉ embed.range) (aux : Extra p) (air : Air p)
    (batch : Early p × (Fin 5 → G) → Good) (select : Good → EarlyView p → Request p) :
    ∃ amend : Good → Request p → Coins p → Random p, ∀ (w : Fin p.width → F[X]) (q : Chunks p),
    (∀ idx : Request p, MatchesAIR p.nodes basis (X^p.rows-1) p.step
      (points ζ (p.queryPoints idx.val)) air w q) →
    (∀ j, (w j).degree < p.rows) → (∀ t j i, (q t j i).degree < p.rows) →
    let honest := masked p w q
    let pub := publicColumns p ζ air
    ∃ perm : Samples p ≃ Samples p, ∀ s,
      view p ζ aux batch select honest (fun _ => honest) 0 ((toSamples p w).symm s) =
      view p ζ aux batch select (pub ∅) (fun idx => pub (p.queryPoints idx.val)) amend
        ((toSamples p 0).symm (perm s)) := by
  obtain ⟨amend,sim⟩ := adaptive_batch p ζ zo aux air batch select
  refine ⟨amend,?_⟩
  intro w q correct hw hq honest pub
  obtain ⟨e,he⟩ := sim w q correct hw hq
  apply raw_coupling p w _ _ e
  intro r
  obtain ⟨ch,first,last⟩ := he r
  unfold view
  dsimp only
  simp only [Pi.zero_apply,add_zero]
  dsimp only at ch first last
  dsimp only [honest,pub]
  rw [← ch] at first last ⊢
  rw [← first]
  exact congrArg (fun l : LateView p => (_,_,_,l)) last

end SealStark.TraceRows

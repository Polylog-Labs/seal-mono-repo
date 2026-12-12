module

public import SealStark.ClientFriWord

/-! At fixed good extension challenges the simulator emits all data OOD
openings and the complete initial FRI polynomial before selecting base rows.
It then extends the public AIR interpolation and compensates in the five
randomizer polynomials without changing anything it has already emitted. -/

@[expose] public section

namespace SealStark.AdaptiveFri

open Polynomial RandomizerOpenings DeepReduction ObservationGeometry TraceQuotient ClientOpenings
open AdaptiveData ClientFriWord

abbrev Tape (p : Profile) := Coins p × Random p
abbrev Request (p : Profile) := {idx : Indices p // idx.card ≤ p.simulationCapacity}

structure EarlyView (p : Profile) where
  data : Early p
  random : Fin 5 → G
  fri : G[X]

noncomputable def early (p : Profile) (ζ α : G) (aux : Extra p) (cols : Columns p) (r : Random p) :
    EarlyView p := ⟨ood p ζ cols,fun j => aeval ζ (r j).val,initial p ζ α aux cols r⟩

private theorem early_eq (p : Profile) (ζ α : G) (aux : Extra p) {a b : Columns p} {r s : Random p}
    {xs : Finset F} (oodEq : ood p ζ a = ood p ζ b)
    (obs : ∀ j, sameOpenings ζ xs (r j).val (s j).val)
    (fri : initial p ζ α aux a r = initial p ζ α aux b s) :
    early p ζ α aux a r = early p ζ α aux b s := by
  unfold early
  rw [oodEq, fri, funext (fun j => (obs j).1)]

/-- An extension of the public interpolation at a selected row set. Its
translation of randomizer coins is computed from public simulator tapes alone. -/
def Extends (p : Profile) (ζ α : G) (aux : Extra p) (air : Air p)
    (amend : Request p → Coins p → Random p) : Prop :=
  ∀ (idx : Request p) t u,
    early p ζ α aux (publicColumns p ζ air ∅ t) u =
      early p ζ α aux (publicColumns p ζ air (p.queryPoints idx.val) t) (u+amend idx t)

theorem extensions (p : Profile) (ζ α : G) (zo : ζ ∉ embed.range) (ao : α ∉ embed.range)
    (aux : Extra p) (air : Air p) :
    ∃ amend, Extends p ζ α aux air amend := by
  classical
  let empty : Request p := ⟨∅,by simp⟩
  have base (t) : Bounded p (publicColumns p ζ air ∅ t) := by
    simpa [empty,Profile.queryPoints] using public_bounded p ζ zo air empty.val empty.property t
  have change (idx : Request p) (t : Coins p) : ∃ shift, ∀ u : Random p,
      early p ζ α aux (publicColumns p ζ air ∅ t) u =
        early p ζ α aux (publicColumns p ζ air (p.queryPoints idx.val) t) (u+shift) := by
    let xs := p.queryPoints idx.val
    have oodEq := (stable_ood p ζ zo air xs t).symm
    have residue := (stable_residues p ζ zo air xs t).symm
    have emptyRes : p.queryPoints ∅ = ∅ := by simp [Profile.queryPoints]
    obtain ⟨shift,ok⟩ := ClientFriWord.translate p ζ α zo ao aux ∅ (by simp) _ _
      (base t) (public_bounded p ζ zo air idx.val idx.property t) oodEq (by simpa only [emptyRes] using residue)
    exact ⟨shift,fun u => early_eq p ζ α aux oodEq (ok u).1 (ok u).2⟩
  choose amend ok using change
  exact ⟨amend,ok⟩

structure LateView (p : Profile) where
  data : Columns p
  random : Fin 5 → F[X]

noncomputable def late (p : Profile) (ζ : G) (idx : Request p) (cols : Columns p) (r : Random p) :
    LateView p :=
  ⟨residues p ζ (p.queryPoints idx.val) cols, fun j => (r j).val %ₘ modulus ζ (p.queryPoints idx.val)⟩

/-- The row-selection function may inspect any computation on the initial
FRI polynomial and early openings. For each valid witness, a permutation of
the full data-mask and randomizer tape couples the two joint views, including
randomizer evaluations on those very rows. -/
theorem simulates (p : Profile) (ζ α : G) (zo : ζ ∉ embed.range) (ao : α ∉ embed.range)
    (aux : Extra p) (air : Air p) (amend : Request p → Coins p → Random p)
    (ext : Extends p ζ α aux air amend) (select : EarlyView p → Request p)
    (w : Fin p.width → F[X]) (q : Chunks p)
    (correct : ∀ idx : Request p, MatchesAIR p.nodes basis (X^p.rows-1) p.step
      (points ζ (p.queryPoints idx.val)) air w q)
    (hw : ∀ j, (w j).degree < p.rows) (hq : ∀ t j i, (q t j i).degree < p.rows) :
    let honest := masked p w q
    let pub := publicColumns p ζ air
    let first := fun r : Tape p => early p ζ α aux (honest r.1) r.2
    let simFirst := fun r : Tape p => early p ζ α aux (pub ∅ r.1) r.2
    ∃ e : Tape p ≃ Tape p, ∀ r, first r = simFirst (e r) ∧
      let idx := select (first r)
      late p ζ idx (honest r.1) r.2 = late p ζ idx (pub (p.queryPoints idx.val) (e r).1)
        ((e r).2 + amend idx (e r).1) := by
  classical
  intro honest pub first simFirst
  have fixed (idx : Request p) : ∃ e : Tape p ≃ Tape p, ∀ r, first r = simFirst (e r) ∧
      late p ζ idx (honest r.1) r.2 = late p ζ idx (pub (p.queryPoints idx.val) (e r).1)
        ((e r).2 + amend idx (e r).1) := by
    let xs := p.queryPoints idx.val
    obtain ⟨f,hf⟩ := dataOpenings p ζ zo idx.val idx.property air w q (correct idx)
    have same t : residues p ζ xs (honest t) = residues p ζ xs (pub xs (f t)) := by
      obtain ⟨tr,qu⟩ := hf t
      exact Prod.ext (funext tr) (funext fun j => funext (qu j))
    have obs t := early_congr p ζ zo xs _ _ (same t)
    choose shift matchR using fun t => ClientFriWord.translate p ζ α zo ao aux idx.val idx.property
      _ _ (masked_bounded p w q hw hq t) (public_bounded p ζ zo air idx.val idx.property _) (obs t) (same t)
    let e := (Equiv.prodCongrRight (fun t => Equiv.addRight (shift t - amend idx (f t)))).trans
      (Equiv.prodCongr f (Equiv.refl (Random p)))
    refine ⟨e,?_⟩
    rintro ⟨t,u⟩
    have adjust : (u+(shift t-amend idx (f t))) + amend idx (f t) = u+shift t := by abel
    obtain ⟨hr,hfri⟩ := matchR t u
    constructor
    · apply Eq.trans (early_eq p ζ α aux (obs t) hr hfri)
      simpa [simFirst,e,adjust] using (ext idx (f t) (u+(shift t-amend idx (f t)))).symm
    · change late p ζ idx (honest t) u =
        late p ζ idx (pub xs (f t)) ((u+(shift t-amend idx (f t)))+amend idx (f t))
      rw [adjust]
      unfold late
      rw [same t,funext (fun j => (openings_iff ζ zo xs _ _).mp (hr j))]
  choose f hf using fixed
  let e := chooseEquiv first simFirst select f (fun i r => (hf i r).1)
  exact ⟨e,fun r => hf (select (first r)) r⟩

/-- The PCS batching challenge may depend on all preceding data and randomizer
openings. A public rule takes its value in the good set; the probability of
a bad challenge in the Keccak experiment is a separate obligation. -/
theorem adaptive_batch (p : Profile) (ζ : G) (zo : ζ ∉ embed.range) (aux : Extra p) (air : Air p)
    (batch : Early p × (Fin 5 → G) → {α : G // α ∉ embed.range})
    (select : {α : G // α ∉ embed.range} → EarlyView p → Request p) :
    ∃ amend : {α : G // α ∉ embed.range} → Request p → Coins p → Random p,
    ∀ (w : Fin p.width → F[X]) (q : Chunks p),
    (∀ idx : Request p, MatchesAIR p.nodes basis (X^p.rows-1) p.step
      (points ζ (p.queryPoints idx.val)) air w q) →
    (∀ j, (w j).degree < p.rows) → (∀ t j i, (q t j i).degree < p.rows) →
    let honest := masked p w q
    let pub := publicColumns p ζ air
    let challenge := fun (cols : Columns p) (u : Random p) =>
      batch (ood p ζ cols,fun j => aeval ζ (u j).val)
    let real := fun r : Tape p => challenge (honest r.1) r.2
    let sim := fun r : Tape p => challenge (pub ∅ r.1) r.2
    ∃ e : Tape p ≃ Tape p, ∀ r, real r = sim (e r) ∧
      let first := early p ζ (real r).val aux (honest r.1) r.2
      first = early p ζ (sim (e r)).val aux (pub ∅ (e r).1) (e r).2 ∧
      let idx := select (real r) first
      late p ζ idx (honest r.1) r.2 = late p ζ idx (pub (p.queryPoints idx.val) (e r).1)
        ((e r).2 + amend (sim (e r)) idx (e r).1) := by
  classical
  choose amend ext using fun a : {α : G // α ∉ embed.range} => extensions p ζ a.val zo a.property aux air
  refine ⟨amend,?_⟩
  intro w q correct hw hq honest pub challenge real sim
  choose f hf using fun a : {α : G // α ∉ embed.range} =>
    simulates p ζ a.val zo a.property aux air (amend a) (ext a) (select a) w q correct hw hq
  have same a r : real r = sim (f a r) :=
    congrArg (fun v : EarlyView p => batch (v.data,v.random)) (hf a r).1
  let e := chooseEquiv real sim id f same
  refine ⟨e,fun r => ?_⟩
  have eq : real r = sim (e r) := same (real r) r
  refine ⟨eq,?_⟩
  rw [← eq]
  exact hf (real r) r

end SealStark.AdaptiveFri

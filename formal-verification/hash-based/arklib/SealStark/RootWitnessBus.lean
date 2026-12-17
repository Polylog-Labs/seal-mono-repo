module

public import SealStark.RootTrial
public import SealStark.RootLookupRows
public import Mathlib.Data.List.Nodup

/-!
A signed, weighted WitnessChecks table determines the five payload lanes of
each active read. The layout is a hypothesis on the committed preprocessing.
It includes inactive rows so the length bound also covers their denominators.
-/

@[expose] public section

namespace SealStark.RootWitnessBus

open Polynomial LogUp

variable {F : Type*} [Field F]

abbrev Payload (F : Type*) := F × F × F × F × F

def fields (a : F) (v : Payload F) :=
  [a, v.1, v.2.1, v.2.2.1, v.2.2.2.1, v.2.2.2.2]

noncomputable def label (tag a : F) (v : Payload F) := message 6 tag (fields a v)

theorem recover {tag a b : F} {u v : Payload F} (e : label tag a u = label tag b v) :
    a = b ∧ u = v := by
  have h := (message_injective (v := fields a u) (v' := fields b v) (W := 6)
    (by simp [fields]) (by simp [fields]) (fun _ => by simp [fields]) e).2
  rcases u with ⟨_, _, _, _, _⟩
  rcases v with ⟨_, _, _, _, _⟩
  simpa [fields] using h

/-- Every nonempty subset of the fixed read weight embeds without wrap. -/
theorem short : NatCastNeZeroUpTo KoalaBear.Ext5 267899 := by
  intro n pos bound zero
  let i : Fin KoalaBear.ext5Params.d := ⟨0,by decide⟩
  have h := CompPoly.Extension.Ext.coeff_natCast (P := KoalaBear.ext5Params) n i
  rw [ite_eq_left (by rfl : i.val = 0)] at h
  have hz : (n : KoalaBear.Field) = 0 := h.symm.trans
    ((congrArg (fun x : KoalaBear.Ext5 => CompPoly.Extension.Ext.coeff x i) zero).trans
      (CompPoly.Extension.Ext.coeff_zero (P := KoalaBear.ext5Params) i))
  exact NatCastNeZeroUpTo.of_lt KoalaBear.Field KoalaBear.fieldSize
    (by decide : 267899 < KoalaBear.fieldSize) n pos bound hz

variable [DecidableEq F]

private theorem count (L : List (F[X] × ℕ)) (p : F[X]) :
    L.netMult p ≤ (L.map Prod.snd).sum ∧
    ∀ n : ℕ, (p,n) ∈ L → n ≤ L.netMult p := by
  induction L with
  | nil => simp
  | cons x xs ih =>
    rcases x with ⟨q,k⟩
    rw [List.netMult_cons]
    simp only [List.map_cons,List.sum_cons,List.mem_cons,Prod.mk.injEq]
    constructor
    · split <;> omega
    · rintro n (⟨rfl,rfl⟩ | h)
      · simp
      · exact (ih.2 n h).trans (Nat.le_add_left _ _)

noncomputable def reads (L : List (F[X] × ℕ)) : Trace F :=
  L.map (fun x => (x.1, -(x.2 : F)))

theorem weighted (L : List (F[X] × ℕ)) (t : Trace F) (σ : Trace F)
    (layout : σ.Perm (reads L ++ t))
    (cap : (L.map Prod.snd).sum ≤ 267899)
    (short : NatCastNeZeroUpTo F 267899)
    (balanced : σ.Balanced) {p : F[X]} {n : ℕ} (asked : (p,n) ∈ L) (pos : 0 < n) :
    p ∈ t.map Prod.fst := by
  by_contra missing
  have eq : σ.netMult p = (reads L ++ t).netMult p := by
    unfold List.netMult
    exact ((layout.filter _).map _).sum_eq
  have h := balanced p
  rw [eq,List.netMult_append,List.netMult_of_not_mem missing,add_zero] at h
  have lift : (reads L).netMult p = -(L.netMult p : F) :=
    List.netMult_map_snd (-(Nat.castAddMonoidHom F)) L p
  rw [lift,neg_eq_zero] at h
  exact short _ (pos.trans_le ((count L p).2 n asked)) ((count L p).1.trans cap) h

open KoalaBear LogUpTranscript
open scoped Classical

/-- The first wire element is an address. The remaining five form one
payload. Weight zero belongs on the read side, even for disabled writes. -/
structure Access where
  address : Ext5
  payload : Payload Ext5
  weight : ℕ

noncomputable def request (tag : Ext5) (r : Access) :=
  (label tag r.address r.payload, r.weight)

noncomputable def supply (tag : Ext5) (w : Access) :=
  (label tag w.address w.payload, (w.weight : Ext5))

/-- The signed terms can be interleaved in any order across the six tables.
The trace contains one occurrence per interaction, before any grouping. -/
structure Layout (tag : Ext5) (σ : Trace Ext5) where
  requests : List Access
  writers : List Access
  unique : (writers.map Access.address).Nodup
  active : ∀ w ∈ writers, 0 < w.weight
  cap : (requests.map Access.weight).sum ≤ 267899
  size : requests.length + writers.length ≤ 960656
  terms : σ.Perm (reads (requests.map (request tag)) ++ writers.map (supply tag))

variable {tag : Ext5} {σ : Trace Ext5}

theorem Layout.length (b : Layout tag σ) : σ.length ≤ 960656 := by
  have h := b.terms.length_eq
  simp only [reads, List.length_append, List.length_map] at h
  exact h.le.trans b.size

theorem Layout.width (b : Layout tag σ) (p) (hp : p ∈ σ) : p.1.natDegree ≤ 6 := by
  have h := b.terms.mem_iff.mp hp
  rcases List.mem_append.mp h with r | w
  · obtain ⟨q, hq, rfl⟩ := List.mem_map.mp r
    obtain ⟨a, _, rfl⟩ := List.mem_map.mp hq
    exact message_degree (v := fields a.address a.payload) (by simp [fields]) tag
  · obtain ⟨a, _, rfl⟩ := List.mem_map.mp w
    exact message_degree (v := fields a.address a.payload) (by simp [fields]) tag

/-- Recover the writer itself, including agreement at repeated reads.
No provider function or prior assignment of payloads is assumed. -/
def Layout.consistent (b : Layout tag σ) : Prop :=
  ∀ r ∈ b.requests, 0 < r.weight →
    ∃ w ∈ b.writers, w.address = r.address ∧ 0 < w.weight ∧
      ∀ v ∈ b.writers, v.address = r.address → v = w ∧ v.payload = r.payload

theorem Layout.recoverReads (b : Layout tag σ) (balanced : σ.Balanced) :
    b.consistent := by
  intro r hr pos
  have cap : ((b.requests.map (request tag)).map Prod.snd).sum ≤ 267899 := by
    simpa only [List.map_map, Function.comp_def, request] using b.cap
  have hit := weighted _ _ _ b.terms cap short balanced
    (List.mem_map_of_mem (f := request tag) hr) pos
  obtain ⟨q, hq, eq⟩ := List.mem_map.mp hit
  obtain ⟨w, hw, rfl⟩ := List.mem_map.mp hq
  have same := recover (tag := tag) (a := w.address) (u := w.payload)
    (b := r.address) (v := r.payload) eq
  refine ⟨w, hw, same.1, b.active w hw, ?_⟩
  intro v hv ha
  have e := List.inj_on_of_nodup_map b.unique hv hw (ha.trans same.1.symm)
  exact ⟨e, (congrArg Access.payload e).trans same.2⟩

/-- The same exceptional set covers every active read in every preselected
candidate, including reads chosen after the challenge pair is known.
There is no per-address union bound. -/
theorem root_reads {L : ℕ} (small : L ≤ 48) (tag : Ext5)
    (traces : Fin L → Trace Ext5) (layout : ∀ l, Layout tag (traces l))
    (cache : KeccakSampling.Digest → Option KeccakSampling.Digest)
    (seen : Finset KeccakSampling.Digest) (fresh : ∀ x ∉ seen, cache x = none) :
    ∃ bad : Finset (Ext5 × Ext5),
      (∀ β α, (β, α) ∉ bad → ∀ l, RootLookupRows.Checked β α (traces l) 0 →
        (layout l).consistent) ∧
      (Fintype.card {w : KeccakSampling.Digest × (KeccakSampling.Digest → KeccakSampling.Digest) //
        uncertainPair bad (words4 (four cache w.1 w.2))} : ℝ) /
        Fintype.card (KeccakSampling.Digest × (KeccakSampling.Digest → KeccakSampling.Digest)) ≤
          1/(2:ℝ)^126 + 1/(2:ℝ)^136 + (3*seen.card+3)/(2:ℝ)^256 := by
  obtain ⟨bad, ok, bound⟩ := root_challenges (bits := 126) (Or.inl ⟨small, rfl⟩)
    traces (fun l => (layout l).length.trans (by decide)) (fun l => (layout l).width) cache seen fresh
  refine ⟨bad, ?_, bound⟩
  intro β α good l h
  apply (layout l).recoverReads
  by_contra unbalanced
  obtain ⟨regular, nz⟩ := ok β α good l unbalanced
  exact nz (h.total regular)

/-- Use a single first-request event for the whole list. On its complement
the ten accepted lanes certify every read of every checked candidate. -/
theorem request_reads (tag : Ext5) (traces : Fin 48 → Trace Ext5)
    (layout : ∀ l, Layout tag (traces l)) :
    ∃ ev : RootTrial.Event, ∀ x t, ¬ ev.test x t →
      ∃ a, KeccakChallenge.reads 32 10 (words4 (four (fun _ => none) x t)) a ∧
        ∀ l, RootLookupRows.Checked (pair a).1 (pair a).2 (traces l) 0 →
          (layout l).consistent := by
  obtain ⟨ev, bad, test, ok⟩ := RootTrial.lookup_event traces
    (fun l => (layout l).length) (fun l => (layout l).width)
  refine ⟨ev, ?_⟩
  intro x t good
  rw [test, uncertainPair, not_not] at good
  obtain ⟨a, ha, hread⟩ := good
  refine ⟨a, hread, ?_⟩
  intro l h
  apply (layout l).recoverReads
  by_contra unbalanced
  obtain ⟨regular, nz⟩ := ok _ _ ha l unbalanced
  exact nz (h.total regular)

end SealStark.RootWitnessBus

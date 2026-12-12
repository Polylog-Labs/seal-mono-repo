module

public import SealStark.FriCoupling
public import SealStark.AdaptiveData

/-! The single-height DEEP combination for the hiding client profiles, in
opening order: ten randomizer lanes, trace (current and next), then eight
quotient matrices. Each committed matrix carries five extra codeword lanes. -/

@[expose] public section

namespace SealStark.ClientFriWord

open Polynomial KoalaBear RandomizerOpenings DeepReduction FriSimulator ClientOpenings AdaptiveData

/-- The first five randomizer lanes are reserved for coupling. These extra
columns stay fixed across the two sides, including both uses of each trace
codeword and whatever dependencies the eight extra quotient matrices have. -/
structure Extra (p : Profile) where
  random : Fin 5 → degreeLT F (2*p.rows)
  trace : Fin 5 → degreeLT F (2*p.rows)
  chunk : Fin 8 → Fin 5 → degreeLT F (2*p.rows)

inductive Ref (p : Profile) where
  | randomCode (j : Fin 5)
  | trace (next : Bool) (j : Fin p.width)
  | traceCode (next : Bool) (j : Fin 5)
  | chunk (i : Fin 8) (j : Fin 5)
  | chunkCode (i : Fin 8) (j : Fin 5)

def Ref.next {p : Profile} : Ref p → Bool
  | .trace n _ | .traceCode n _ => n
  | _ => false

def schedule (p : Profile) : List (Ref p) :=
  List.ofFn Ref.randomCode ++ [false,true].flatMap (fun n =>
    List.ofFn (Ref.trace n) ++ List.ofFn (Ref.traceCode n)) ++
    (List.finRange 8).flatMap (fun i => List.ofFn (Ref.chunk i) ++ List.ofFn (Ref.chunkCode i))

set_option maxRecDepth 4096 in
theorem scheduled_width (p : Profile) : 5 + (schedule p).length =
    (match p with | .consolidateP100T => 512 | _ => 514) := by cases p <;> decide

def Ref.read {p : Profile} (cols : Columns p) (aux : Extra p) : Ref p → F[X]
  | .randomCode j => (aux.random j).val
  | .trace _ j => cols.1 j
  | .traceCode _ j => (aux.trace j).val
  | .chunk i j => cols.2 j i
  | .chunkCode i j => (aux.chunk i j).val

def Bounded (p : Profile) (cols : Columns p) : Prop :=
  (∀ j, (cols.1 j).degree < 2*p.rows) ∧ (∀ j i, (cols.2 j i).degree < 2*p.rows)

theorem masked_degree (p : Profile) (a : F) (w : F[X]) (hw : w.degree < p.rows)
    (r : degreeLT F p.rows) : (w + (X^p.rows-C a)*r.val).degree < 2*(p.rows : WithBot ℕ) := by
  let M := (X^p.rows-C a : F[X])
  have deg : M.natDegree = p.rows := natDegree_X_pow_sub_C _
  let v : degreeLT F M.natDegree := ⟨w,mem_degreeLT.mpr (deg ▸ hw)⟩
  have h := Conditioning.join_lt M (monic_X_pow_sub_C a (by cases p <;> decide)) v r
  change (w + M*r.val).degree < (M.natDegree : WithBot ℕ) + p.rows at h
  rw [deg] at h
  simpa only [two_mul] using h

/-- The committed columns fit the doubled trace domain whenever the unmasked
trace and the honest quotient chunks fit the original domain. -/
theorem masked_bounded (p : Profile) (w : Fin p.width → F[X]) (q : Chunks p)
    (hw : ∀ j, (w j).degree < p.rows) (hq : ∀ t j i, (q t j i).degree < p.rows) (r : Coins p) :
    Bounded p (masked p w q r) := by
  constructor
  · intro j
    change (w j + (X^p.rows-1)*(r.1 j).val).degree < _
    simpa only [map_one] using masked_degree p 1 (w j) (hw j) (r.1 j)
  · intro j i
    let c := QuotientMask.normalizer p.nodes
    let m := QuotientMask.complete c (fun l => (r.2 j l).val) i
    let s : degreeLT F p.rows := ⟨(p.nodes i)⁻¹ • m,
      (degreeLT F p.rows).smul_mem _ (QuotientMask.complete_mem c (r.2 j) i)⟩
    have h := masked_degree p (p.nodes i) _ (hq r.1 j i) s
    change (_ + (C _ * _) * m).degree < _
    convert h using 2
    change _ = _ + _ * ((p.nodes i)⁻¹ • m)
    rw [smul_eq_C_mul]
    ring

/-- Every allowed interpolation request fits the public simulator's degree
budget, including duplicate query draws and the five conjugates of ζ. -/
theorem public_bounded (p : Profile) (ζ : G) (zo : ζ ∉ embed.range) (air : Air p)
    (idx : Indices p) (count : idx.card ≤ p.simulationCapacity) (r : Coins p) :
    Bounded p (publicColumns p ζ air (p.queryPoints idx) r) := by
  apply masked_bounded
  · intro j
    simp
  · intro t j i
    let xs := p.queryPoints idx
    have card : (ObservationGeometry.points ζ xs).card ≤ 5+xs.card := by
      calc
        _ ≤ _ := Multiset.toFinset_card_le _
        _ ≤ _ := Polynomial.card_roots' _
        _ = _ := (natDegree_map embed).trans (size ζ zo xs)
    have n : xs.card ≤ p.simulationCapacity := Finset.card_image_le.trans count
    have room : 5+p.simulationCapacity ≤ p.rows := by cases p <;> decide
    exact (OpeningSimulator.chunks_degree _ _ _ _ _ t j i).trans_le
      (by exact_mod_cast (show (ObservationGeometry.points ζ xs).card ≤ p.rows by omega))

private theorem Ref.bounded {p} {cols : Columns p} (hb : Bounded p cols) (aux : Extra p) (r : Ref p) :
    (r.read cols aux).degree < 2*p.rows := by
  cases r with
  | randomCode j => exact mem_degreeLT.mp (aux.random j).property
  | trace _ j => exact hb.1 j
  | traceCode _ j => exact mem_degreeLT.mp (aux.trace j).property
  | chunk i j => exact hb.2 j i
  | chunkCode i j => exact mem_degreeLT.mp (aux.chunk i j).property

abbrev Random (p : Profile) := FriCoupling.Lanes (2*p.rows)

noncomputable def initial (p : Profile) (ζ α : G) (aux : Extra p) (cols : Columns p) (r : Random p) :=
  FriCoupling.initial ζ α 0 (fun j => α^(5+j.val))
    (fun j => point ζ p.step (((schedule p).get j).next))
    (fun j => ((schedule p).get j).read cols aux) r

private theorem Ref.residue {p} {a b : Columns p} {ζ xs} (aux : Extra p)
    (zo : ζ ∉ embed.range) (same : residues p ζ xs a = residues p ζ xs b) (r : Ref p) :
    r.read a aux %ₘ modulus ζ xs = r.read b aux %ₘ modulus ζ xs := by
  cases r with
  | trace n j =>
    have eq := congrArg (fun c : Columns p => c.1 j) same
    apply modByMonic_eq_of_dvd_sub (monic _ _)
    have large : ObservationGeometry.traceMod ζ p.step xs ∣ a.1 j - b.1 j := by
      apply (modByMonic_eq_zero_iff_dvd ((ObservationGeometry.budgets ζ zo p.step xs).1)).mp
      rw [sub_modByMonic]
      exact sub_eq_zero.mpr eq
    exact (dvd_mul_right (modulus ζ xs) ((modulus ζ xs).scaleRoots p.step)).trans large
  | chunk i j => exact congrArg (fun c : Columns p => c.2 j i) same
  | _ => rfl

private theorem Ref.opening {p} {a b : Columns p} {ζ : G} (aux : Extra p)
    (same : ood p ζ a = ood p ζ b) (r : Ref p) :
    ((r.read a aux).map embed).eval (point ζ p.step r.next) =
    ((r.read b aux).map embed).eval (point ζ p.step r.next) := by
  cases r with
  | trace n j =>
    cases n
    · exact congrArg (fun v : Early p => (v.1 j).1) same
    · exact congrArg (fun v : Early p => (v.1 j).2) same
  | chunk i j => exact congrArg (fun v : Early p => v.2 j i) same
  | _ => rfl

/-- The full DEEP polynomials match after translating five independent
randomizers. The ten randomizer openings, both trace openings, all quotient
chunk openings, and the selected base row values can be retained together. -/
theorem translate (p : Profile) (ζ α : G) (zo : ζ ∉ embed.range) (ao : α ∉ embed.range)
    (aux : Extra p) (idx : Indices p) (count : idx.card ≤ p.simulationCapacity)
    (a b : Columns p) (ba : Bounded p a) (bb : Bounded p b) (early : ood p ζ a = ood p ζ b)
    (same : residues p ζ (p.queryPoints idx) a = residues p ζ (p.queryPoints idx) b) :
    ∃ shift : Random p, ∀ r : Random p,
      (∀ j, sameOpenings ζ (p.queryPoints idx) (r j).val ((r+shift) j).val) ∧
      initial p ζ α aux a r = initial p ζ α aux b (r+shift) := by
  have bound := (p.residualBudget ζ zo idx count).1
  exact FriCoupling.translate ζ α zo ao p.step p.step_valid.1 p.step_valid.2 _ (by omega)
    0 _ _ _ _ (fun j => ((schedule p).get j).bounded ba aux)
    (fun j => ((schedule p).get j).bounded bb aux)
    (fun j => ((schedule p).get j).residue aux zo same) (fun j => ((schedule p).get j).opening aux early)

end SealStark.ClientFriWord

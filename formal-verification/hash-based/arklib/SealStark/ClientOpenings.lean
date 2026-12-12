module

public import SealStark.ObservationGeometry
public import SealStark.OpeningSimulator
public import SealStark.FriSimulator

/-! Instantiate the fixed-opening simulator with the three deployed client
profiles, query cosets, and the five coefficient lanes of the KoalaBear
quintic. The AIR quotient identity remains an implementation obligation. -/

@[expose] public section

namespace SealStark.ClientOpenings

open Polynomial KoalaBear KoalaDomains RandomizerOpenings ObservationGeometry TraceQuotient
open CompPoly.Extension

inductive Profile where | transactP100T | consolidateP100T | transactP100

def Profile.traceLog : Profile → Height
  | .consolidateP100T => 9
  | _ => 8

def Profile.chunkLog : Profile → Height
  | .consolidateP100T => 12
  | _ => 11

def Profile.ldeLog : Profile → Height
  | .transactP100T => 19
  | .consolidateP100T => 20
  | .transactP100 => 18

/-- Maximum query count covered by the algebraic simulator. The P100 batch
client uses 20 queries in the release and 22 in the replacement-key study. -/
def Profile.simulationCapacity : Profile → ℕ
  | .transactP100 => 22
  | _ => 17

def Profile.width : Profile → ℕ
  | .consolidateP100T => 206
  | _ => 207

def Profile.rows (p : Profile) : ℕ := 2^p.traceLog.val

def Profile.step (p : Profile) : F := root p.traceLog

def Profile.nodes (p : Profile) : Fin 8 → F := chunkNodes p.chunkLog p.rows

def Profile.queryPoints (p : Profile) (indices : Finset (Fin (2^p.ldeLog.val))) : Finset F :=
  indices.image (fun i => primitiveRoot * root p.ldeLog ^ i.val)

theorem Profile.step_valid (p : Profile) : p.step ≠ 0 ∧ p.step^5 ≠ 1 := by
  have h := primitive p.traceLog
  exact ⟨h.ne_zero (by positivity), h.pow_ne_one_of_pos_of_lt (by decide) (by cases p <;> decide)⟩

theorem Profile.nodes_valid (p : Profile) :
    Function.Injective p.nodes ∧ ∀ i, p.nodes i ≠ 0 :=
  chunkNodes_valid _ _ (by cases p <;> decide) (by cases p <;> decide)

theorem Profile.offTrace (p : Profile) (indices : Finset (Fin (2^p.ldeLog.val))) :
    ∀ x ∈ p.queryPoints indices, x^p.rows ≠ 1 := by
  intro x hx
  obtain ⟨i, _, rfl⟩ := Finset.mem_image.mp hx
  exact lde_off_trace _ _ (by cases p <;> decide) (by cases p <;> decide) i

def Profile.sampleLog : Profile → Height
  | .consolidateP100T => 10
  | _ => 9

def Profile.samplePoints (p : Profile) : Finset F :=
  Finset.univ.image (fun i : Fin (2^p.sampleLog.val) => root p.sampleLog ^ i.val)

theorem Profile.sampleHeight (p : Profile) : p.samplePoints.card = 2*p.rows := by
  have inj : Function.Injective (fun i : Fin (2^p.sampleLog.val) => root p.sampleLog ^ i.val) :=
    fun i j h => Fin.ext ((primitive p.sampleLog).pow_inj i.isLt j.isLt h)
  rw [Profile.samplePoints, Finset.card_image_of_injective _ inj, Finset.card_univ, Fintype.card_fin]
  cases p <;> decide

def Profile.free (p : Profile) (queries : Finset F) := 2*p.rows - (5+queries.card)

def Profile.minimumFree (p : Profile) := 2*p.rows - (5+p.simulationCapacity)

/-- The stronger simulator bound includes the deployed 20-query batch case
and preserves its sharper residual-dimension guarantee. -/
theorem batch_residual_dimensions (indices : Finset (Fin (2^Profile.transactP100.ldeLog.val))) :
    (indices.card ≤ 20 → 487 ≤ Profile.transactP100.free (Profile.transactP100.queryPoints indices)) ∧
    (indices.card ≤ 22 → 485 ≤ Profile.transactP100.free (Profile.transactP100.queryPoints indices)) := by
  have h : (Profile.transactP100.queryPoints indices).card ≤ indices.card := Finset.card_image_le
  change (_ → 487 ≤ 512 - (5+_)) ∧ (_ → 485 ≤ 512 - (5+_))
  omega

theorem Profile.residualBudget (p : Profile) (ζ : G) (outside : ζ ∉ (algebraMap F G).range)
    (indices : Finset (Fin (2^p.ldeLog.val))) (count : indices.card ≤ p.simulationCapacity) :
    let xs := p.queryPoints indices
    (modulus ζ xs).natDegree + p.free xs = 2*p.rows ∧ p.minimumFree ≤ p.free xs := by
  intro xs
  have nq : xs.card ≤ p.simulationCapacity := Finset.card_image_le.trans count
  have room : p.minimumFree + (5+p.simulationCapacity) ≤ 2*p.rows := by cases p <;> decide
  rw [size ζ outside xs, Profile.free]
  omega

/-- Uniform raw randomizer evaluations on the natural subgroup of size 2N
split bijectively into the revealed residue and the free residual polynomial. -/
noncomputable def splitProfileSamples (p : Profile) (ζ : G) (outside : ζ ∉ (algebraMap F G).range)
    (indices : Finset (Fin (2^p.ldeLog.val))) (count : indices.card ≤ p.simulationCapacity) :
    let xs := p.queryPoints indices
    (p.samplePoints → F) ≃ degreeLT F (modulus ζ xs).natDegree × degreeLT F (p.free xs) :=
  splitSamples ζ _ _ _ (p.sampleHeight.trans (p.residualBudget ζ outside indices count).1.symm)

/-- The simulator decodes the same five coefficient positions carried by a
quintic element. -/
noncomputable def coordinates : G ≃ₗ[F] Fin 5 → F where
  toFun := Ext.coeff
  invFun := Ext.ofFn (P := ext5Params)
  left_inv x := Ext.ofFn_coeff x
  right_inv x := funext (Ext.coeff_ofFn (P := ext5Params) x)
  map_add' x y := funext (Ext.coeff_add x y)
  map_smul' c x := funext (Ext.coeff_smul c x)

noncomputable def basis : Module.Basis (Fin 5) F G := Module.Basis.ofEquivFun coordinates

theorem coordinates_lane (v : G) (j : Fin 5) : coordinates v j = Ext.coeff v j := rfl

theorem repr_lane (v : G) (j : Fin 5) : basis.repr v j = Ext.coeff v j :=
  Module.Basis.ofEquivFun_repr_apply coordinates v j

/-- At fixed public coins and indices the trace and quotient *data* oracle
can be simulated from the public AIR function at all observed points. The
domain, degree and coprimality conditions are discharged for the chosen
profile, even when indices repeat or a query meets a quotient chunk. -/
theorem dataOpenings (p : Profile) (ζ : G) (outside : ζ ∉ (algebraMap F G).range)
    (indices : Finset (Fin (2^p.ldeLog.val))) (count : indices.card ≤ p.simulationCapacity)
    (air : G → (Fin p.width → G) → (Fin p.width → G) → G)
    (w : Fin p.width → F[X]) (q : TraceMasks F p.width p.rows → Fin 5 → Fin 8 → F[X]) :
    let xs := p.queryPoints indices
    let Z : F[X] := X^p.rows - 1
    let T := traceMod ζ p.step xs
    let M := modulus ζ xs
    let S := points ζ xs
    MatchesAIR p.nodes basis Z p.step S air w q →
    ∃ e : (TraceMasks F p.width p.rows × ChunkMasks F 5 7 p.rows) ≃
          (TraceMasks F p.width p.rows × ChunkMasks F 5 7 p.rows),
      ∀ r, (∀ j, trace Z w r.1 j %ₘ T = trace Z 0 (e r).1 j %ₘ T) ∧
        ∀ j i, chunk p.nodes (q r.1) r.2 j i %ₘ M =
          chunk p.nodes (OpeningSimulator.chunks basis Z p.step S air (e r).1) (e r).2 j i %ₘ M := by
  intro xs Z T M S correct
  have bnd := budgets ζ outside p.step xs
  have nq : xs.card ≤ p.simulationCapacity := Finset.card_image_le.trans count
  have room : 2*(5+p.simulationCapacity) ≤ p.rows := by cases p <;> decide
  have hT : T.natDegree ≤ p.rows := by rw [bnd.2]; omega
  have hM : M.natDegree ≤ p.rows := by rw [size ζ outside xs]; omega
  have pos : 0 < p.rows := by cases p <;> decide
  exact OpeningSimulator.simulates pos p.nodes p.nodes_valid.1 p.nodes_valid.2 basis Z T M
    bnd.1 (by rw [degree_eq_natDegree bnd.1.ne_zero]; exact_mod_cast hT)
    (disjoint_trace pos p.step (primitive p.traceLog) ζ outside xs (p.offTrace indices))
    (monic ζ xs) (by rw [degree_eq_natDegree (monic ζ xs).ne_zero]; exact_mod_cast hM)
    S p.step (splits_observations ζ outside xs) (covers_rotations ζ p.step xs) air w q correct

end SealStark.ClientOpenings

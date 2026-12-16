module

public import SealStark.AgreementQueries
public import VCVio.OracleComp.QueryTracking.RandomOracle.FreshQuery

/-! Final-round nonce search at a fixed transcript prefix. The search can see the
entire refill table, and repeated nonce queries return the same digest. -/

@[expose] public section

namespace SealStark.NonceSearch

open OracleComp OracleSpec KeccakSampling HashRefill
open scoped ProbabilityTheory ENNReal

abbrev Nonce := Fin (2^32)
abbrev Table := Digest → Digest
abbrev Search := OracleComp (ofFn fun _ : Nonce => Digest) Unit

/-- An attempt succeeds when any queried nonce yields three blocks passing the
given test. The search itself may depend on every 32-byte hash answer. -/
def hit (search : Search) (g : Nonce → Digest) (ok : Digest → Prop) : Prop :=
  ∃ q ∈ tableQueryLog search g, ok (g q.1)

private theorem fixed_table (search : Search) (Q : ℕ) (budget : IsTotalQueryBound search Q)
    (ok : Digest → Prop) [DecidablePred ok] :
    (Pr{let g ←$ᵗ (Nonce → Digest)}[hit search g ok]).toReal ≤
      Q * ((Fintype.card {x // ok x} : ℝ) / Fintype.card Digest) := by
  classical
  let ε := Pr{let x ←$ᵗ Digest}[ok x]
  have h := prEvent_tableQueryLog_bad_le search Q budget (fun t g => ok (g t)) ε
    (by intro t g; simp only [Function.update_self, ε, le_refl])
  change Pr{let g ←$ᵗ (Nonce → Digest)}[hit search g ok] ≤ Q * ε at h
  have finite : ε ≠ ⊤ := ((prEvent_le_one _).trans_lt ENNReal.one_lt_top).ne
  have bound := ENNReal.toReal_mono (ENNReal.mul_ne_top (ENNReal.natCast_ne_top _) finite) h
  rw [ENNReal.toReal_mul, ENNReal.toReal_natCast] at bound
  have density : ε.toReal = (Fintype.card {x // ok x} : ℝ) / Fintype.card Digest := by
    simp only [ε, SampleableType.prEvent_uniformSample, Fintype.card_subtype,
      ENNReal.toReal_div, ENNReal.toReal_natCast]
  rwa [density] at bound

private theorem sum_counts (ok : Digest → Table → Prop) [DecidableRel ok] :
    ∑ t : Table, Fintype.card {x // ok x t} =
      Fintype.card {w : Digest × Table // ok w.1 w.2} := by
  let e : ((t : Table) × {x // ok x t}) ≃ {w : Digest × Table // ok w.1 w.2} :=
    { toFun := fun ⟨t,x⟩ => ⟨(x,t),x.property⟩
      invFun := fun w => ⟨w.val.2,w.val.1,w.property⟩
      left_inv := fun _ => rfl
      right_inv := fun _ => rfl }
  rw [← Fintype.card_sigma, Fintype.card_congr e]

/-- Uniform independent tables for the four-byte nonce suffix and for 32-byte
refills. A fixed prefix and its candidate sets precede both tables. Prior
32-byte answers may be fixed in the cache. Q counts all nonce calls, including
repeat calls and a final verifier query if needed. -/
theorem fixed_prefix {L : ℕ} (p : Queries) (valid : p ∈ queryProfiles) (fit : p.count ≤ 23)
    (sets : Fin L → Finset (Fin (2^p.bits))) (below : ∀ i, (sets i).card < p.threshold)
    (cache : Digest → Option Digest) (seen : Finset Digest) (fresh : ∀ x ∉ seen, cache x = none)
    (search : Table → Search) (Q : ℕ) (budget : ∀ t, IsTotalQueryBound (search t) Q) :
    (∑ t : Table, (Pr{let g ←$ᵗ (Nonce → Digest)}[hit (search t) g
      (fun x => ∃ i, passes p fit (sets i) (refills cache x t))]).toReal) / Fintype.card Table ≤
      Q * (L/(2:ℝ)^p.security + (2*seen.card+1)/(2:ℝ)^256) := by
  classical
  let ok (x : Digest) (t : Table) := ∃ i, passes p fit (sets i) (refills cache x t)
  have h := Finset.sum_le_sum (s := (Finset.univ : Finset Table))
    (fun t _ => fixed_table (search t) Q (budget t) (fun x => ok x t))
  refine (div_le_div_of_nonneg_right h (Nat.cast_nonneg _)).trans ?_
  rw [← Finset.mul_sum, ← Finset.sum_div, ← Nat.cast_sum, sum_counts ok, mul_div_assoc,
    div_div, ← Nat.cast_mul, ← Fintype.card_prod]
  exact mul_le_mul_of_nonneg_left (candidate_refills p valid fit sets below cache seen fresh)
    (Nat.cast_nonneg _)

open AgreementQueries KoalaBear Polynomial in
/-- All seventeen direct query locations use the verifier’s bit-reversed order
when testing agreement with a polynomial fixed before the nonce search. -/
theorem direct {L : ℕ} (c : Bool) (v : Index c → Ext5) (fs : Fin L → Ext5[X])
    (below : ∀ i, (agreement c v (fs i)).card < (if c then 35109 else 17295))
    (h : RefillCache) (search : Table → Search) (Q : ℕ)
    (budget : ∀ t, IsTotalQueryBound (search t) Q) :
    (∑ t : Table, (Pr{let g ←$ᵗ (Nonce → Digest)}[hit (search t) g
      (fun x => ∃ i, consistent c v (fs i) (refills h.lookup x t))]).toReal) /
      Fintype.card Table ≤ Q * (L/(2:ℝ)^105 + (2*h.seen.card+1)/(2:ℝ)^256) := by
  have valid : profile c ∈ queryProfiles := by
    cases c <;> simp [profile, queryProfiles, VerifierMul.directLeaves]
  have bound := fixed_prefix (profile c) valid (by decide : 17 ≤ 23)
    (fun i => physical c (agreement c v (fs i)))
    (fun i => (Finset.card_map ..).trans_lt (below i)) h.lookup h.seen h.fresh search Q budget
  have security : (profile c).security = 105 := rfl
  simpa only [passes_iff, security] using bound

/-- The 16-slot Ethereum root uses the 7/96 agreement threshold. -/
def ethereumRoot : Queries :=
  ⟨24, VerifierMul.rootPowBits, VerifierMul.rootQueries, 1223339, 107⟩

theorem ethereumThreshold :
    (ethereumRoot.threshold - 1) * 96 < 7 * 2^24 ∧
    7 * 2^24 ≤ ethereumRoot.threshold * 96 := by decide

/-- Fixed-prefix final search for the 22-query root. The candidate family,
cache and prefix precede both tables. A single cache correction covers all
L candidate sets. Q counts all nonce calls, including verifier calls. -/
theorem root22 {L : ℕ} (sets : Fin L → Finset (Fin (2^24)))
    (below : ∀ i, (sets i).card < 1223339)
    (h : AgreementQueries.RefillCache) (search : Table → Search) (Q : ℕ)
    (budget : ∀ t, IsTotalQueryBound (search t) Q) :
    (∑ t : Table, (Pr{let g ←$ᵗ (Nonce → Digest)}[hit (search t) g
      (fun x => ∃ i, passes ethereumRoot (by decide) (sets i) (refills h.lookup x t))]).toReal) /
      Fintype.card Table ≤ Q * (L/(2:ℝ)^107 + (2*h.seen.card+1)/(2:ℝ)^256) :=
  fixed_prefix ethereumRoot (by simp [queryProfiles, ethereumRoot]) (by decide) sets below
    h.lookup h.seen h.fresh search Q budget

/-- Earlier 22-query search at the smaller review threshold. The candidate family,
cache and prefix precede both tables. A single cache correction covers all
L candidate sets. Q counts all nonce calls, including verifier calls. -/
theorem reviewRoot22 {L : ℕ} (sets : Fin L → Finset (Fin (2^24)))
    (below : ∀ i, (sets i).card < 1101005)
    (h : AgreementQueries.RefillCache) (search : Table → Search) (Q : ℕ)
    (budget : ∀ t, IsTotalQueryBound (search t) Q) :
    (∑ t : Table, (Pr{let g ←$ᵗ (Nonce → Digest)}[hit (search t) g
      (fun x => ∃ i, passes reviewRoot (by decide) (sets i) (refills h.lookup x t))]).toReal) /
      Fintype.card Table ≤ Q * (L/(2:ℝ)^110 + (2*h.seen.card+1)/(2:ℝ)^256) :=
  fixed_prefix reviewRoot (by simp [queryProfiles]) (by decide) sets below
    h.lookup h.seen h.fresh search Q budget

end SealStark.NonceSearch

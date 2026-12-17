module

public import SealStark.RootPrefix
public import SealStark.RootTrial

/-!
Account for marks and collisions over the same finite function space
used to charge the challenge events. RootRequestLog combines the two
bounds for an arbitrary number of roles.
-/

@[expose] public section

namespace SealStark.RootOracle
open AdaptiveKeccak KeccakLog
open SealPool.OpeningBinding
open scoped Classical
noncomputable section
set_option maxRecDepth 6144
set_option maxHeartbeats 2500000

abbrev D := KeccakSampling.Digest
abbrev unpack := AlphaPrefix.digestEquiv.symm

variable {A S : Type} [DecidableEq A]
variable (p : Strategy A S) (encode : Key A → Bytes)

/-- Repeated requests advance the strategy without adding another log entry. -/
def add (m : Memory A) (i : Key A) (x : D) (l : Log) : Log :=
  if m i = none then (encode i,unpack x)::l else l

def history : ℕ → S → Memory A → Log → (Key A → D) → Log
  | 0,_,_,l,_ => l
  | n+1,s,m,l,H =>
    let i := p.request s
    let x := H i
    history n (p.observe s x) (save m i x) (add encode m i x l) H

def issueCost (m : Memory A) (i : Key A) (x : D) (l : Log) : ℝ :=
  indicator (m i = none ∧ unpack x ∈ marks (encode i) ∪ blocked l)

omit [DecidableEq A] in
theorem issueUpper (m : Memory A) (i : Key A) (l : Log) :
    mean (fun d => issueCost encode m i d l) ≤
    (4*(l.length:ℝ)+3)/(2:ℝ)^256 := by
  let b := marks (encode i) ∪ blocked l
  have small : (marks (encode i)).card ≤ 3 := by
    unfold marks
    apply (Finset.card_insert_le ..).trans
    apply Nat.succ_le_succ
    apply (Finset.card_insert_le ..).trans
    simp
  have bound : b.card ≤ 4*l.length+3 := by
    have h := (Finset.card_union_le ..).trans (Nat.add_le_add small (KeccakLog.size l))
    exact h.trans (Nat.add_comm ..).le
  let cl := b.map AlphaPrefix.digestEquiv.toEmbedding
  have each (d : D) : issueCost encode m i d l ≤ indicator (d ∈ cl) := by
    unfold issueCost indicator
    split
    next h =>
      have mem : d ∈ cl := Finset.mem_map.mpr ⟨unpack d,h.2,AlphaPrefix.digestEquiv.apply_symm_apply d⟩
      simp [mem]
    next => split <;> norm_num
  refine (mean_mono each).trans ?_
  rw [density,Fintype.card_coe,Finset.card_map,Fintype.card_fin]
  rw [Nat.cast_pow,Nat.cast_ofNat]
  apply div_le_div_of_nonneg_right _ (by positivity)
  exact_mod_cast bound

theorem logBound [Fintype A] (n : ℕ) (s : S) (m : Memory A) (l : Log) (safe : Clean l) :
    mean (fun g => indicator (¬ Clean (history p encode n s m l (complete m g)))) ≤
      n*(4*(l.length:ℝ)+2*n+1)/(2:ℝ)^256 := by
  induction n generalizing s m l with
  | zero => simp [history,safe,indicator,mean_const]
  | succ n ih =>
    let i := p.request s
    rw [expose i]
    let rest := (n:ℝ)*(4*((l.length:ℝ)+1)+2*n+1)/(2:ℝ)^256
    have nn : 0 ≤ rest := by unfold rest; positivity
    have step (d : D) :
        mean (fun g => indicator (¬ Clean
          (history p encode (n+1) s m l (complete m (changeAt g i d))))) ≤
          issueCost encode m i d l + rest := by
      let x := (m i).getD d
      let next := save m i x
      let log := add encode m i x l
      have reduced (g : WorldOf A) :
          history p encode (n+1) s m l (complete m (changeAt g i d)) =
          history p encode n (p.observe s x) next log (complete next g) := by
        have h : complete m (changeAt g i d) i = x := by simp [complete,raw_change,x]
        change history p encode n (p.observe s (complete m (changeAt g i d) i)) _ _ _ = _
        rw [h,after]
      simp only [reduced]
      by_cases bad : m i = none ∧ unpack d ∈ marks (encode i) ∪ blocked l
      · apply mean_mono_const
        intro g
        simp only [issueCost,indicator,ite_true,bad,true_and]
        split <;> linarith
      · have ok : Clean log := by
          by_cases new : m i = none
          · have free : unpack d ∉ marks (encode i) ∪ blocked l := fun h => bad ⟨new,h⟩
            simpa [log,add,new,x,Clean,free] using safe
          · simpa [log,add,new] using safe
        have sz : log.length ≤ l.length+1 := by
          unfold log add
          split <;> simp
        simp only [issueCost,indicator,bad,ite_false,zero_add]
        apply (ih _ next log ok).trans
        unfold rest
        have sr : (log.length:ℝ) ≤ l.length+1 := by exact_mod_cast sz
        gcongr
    refine (mean_mono step).trans ?_
    rw [mean_add,mean_const]
    apply (add_le_add_left (issueUpper encode m i l) rest).trans
    unfold rest
    push_cast
    exact le_of_eq (by ring)

end
end SealStark.RootOracle

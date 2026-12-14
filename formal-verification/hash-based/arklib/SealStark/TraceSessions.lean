module

public import SealStark.TraceHistory

/-! Successive pre-opening views share one lazy oracle. An observer
can retain its state, choose the next statement and repeat queries. -/

@[expose] public section

namespace SealStark.TraceObserver

open TraceAlpha LeafCache LeafOracle KoalaBear OracleComp OracleSpec
open DigestRoute (Shared)
open SealPool.OpeningBinding
open scoped Classical ProbabilityTheory ENNReal

noncomputable section

local instance : SampleableType Digest := SampleableType.ofFintype _

variable {α : Type} {c : Bool}

private theorem labels_budget {n : ℕ} (key : Fin n → Wire) :
    IsQueryBoundP (Fin.mOfFn n fun i =>
      (liftM (MerkleSpec.query (key i)) : OracleComp MerkleSpec Digest))
      (fun q => q.length = traceBytes c) n := by
  induction n with
  | zero => simp [Fin.mOfFn]
  | succ n ih =>
    simp only [Fin.mOfFn]
    refine IsQueryBoundP.mono (n := 1 + n) ?_ (by omega)
    apply isQueryBoundP_bind (n := 1) (m := n)
    · rw [isQueryBoundP_query_iff]
      intro _; decide
    intro d _
    exact isQueryBoundP_bind (n := n) (m := 0) (ih (fun i => key i.succ)) fun _ _ =>
      isQueryBoundP_pure _ _ _

/-- Each proof uses its own independent salt vector. Sampling the tail
first lets the proof fix the coins of later proofs without publishing them. -/
def tape (c : Bool) : (n : ℕ) → ProbComp (Fin n → Salts (count c))
  | 0 => pure Fin.elim0
  | n + 1 => do
    let rest ← tape c n
    let x ← freshSalts (count c)
    return Fin.cons x rest

variable (choose : α → Request c α) (a z : ℕ)

/-- A client's public state can include a transcript and an index.
Only the requested rows have access to each fresh salt vector. -/
def realRun : (n : ℕ) → (Fin n → Salts (count c)) → α → OracleComp MerkleSpec α
  | 0, _, u => pure u
  | n + 1, xs, u => do
    let req := choose u
    let labels ← Fin.mOfFn (count c) fun i =>
      (liftM (MerkleSpec.query (keys req.row (xs 0) i)) : OracleComp MerkleSpec Digest)
    let view ← stage req.seed req.pv a labels
    let r ← TraceZeta.second z req.commit view
    let v ← req.next (view,r) labels
    realRun n (fun i => xs i.succ) v

/-- The simulator keeps the same oracle between calls and never
installs a private leaf. Its cache is internal to the experiment. -/
def idealRun : ℕ → α × MerkleSpec.QueryCache → ProbComp α
  | 0, p => pure p.1
  | n + 1, p =>
    let req := choose p.1
    reference req.seed req.pv a z req.commit p.2 req.next >>= idealRun n

def sessions (n : ℕ) (p : α × MerkleSpec.QueryCache) : ProbComp α :=
  tape c n >>= fun xs => output (realRun choose a z n xs p.1) p.2

/-- Later proofs really query their private leaves. Count all such
calls in the continuation even when the observer makes no guesses. -/
theorem realRun_budget (Q : ℕ)
    (later : ∀ u p labels,
      IsQueryBoundP ((choose u).next p labels) (fun q => q.length = traceBytes c) Q)
    (n : ℕ) (xs : Fin n → Salts (count c)) (u : α) :
    IsQueryBoundP (realRun choose a z n xs u) (fun q => q.length = traceBytes c)
      (n * (count c + Q)) := by
  induction n generalizing u with
  | zero => simp [realRun]
  | succ n ih =>
    simp only [realRun]
    refine IsQueryBoundP.mono (n := count c + (0 + (0 + (Q + n * (count c + Q))))) ?_
      (by rw [Nat.succ_mul]; omega)
    apply isQueryBoundP_bind (labels_budget _)
    intro labels _
    apply isQueryBoundP_bind (stage_budget _ _ a labels)
    intro view _
    apply isQueryBoundP_bind (second_budget (c := c) z _ view)
    intro r _
    apply isQueryBoundP_bind (later u (view,r) labels)
    exact fun v _ => ih _ v

private theorem splice (req : Request c α) (cache : MerkleSpec.QueryCache)
    (run : α → OracleComp MerkleSpec α) :
    simulated req.seed req.pv a z req.commit cache (fun p labels => req.next p labels >>= run) =
      (reference req.seed req.pv a z req.commit cache req.next >>=
        fun pair => output (run pair.1) pair.2) := by
  simp only [simulated,reference,output,simulateQ_bind,StateT.run_bind,bind_assoc]

private theorem cost_mono (k : ℕ) {Q B : ℕ} (h : Q ≤ B) :
    cost k Q ≤ cost k B := by
  apply ENNReal.div_le_div_right
  exact_mod_cast Nat.add_le_add_left (Nat.mul_le_mul_left k h) (k.choose 2)

private theorem cost_finite (k B : ℕ) : cost k B ≠ ∞ := by
  unfold cost
  apply ENNReal.div_ne_top (by finiteness)
  exact_mod_cast (show fieldSize ^ 5 ≠ 0 by decide)

/-- Replace just the first trace by simulated labels. Everything after
that trace, including all later real leaf queries, is the observer. -/
private theorem hybrid (n P Q B : ℕ) (p : α × MerkleSpec.QueryCache)
    (prior : (occupied c p.2).encard ≤ P)
    (later : ∀ u view labels,
      IsQueryBoundP ((choose u).next view labels) (fun q => q.length = traceBytes c) Q)
    (budget : P + Q + n * (count c + Q) ≤ B) :
    discreteTVDist (sessions choose a z (n+1) p)
      (reference (choose p.1).seed (choose p.1).pv a z (choose p.1).commit p.2
        (choose p.1).next >>= sessions choose a z n) ≤ (cost (count c) B).toReal := by
  let req := choose p.1
  let ref := reference req.seed req.pv a z req.commit p.2 req.next
  let tail := fun xs (out : α × MerkleSpec.QueryCache) =>
    output (realRun choose a z n xs out.1) out.2
  have swap : (ref >>= sessions choose a z n) =ᵈ
      (tape c n >>= fun xs => ref >>= tail xs) := by
    let : MeasurableSpace α := ⊤
    exact evalDistEq_iff_evalDist_eq.mpr
      (OracleComp.evalDist_bind_bind_swap ref (tape c n) (fun out xs => tail xs out))
  rw [discreteTVDist.congr_evalDistEq (EvalDistEq.refl _) swap]
  simp only [sessions,tape,bind_assoc,pure_bind]
  refine discreteTVDist.bind_bind_le_of_support _ _ _ _ fun xs _ => ?_
  have lengths (x i) : (keys req.row x i).length = traceBytes c := by
    simpa only [keys,List.length_append,SaltQueries.saltBytes,List.length_ofFn] using req.lengths x i
  have one := privacy req.seed req.pv a z req.commit p.2
    (fun view labels => req.next view labels >>= realRun choose a z n xs)
    req.row lengths P (Q + n * (count c + Q)) prior (fun view labels =>
      isQueryBoundP_bind (later p.1 view labels) fun v _ =>
        realRun_budget choose a z Q later n xs v)
  rw [splice] at one
  apply (ENNReal.ofReal_le_iff_le_toReal (cost_finite _ _)).mp
  have final := one.trans (cost_mono _ (show P + (Q + n * (count c + Q)) ≤ B by omega))
  simp only [salted,actual] at final
  simp only [realRun,Fin.cons_succ]
  exact final

-- The k*m cross term counts private leaf pairs across the two groups.
private theorem pairs (k m : ℕ) :
    (m + k).choose 2 = k.choose 2 + k * m + m.choose 2 := by
  induction k with
  | zero => simp
  | succ k ih =>
    rw [← Nat.add_assoc,Nat.choose_succ_succ' (m+k) 1,Nat.choose_succ_succ' k 1,
      Nat.choose_one_right,Nat.choose_one_right,ih,Nat.succ_mul,one_add_one_eq_two]
    omega

private theorem cost_split (n k B : ℕ) :
    cost ((n+1)*k) B = cost k (B+n*k) + cost (n*k) B := by
  have num : ((n+1)*k).choose 2 + (n+1)*k*B =
      k.choose 2 + k*(B+n*k) + ((n*k).choose 2 + n*k*B) := by
    rw [Nat.succ_mul,pairs,Nat.add_mul,Nat.mul_add]
    omega
  unfold cost
  rw [num,Nat.cast_add,ENNReal.add_div]

/-- The clients share their lazy oracle throughout. Earlier simulated
steps add only their observer calls to the occupied cache. Later real
steps add their observer calls and one leaf call per row. -/
theorem repeat_bound (n P Q B : ℕ) (p : α × MerkleSpec.QueryCache)
    (prior : (occupied c p.2).encard ≤ P)
    (later : ∀ u view labels,
      IsQueryBoundP ((choose u).next view labels) (fun q => q.length = traceBytes c) Q)
    (budget : P + n * Q ≤ B) :
    discreteTVDist (sessions choose a z n p) (idealRun choose a z n p) ≤
      (cost (n * count c) B).toReal := by
  induction n generalizing p P with
  | zero => simp [sessions,tape,realRun,idealRun,output,cost]
  | succ n ih =>
    rw [Nat.succ_mul] at budget
    have first := hybrid choose a z n P Q (B + n * count c) p prior later
      (by rw [Nat.mul_add]; omega)
    let req := choose p.1
    let ref := reference req.seed req.pv a z req.commit p.2 req.next
    let mid := ref >>= sessions choose a z n
    rw [cost_split,ENNReal.toReal_add (cost_finite _ _) (cost_finite _ _)]
    refine (discreteTVDist.triangle (sessions choose a z (n+1) p) mid
      (idealRun choose a z (n+1) p)).trans ?_
    apply add_le_add first
    change discreteTVDist (ref >>= sessions choose a z n) (ref >>= idealRun choose a z n) ≤ _
    refine discreteTVDist.bind_bind_le_of_support _ _ _ _ fun out hit => ?_
    refine ih (P + Q) out ?_ ?_
    · rw [Nat.cast_add]
      exact (reference_budget req.seed req.pv a z req.commit p.2 req.next Q (later p.1) out hit).trans
        (add_le_add_left prior _)
    · omega

/-- An adaptive prelude can choose the initial state using private
coins and earlier queries to the same lazy oracle. -/
theorem repeated (coins : QueryImpl unifSpec ProbComp) (before : OracleComp Shared α)
    (n P Q B : ℕ) (prior : IsQueryBoundP before (charged c) P)
    (later : ∀ u p labels,
      IsQueryBoundP ((choose u).next p labels) (fun q => q.length = traceBytes c) Q)
    (budget : P + n * Q ≤ B) :
    discreteTVDist (ZetaHistory.run coins before >>= sessions choose a z n)
      (ZetaHistory.run coins before >>= idealRun choose a z n) ≤ (cost (n * count c) B).toReal := by
  refine discreteTVDist.bind_bind_le_of_support _ _ _ _ fun p hit => ?_
  exact repeat_bound choose a z n P Q B p (prior_budget coins before P prior p hit) later budget

/-- Change the private rows arbitrarily, holding fixed the seed,
statement, commitment rule and adaptive observer at each public state. -/
def withRows (row : α → Rows (count c))
    (lengths : ∀ u x i, (row u x i).length + 20 = traceBytes c) (u : α) : Request c α :=
  { choose u with row := row u, lengths := lengths u }

private theorem same_ideal (row : α → Rows (count c))
    (lengths : ∀ u x i, (row u x i).length + 20 = traceBytes c) (n : ℕ) :
    idealRun (withRows choose row lengths) a z n = idealRun choose a z n := by
  induction n with
  | zero => funext p; simp only [idealRun]
  | succ n ih =>
    funext p
    simp only [idealRun,ih,withRows]

/-- Compare two private trace strategies directly using their common
simulator. The later commitment rule is supplied. There are no openings. -/
theorem change_rows (row : α → Rows (count c))
    (lengths : ∀ u x i, (row u x i).length + 20 = traceBytes c)
    (coins : QueryImpl unifSpec ProbComp) (before : OracleComp Shared α)
    (n P Q B : ℕ) (prior : IsQueryBoundP before (charged c) P)
    (later : ∀ u p labels,
      IsQueryBoundP ((choose u).next p labels) (fun q => q.length = traceBytes c) Q)
    (budget : P + n * Q ≤ B) :
    discreteTVDist (ZetaHistory.run coins before >>= sessions choose a z n)
      (ZetaHistory.run coins before >>= sessions (withRows choose row lengths) a z n) ≤
      2 * (cost (n * count c) B).toReal := by
  have left := repeated choose a z coins before n P Q B prior later budget
  have right := repeated (withRows choose row lengths) a z coins before n P Q B prior later budget
  rw [same_ideal,discreteTVDist.comm] at right
  rw [two_mul]
  exact (discreteTVDist.triangle _ _ _).trans (add_le_add left right)

/-- Up to 65,536 traces of one kind with at most 2^64 client calls
of the relevant length. The comparison here is to the simulator. -/
theorem repeated_cost (c : Bool) (n B : ℕ) (rounds : n ≤ 2^16) (cap : B ≤ 2^64) :
    (cost (n * count c) B).toReal ≤ 1 / (2 : ℝ)^(if c then 54 else 55 : ℕ) := by
  have size := Nat.mul_le_mul_right (count c) rounds
  have bound : ((n * count c).choose 2 + n * count c * B) * 2^(if c then 54 else 55 : ℕ)
      ≤ fieldSize ^ 5 := by
    refine (Nat.mul_le_mul_right _ (Nat.add_le_add (Nat.choose_le_choose 2 size)
      (Nat.mul_le_mul size cap))).trans ?_
    cases c <;> simp only [Nat.choose_two_right] <;> decide
  rw [cost,ENNReal.toReal_div,ENNReal.toReal_natCast,ENNReal.toReal_natCast,
    div_le_div_iff₀ (by positivity) (by positivity),one_mul]
  exact_mod_cast bound

end

end SealStark.TraceObserver

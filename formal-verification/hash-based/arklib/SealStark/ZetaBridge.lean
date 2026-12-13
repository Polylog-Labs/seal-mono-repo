module

public import SealStark.TraceZeta
public import SealStark.GuessDigest
public import SealStark.AdaptiveChallenge

/-! Conditional simulation of the first two direct challenges.

Both draws share one lazy byte oracle. The rule choosing the second pair
of commitments sees the trace root and the first reply (including its last
digest). The simulator samples a uniform quintic for each new address and
conditions the observed digests and refill table on that choice.

The first input must be fresh. We allow guesses of the second input
before the first draw, with no intervening queries by the commitment rule.
This comparison gives no extraction algorithm. -/

@[expose] public section

namespace SealStark.ZetaBridge

open TraceAlpha LeafCache LeafOracle OracleComp OracleSpec
open SealPool.OpeningBinding
open KoalaBear (Ext5)
open SamplerReply (D Response report)
open LazyDraw (RawCache)
open DigestExperiment (cost cost_mono)
open scoped Classical ProbabilityTheory ENNReal

noncomputable section

local instance : SampleableType Digest := SampleableType.ofFintype _
local instance : SampleableType Ext5 := SampleableType.ofFintype _

abbrev Event := Response × RawCache
abbrev Observer (β : Type) := Response → Response → RawCache → ProbComp β
abbrev Handler := FlushKey → ℕ → RawCache → ProbComp Event

/-- The simulator needs one ideal draw and a compatible transcript. The
finite conditional preimage sampler is information-theoretic. -/
def programmed : Handler := fun q extra cache => do
  let a ← ($ᵗ Ext5)
  let v ← RefillTrace.program q extra (LazyDraw.project cache) a
  return LazyDraw.view cache q.val (some a) v

def actual : Handler := fun q extra cache =>
  LazyDraw.publicResult <$> LazyDraw.lazyDraw cache (3 + extra) q.val []

/-- Report the same last digest and unused-word count to the commitment rule. -/
def readReply (x : Ext5 × D × Fin 9) : Reply :=
  ⟨KeccakChallenge.quintic.symm x.1, AlphaPrefix.digestEquiv.symm x.2.1, x.2.2.val⟩

theorem recover {fuel : ℕ} {q : Wire} {r : Reply}
    (hit : some r ∈ support (draw fuel q [])) : (report (some r)).map readReply = some r := by
  obtain ⟨left,eq,_,h⟩ := SamplerReply.report_exact hit
  simp [h,readReply,eq]

def follow (root : Digest) (commit : TraceZeta.Commit) (r : Reply) : FlushKey :=
  ZetaPrefix.initial (r.digest,commit root r)

variable {β : Type} {c : Bool}

def finish (handler : Handler) (z : ℕ) (root : Digest) (commit : TraceZeta.Commit)
    (next : Observer β) (p : Event) : ProbComp β :=
  match p.1.map readReply with
  | none => next none none p.2
  | some r => do
    let out ← handler (follow root commit r) z p.2
    next p.1 out.1 out.2

def real (seed : Seed) (k : AlphaPrefix.Key c) (a z : ℕ) (commit : TraceZeta.Commit)
    (cache : RawCache) (next : Observer β) : ProbComp β := do
  let (replies,after) ← (simulateQ MerkleSpec.randomOracle
    (TraceZeta.pair seed k (3 + a) (3 + z) commit)).run cache
  next (report replies.1) (report replies.2) after

def ideal (seed : Seed) (k : AlphaPrefix.Key c) (a z : ℕ) (commit : TraceZeta.Commit)
    (cache : RawCache) (next : Observer β) : ProbComp β :=
  programmed (AlphaPrefix.initial seed k) a cache >>= finish programmed z k.2 commit next

/-- Exposing the first response between calls leaves the experiment on
the actual byte oracle unchanged. In particular, a rejected draw with no
fuel left never starts a fresh challenge. -/
theorem staged (seed : Seed) (k : AlphaPrefix.Key c) (a z : ℕ) (commit : TraceZeta.Commit)
    (cache : RawCache) (next : Observer β) :
    real seed k a z commit cache next =
      (actual (AlphaPrefix.initial seed k) a cache >>= finish actual z k.2 commit next) := by
  simp only [real,TraceZeta.pair,actual,AlphaPrefix.initial,LazyDraw.lazyDraw,bind_map_left,
    simulateQ_bind,StateT.run_bind,bind_assoc]
  apply bind_congr_of_forall_mem_support
  rintro ⟨r,prior⟩ hit
  cases r with
  | none =>
    simp [finish, LazyDraw.publicResult, report, TraceZeta.second]
  | some r =>
    have supported := mem_support_of_mem_support_simulateQ_run _ _ _ hit
    have recorded := recover (r := r) supported
    simp only [finish,LazyDraw.publicResult,recorded,TraceZeta.second,follow,ZetaPrefix.initial,
      simulateQ_map, StateT.run_map, bind_map_left, actual, LazyDraw.lazyDraw]

theorem replace (q : FlushKey) (extra : ℕ) (cache : RawCache) (miss : cache q.val = none)
    (seen : Finset D) (outside : ∀ d ∉ seen, LazyDraw.project cache d = none)
    (next : Event → ProbComp β) :
    discreteTVDist (actual q extra cache >>= next) (programmed q extra cache >>= next) ≤
      cost seen.card := by
  simp only [actual,programmed,bind_map_left,bind_assoc,pure_bind]
  exact LazyDraw.direct q extra cache miss seen outside next

/-- With a budget of `3 + a` calls the simulated alpha draw can change its
own slot and at most `2 + a` refill slots. This includes the table
entries an observer could have sampled before the first request. -/
theorem after_alpha (seed : Seed) (k : AlphaPrefix.Key c) (a : ℕ) (cache : RawCache)
    (seen : Finset D) (outside : ∀ d ∉ seen, LazyDraw.project cache d = none)
    (out : Event) (hit : out ∈ support (programmed (AlphaPrefix.initial seed k) a cache)) :
    (∀ p : ZetaPrefix.Key, out.2 (ZetaPrefix.encode p) = cache (ZetaPrefix.encode p)) ∧
    ∃ more : Finset D, more.card ≤ seen.card + (2 + a) ∧
      ∀ d ∉ more, LazyDraw.project out.2 d = none := by
  simp only [programmed,mem_support_bind_iff,mem_support_pure_iff] at hit
  obtain ⟨x,_,v,hv,rfl⟩ := hit
  constructor
  · intro p
    have ne : ZetaPrefix.encode p ≠ AlphaPrefix.encode seed k := by
      intro eq
      have h := congrArg List.length eq
      rw [ZetaPrefix.size,AlphaPrefix.encode,key_length] at h
      split at h <;> contradiction
    exact (ite_eq_right (ZetaPrefix.separate c p).2.1).trans (ite_eq_right ne)
  · obtain ⟨_,⟨more,bound,free⟩,_⟩ := RefillTrace.consistent (AlphaPrefix.initial seed k) a
      (LazyDraw.project cache) seen outside x v hv
    refine ⟨more,bound,?_⟩
    simp only [LazyDraw.view,LazyDraw.project_restore]
    exact free

/-- A successful reply names one of the previously queried first words.
The commitment rule can choose the remaining two words after the draw. -/
def guessed (targets : Finset D) (p : Event) : Prop :=
  ∃ r, p.1.map readReply = some r ∧ AlphaPrefix.digestEquiv r.digest ∈ targets

/-- Switching continuations on an event costs at most its probability
in the common experiment. No conditioning of the simulator is needed. -/
theorem switch {α : Type} (worlds : ProbComp α) (event : α → Prop)
    (left right : α → ProbComp β) :
    discreteTVDist (worlds >>= left)
      (worlds >>= fun p => if event p then right p else left p) ≤
      (Pr{let p ← worlds}[event p]).toReal := by
  have h := discreteTVDist.ofReal_bind_bind_le_prEvent worlds left
    (fun p => if event p then right p else left p) pure event (by
      intro p
      by_cases bad : event p
      · simpa [bad] using ENNReal.ofReal_le_ofReal (discreteTVDist.le_one (left p) (right p))
      · simp [bad])
  rw [bind_pure] at h
  exact (ENNReal.ofReal_le_iff_le_toReal (ne_of_lt
    ((prEvent_le_one _).trans_lt ENNReal.one_lt_top))).mp h

def guessCost (m n fuel : ℕ) : ℝ :=
  fuel * ((m + n + fuel : ℕ) * ((2:ℝ)^256)⁻¹)

theorem prior (q : FlushKey) (a : ℕ) (cache : RawCache) (first : cache q.val = none)
    (seen targets : Finset D) (outside : ∀ d ∉ seen, LazyDraw.project cache d = none) :
    (Pr{let p ← actual q a cache}[guessed targets p]).toReal ≤
      guessCost targets.card seen.card (3 + a) := by
  rw [actual,prEvent_map]
  have h := GuessDigest.bound targets _ (3+a) cache q.val [] first seen outside le_rfl
  have same : ∀ p ∈ support (LazyDraw.lazyDraw cache (3+a) q.val []),
      guessed targets (LazyDraw.publicResult p) → GuessDigest.guessed targets p := by
    rintro ⟨r,u⟩ hit
    cases r with
    | none => simp [guessed,LazyDraw.publicResult,report]
    | some r =>
      have supported := mem_support_of_mem_support_simulateQ_run _ _ _ hit
      have recorded := recover (r := r) supported
      simp only [guessed,LazyDraw.publicResult,recorded,GuessDigest.guessed,imp_self]
  have le := (prEvent_mono_of_support _ _ _ same).trans h
  simpa only [guessCost,ENNReal.toReal_mul,ENNReal.toReal_natCast,ENNReal.toReal_inv,
    ENNReal.toReal_pow,ENNReal.toReal_ofNat] using ENNReal.toReal_mono (by finiteness) le

/-- Switch the second call on guessed inputs first. Next replace the
first call with this *same* continuation. Only then use the footprint
of the programmed first call for replacing unguessed second calls. -/
theorem compare (seed : Seed) (k : AlphaPrefix.Key c) (a z : ℕ) (commit : TraceZeta.Commit)
    (cache : RawCache) (seen targets : Finset D)
    (outside : ∀ d ∉ seen, LazyDraw.project cache d = none)
    (first : cache (AlphaPrefix.encode seed k) = none)
    (second : ∀ r, AlphaPrefix.digestEquiv r.digest ∉ targets →
      cache (follow k.2 commit r).val = none) (next : Observer β) :
    discreteTVDist (real seed k a z commit cache next) (ideal seed k a z commit cache next) ≤
      (Pr{let p ← actual (AlphaPrefix.initial seed k) a cache}[guessed targets p]).toReal +
        (cost seen.card + cost (seen.card + (2 + a))) := by
  rw [staged,ideal]
  let left := finish actual z k.2 commit next
  let right := finish programmed z k.2 commit next
  let hybrid := fun p => if guessed targets p then right p else left p
  have start := switch (actual (AlphaPrefix.initial seed k) a cache) (guessed targets) left right
  refine (discreteTVDist.triangle _ _ _).trans (add_le_add start ?_)
  have one := replace (AlphaPrefix.initial seed k) a cache first seen outside hybrid
  refine (discreteTVDist.triangle _ _ _).trans (add_le_add one ?_)
  refine discreteTVDist.bind_bind_le_of_support _ _ _ _ fun out hit => ?_
  have nonneg := DigestExperiment.cost_nonneg (seen.card + (2 + a))
  change discreteTVDist (hybrid out) (right out) ≤ _
  by_cases bad : guessed targets out
  · simpa [hybrid,bad] using nonneg
  obtain ⟨same,more,bound,free⟩ := after_alpha seed k a cache seen outside out hit
  simp only [hybrid,ite_eq_right bad,left,right,finish]
  split
  · simpa using nonneg
  · rename_i r found
    have safe : AlphaPrefix.digestEquiv r.digest ∉ targets :=
      fun h => bad ⟨r,found,h⟩
    have miss : out.2 (follow k.2 commit r).val = none :=
      (same _).trans (second r safe)
    exact (replace (follow k.2 commit r) z out.2 miss more free
      (fun p => next out.1 p.1 p.2)).trans (cost_mono bound)

/-- Two adaptive bounded draws after earlier queries. The target set can
contain just the first 32 bytes of every earlier 96-byte query. No
restriction on the number of distinct suffixes for a given first word. -/
theorem history (seed : Seed) (k : AlphaPrefix.Key c) (a z : ℕ) (commit : TraceZeta.Commit)
    (cache : RawCache) (seen targets : Finset D)
    (outside : ∀ d ∉ seen, LazyDraw.project cache d = none)
    (first : cache (AlphaPrefix.encode seed k) = none)
    (second : ∀ r, AlphaPrefix.digestEquiv r.digest ∉ targets →
      cache (follow k.2 commit r).val = none) (next : Observer β) :
    discreteTVDist (real seed k a z commit cache next) (ideal seed k a z commit cache next) ≤
      guessCost targets.card seen.card (3 + a) +
        (cost seen.card + cost (seen.card + (2 + a))) :=
  (compare seed k a z commit cache seen targets outside first second next).trans
    (add_le_add (prior (AlphaPrefix.initial seed k) a cache first seen targets outside) le_rfl)

/-- Compare two real bounded draws with two independent ideal quintics,
including arbitrary post-processing of the reports and the final cache.
The second prefix can depend on alpha. The freshness hypothesis ranges
over what the commitment rule can select, rather than all 96-byte inputs. -/
theorem bridge (seed : Seed) (k : AlphaPrefix.Key c) (a z : ℕ) (commit : TraceZeta.Commit)
    (cache : RawCache) (seen : Finset D)
    (outside : ∀ d ∉ seen, LazyDraw.project cache d = none)
    (first : cache (AlphaPrefix.encode seed k) = none)
    (second : ∀ r, cache (follow k.2 commit r).val = none) (next : Observer β) :
    discreteTVDist (real seed k a z commit cache next) (ideal seed k a z commit cache next) ≤
      cost seen.card + cost (seen.card + (2 + a)) := by
  have miss (m : ProbComp Event) : Pr{let p ← m}[guessed ∅ p] = 0 :=
    prEvent_eq_zero_of_forall_not _ _ (by simp [guessed])
  simpa [miss] using compare seed k a z commit cache seen ∅ outside first
    (fun r _ => second r) next

theorem empty (seed : Seed) (k : AlphaPrefix.Key c) (a z : ℕ) (commit : TraceZeta.Commit)
    (next : Observer β) :
    discreteTVDist (real seed k a z commit ∅ next) (ideal seed k a z commit ∅ next) ≤
      cost 0 + cost (2 + a) := by
  simpa only [Finset.card_empty, Nat.zero_add] using
    bridge seed k a z commit ∅ ∅ (fun _ _ => rfl) rfl (fun _ => rfl) next

/-- A bound on this two-draw comparison only. It excludes prior guesses
of the prefixes, other rounds, grinding, and extraction losses. -/
theorem allowance (n a : ℕ) (budget : n + (2 + a) ≤ 2^64) :
    cost n + cost (n + (2 + a)) ≤ 1/(2:ℝ)^124 := by
  refine (add_le_add (cost_mono (show n ≤ 2^64 by omega)) (cost_mono budget)).trans ?_
  norm_num [cost]

/-- Illustrative local error including prior guesses of the second input.
The first prefix must still be fresh. This is not a protocol security level. -/
theorem history_allowance (m n a : ℕ) (budget : m + n + (3 + a) ≤ 2^64) :
    guessCost m n (3 + a) + (cost n + cost (n + (2 + a))) ≤ 1/(2:ℝ)^123 := by
  have small : 3 + a ≤ 2^64 := by omega
  have extra : guessCost m n (3 + a) ≤ (2:ℝ)^64 * (2^64 * ((2:ℝ)^256)⁻¹) := by
    unfold guessCost
    gcongr <;> exact_mod_cast (by first | exact small | exact budget)
  refine (add_le_add extra (allowance n a (by omega))).trans ?_
  norm_num

end
end SealStark.ZetaBridge

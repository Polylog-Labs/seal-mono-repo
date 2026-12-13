module

public import SealStark.ZetaHistory
public import SealStark.RepeatAlpha

/-! The same-input replay session followed by the first zeta draw.
The prelude may guess refill and zeta keys. After the raw alpha lookup
the client uses private coins and replays at this one input only. -/

@[expose] public section

namespace SealStark.RepeatAlpha

open TraceAlpha LeafCache LeafOracle OracleComp OracleSpec ZetaBridge
open SealPool.OpeningBinding
open AlphaPrefix (digestEquiv)
open SamplerReply (D Response)
open LazyDraw (RawCache)
open DigestExperiment (Shared execute execute_pure execute_bind saved)
open scoped Classical ProbabilityTheory ENNReal

noncomputable section

local instance : SampleableType Digest := SampleableType.ofFintype _

variable {α β : Type}

/-- The final choice of the two commitments may depend on the raw
digest, the whole first reply, private coins and any replays. The value
of type α can retain this entire transcript. -/
abbrev Client (α : Type) := D → Response → OracleComp Local (ZetaPrefix.Roots × α)
abbrev View (α : Type) := D × Response × α × Response

def second (z : ℕ) (roots : ZetaPrefix.Roots) (first : Response) :
    OracleComp Shared Response :=
  match first.map readReply with
  | none => pure none
  | some r => ask (ZetaPrefix.initial (r.digest,roots)) z

/-- Actual byte-oracle program. It queries the encoded prefix before
asking the typed question, so the typed query always hits a used slot. -/
def session (q : FlushKey) (a z : ℕ) (client : Client α) : OracleComp Shared (View α) := do
  let d ← readRaw q
  let r ← ask q a
  let (roots,x) ← simulateQ (lower q a) (client d r)
  let s ← second z roots r
  return (d,r,x,s)

theorem session_cost (q : FlushKey) (a z : ℕ) (client : Client α) (r t : ℕ)
    (raw : ∀ d h, IsQueryBoundP (client d h) rawCall r)
    (typed : ∀ d h, IsQueryBoundP (client d h) typedCall t) :
    IsQueryBoundP (session q a z client) charged
      (1 + ((3+a) + ((r + t * (3+a)) + (3+z)))) := by
  have introCost : IsQueryBoundP (readRaw q) charged 1 := by simp [readRaw,charged]
  apply isQueryBoundP_bind introCost
  intro d _
  apply isQueryBoundP_bind (ask_cost q a)
  intro h _
  apply isQueryBoundP_bind (replay_cost q a (client d h) r t (raw d h) (typed d h))
  rintro ⟨roots,x⟩ _
  have last : IsQueryBoundP (second z roots h) charged (3+z) := by
    unfold second
    split
    · exact isQueryBoundP_pure _ _ _
    · exact ask_cost _ _
  simpa only [Nat.add_zero] using isQueryBoundP_bind last
    (fun s _ => show IsQueryBoundP (pure (d,h,x,s) : OracleComp Shared _) charged 0 from
      isQueryBoundP_pure _ _ _)

theorem repeated (q : FlushKey) (c : RawCache) (out : D × RawCache)
    (hit : out ∈ support (execute (readRaw q) c)) :
    out.2 q.val = some (digestEquiv.symm out.1) := by
  rw [execute_raw,support_map] at hit
  obtain ⟨⟨d,u⟩,old,rfl⟩ := hit
  simp only [Equiv.symm_apply_apply]
  exact QueryImpl.withCaching_run_caches _ _ _ _ old

/-- No second query follows a failed first draw. Both continuations see
the initial digest, the final cache and the client's retained state. -/
def finishWith (handler : Handler) (z : ℕ) (d : D) (r : Response) (cache : RawCache)
    (choice : ZetaPrefix.Roots × α) : ProbComp (View α × RawCache) :=
  match r.map readReply with
  | none => pure ((d,r,choice.2,none),cache)
  | some h => do
    let out ← handler (ZetaPrefix.initial (h.digest,choice.1)) z cache
    return ((d,r,choice.2,out.1),out.2)

def continueWith (handler : Handler) (q : FlushKey) (z : ℕ) (client : Client α)
    (p : Event) : ProbComp (View α × RawCache) :=
  let d := saved p.2 q.val
  simulateQ (memo d p.1) (client d p.1) >>= finishWith handler z d p.1 p.2

theorem finish_eq (z : ℕ) (d : D) (r : Response) (c : RawCache)
    (choice : ZetaPrefix.Roots × α) :
    execute (do
      let s ← second z choice.1 r
      return (d,r,choice.2,s)) c =
      finishWith actual z d r c choice := by
  rw [execute_bind]
  simp only [second,finishWith,execute_pure]
  split
  · simp [execute_pure]
  · rw [execute_ask]

theorem staged_session (q : FlushKey) (a z : ℕ) (client : Client α) (c : RawCache)
    (first : c q.val = none) :
    execute (session q a z client) c =
      (actual q a c >>= continueWith actual q z client) := by
  let next := fun (d : D) (out : Event) => execute (do
    let (roots,x) ← simulateQ (lower q a) (client d out.1)
    let s ← second z roots out.1
    return (d,out.1,x,s)) out.2
  have start : execute (session q a z client) c = probe q a c next := by
    simp only [session,execute_bind,execute_raw,bind_map_left,execute_ask,probe,next]
  rw [start,probe_eq]
  apply bind_congr_of_forall_mem_support
  intro out hit
  have stable := real_stable _ _ _ first _ hit
  simp only [next,execute_bind,replay q a out stable,bind_map_left,continueWith]
  apply bind_congr
  rintro ⟨roots,x⟩
  simpa only [execute_bind] using finish_eq z (saved out.2 q.val) out.1 out.2 (roots,x)

open DigestExperiment (cost cost_mono)

/-- The simulator samples once per new challenge, with the byte view
conditioned on its answer. All intervening replays read the stored pair. -/
def simulation (q : FlushKey) (a z : ℕ) (client : Client α) (cache : RawCache) :
    ProbComp (View α × RawCache) :=
  programmed q a cache >>= continueWith programmed q z client

variable {profile : Bool}

/-- Earlier guesses may cover any number of different suffixes. The
first 32 bytes suffice to cover them even if the client waits for a
repeated typed reply to choose the last 64 bytes. -/
theorem compare (seed : Seed) (k : AlphaPrefix.Key profile) (a z : ℕ) (client : Client α)
    (cache : RawCache) (seen targets : Finset D)
    (outside : ∀ d ∉ seen, LazyDraw.project cache d = none)
    (first : cache (AlphaPrefix.encode seed k) = none)
    (secondFree : ∀ (d : Digest) (roots : ZetaPrefix.Roots), digestEquiv d ∉ targets →
      cache (ZetaPrefix.encode (d,roots)) = none) :
    discreteTVDist (execute (session (AlphaPrefix.initial seed k) a z client) cache)
      (simulation (AlphaPrefix.initial seed k) a z client cache) ≤
      guessCost targets.card seen.card (3+a) +
        (cost seen.card + cost (seen.card + (2+a))) := by
  let q := AlphaPrefix.initial seed k
  rw [staged_session q a z client cache first, simulation]
  let left := continueWith actual q z client
  let right := continueWith programmed q z client
  let hybrid := fun p => if guessed targets p then right p else left p
  have change := (switch (actual q a cache) (guessed targets) left right).trans
    (prior q a cache first seen targets outside)
  refine (discreteTVDist.triangle _ _ _).trans (add_le_add change ?_)
  have one := replace q a cache first seen outside hybrid
  refine (discreteTVDist.triangle _ _ _).trans (add_le_add one ?_)
  refine discreteTVDist.bind_bind_le_of_support _ _ _ _ fun out hit => ?_
  have nonneg := DigestExperiment.cost_nonneg (seen.card + (2+a))
  change discreteTVDist (hybrid out) (right out) ≤ _
  by_cases bad : guessed targets out
  · simpa [hybrid,bad] using nonneg
  obtain ⟨same,more,bound,free⟩ := after_alpha seed k a cache seen outside out hit
  simp only [hybrid,ite_eq_right bad,left,right,continueWith]
  refine discreteTVDist.bind_bind_le_of_support _ _ _ _ fun choice _ => ?_
  unfold finishWith
  split
  · simpa using nonneg
  · rename_i r found
    have safe : digestEquiv r.digest ∉ targets := fun h => bad ⟨r,found,h⟩
    let key := ZetaPrefix.initial (r.digest,choice.1)
    have missing : out.2 key.val = none :=
      (same _).trans (secondFree r.digest choice.1 safe)
    exact (replace key z out.2 missing more free
      (fun p => pure ((saved out.2 q.val,out.1,choice.2,p.1),p.2))).trans (cost_mono bound)

/-- The prelude's output chooses the first address, replay policy and
the commitment rule. It can be placed immediately before the *first*
raw lookup. No freshness assumption applies to the later typed lookup. -/
structure Request (α : Type) where
  profile : Bool
  seed : Seed
  key : AlphaPrefix.Key profile
  client : Client α

def Request.input (req : Request α) : FlushKey := AlphaPrefix.initial req.seed req.key

theorem step (req : Request α) (a z : ℕ) (cache : RawCache) (Q : ℕ)
    (bound : (ZetaHistory.occupied cache).encard ≤ Q) (fresh : cache req.input.val = none) :
    discreteTVDist (execute (session req.input a z req.client) cache)
      (simulation req.input a z req.client cache) ≤ ZetaHistory.error Q a := by
  obtain ⟨seen,targets,le,away,absent⟩ := ZetaHistory.cover _ _ bound
  have short : seen.card ≤ Q := by omega
  refine (compare req.seed req.key a z req.client cache seen targets away fresh absent).trans ?_
  refine add_le_add ?_ (add_le_add (cost_mono short) (cost_mono (Nat.add_le_add_right short _)))
  unfold guessCost
  rw [Nat.add_zero]
  gcongr

/-- The prelude includes arbitrary adaptive raw queries and private
randomness. Repetitions in the session do not multiply the distance. -/
theorem adaptive (before : OracleComp Shared β) (choose : β → Request α)
    (a z Q : ℕ) (bound : IsQueryBoundP before ZetaHistory.charged Q)
    (fresh : ∀ p ∈ support (execute before ∅), p.2 (choose p.1).input.val = none) :
    discreteTVDist
      (execute (before >>= fun b => session (choose b).input a z (choose b).client) ∅)
      (execute before ∅ >>= fun p =>
        simulation (choose p.1).input a z (choose p.1).client p.2) ≤ ZetaHistory.error Q a := by
  rw [execute_bind]
  refine discreteTVDist.bind_bind_le_of_support _ _ _ _ fun p hit => ?_
  exact step _ _ _ _ Q (ZetaHistory.count unifSpec.passthrough before Q bound p hit)
    (fresh p hit)

theorem certain (q : FlushKey) (c : RawCache) :
    Pr{let p ← execute (readRaw q) c}[(p.2 q.val).isSome] = 1 := by
  apply prEvent_eq_one_of_forall_mem_support
  intro p hit
  simp [repeated q c p hit]

/-- Count the prelude, the initial raw query and typed request, all
repeated requests and the possible second challenge. Private coins do
not count as byte queries. The error estimate depends only on earlier
guesses and refill hits, not the number of replays. -/
theorem budget (before : OracleComp Shared β) (choose : β → Request α)
    (a z Q r t : ℕ) (bound : IsQueryBoundP before charged Q)
    (raw : ∀ b d h, IsQueryBoundP ((choose b).client d h) rawCall r)
    (typed : ∀ b d h, IsQueryBoundP ((choose b).client d h) typedCall t)
    (fresh : ∀ p ∈ support (execute before ∅), p.2 (choose p.1).input.val = none)
    (limit : Q + (3+a) ≤ 2^64) :
    let run := before >>= fun b => session (choose b).input a z (choose b).client
    IsQueryBoundP run charged (Q + (1+r) + (1+t)*(3+a) + (3+z)) ∧
    discreteTVDist (execute run ∅)
      (execute before ∅ >>= fun p =>
        simulation (choose p.1).input a z (choose p.1).client p.2) ≤ 1/(2:ℝ)^123 := by
  constructor
  · have rest := isQueryBoundP_bind bound
      (fun b _ => session_cost (choose b).input a z (choose b).client r t (raw b) (typed b))
    exact rest.mono (by rw [Nat.add_mul,Nat.one_mul]; omega)
  · refine (adaptive before choose a z Q ?_ fresh).trans (ZetaHistory.local_bound Q a limit)
    exact IsQueryBoundP.of_imp (by rintro (i | q) h <;> simp_all [ZetaHistory.charged,charged])
      bound

end
end SealStark.RepeatAlpha

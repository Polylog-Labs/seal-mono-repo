module

public import SealStark.LazyDraw
public import SealStark.IdealCache
public import VCVio.OracleComp.QueryTracking.RandomOracle.Commute

/-! Evaluating the real experiment with a visible intermediate state. -/

@[expose] public section

namespace SealStark.DigestExperiment

open OracleComp OracleSpec LeafCache LeafOracle
open SealPool.OpeningBinding
open scoped Classical ProbabilityTheory

noncomputable section

abbrev Cache := LazyDraw.RawCache
abbrev Shared := DigestRoute.Shared

local instance : SampleableType Digest := SampleableType.ofFintype _

def execute {α : Type} (client : OracleComp Shared α) (c : Cache) : ProbComp (α × Cache) :=
  let coins := (unifSpec.passthrough : QueryImpl unifSpec ProbComp)
  (simulateQ (coins.liftTarget (StateT Cache ProbComp) + MerkleSpec.randomOracle) client).run c

def play {α : Type} (client : OracleComp Shared α) (c : Cache) : ProbComp α :=
  Prod.fst <$> execute client c

theorem execute_pure {α : Type} (a : α) (c : Cache) :
    execute (pure a) c = pure (a,c) := by simp [execute]

theorem play_pure {α : Type} (a : α) (c : Cache) : play (pure a) c = pure a := by
  simp [play,execute_pure]

theorem execute_bind {α β : Type} (a : OracleComp Shared α)
    (f : α → OracleComp Shared β) (c : Cache) :
    execute (a >>= f) c = execute a c >>= fun p => execute (f p.1) p.2 := by
  simp [execute, StateT.run_bind]

theorem play_bind {α β : Type} (a : OracleComp Shared α)
    (f : α → OracleComp Shared β) (c : Cache) :
    play (a >>= f) c = execute a c >>= fun p => play (f p.1) p.2 := by
  simp [play,execute_bind]

theorem coins (i : unifSpec.Domain) (c : Cache) :
    execute (liftM (Shared.query (.inl i))) c =
      (fun a => (a,c)) <$> (liftM (unifSpec.query i) : ProbComp _) := by
  simp [execute, QueryImpl.liftTarget]

theorem raw (t : Wire) (c : Cache) :
    execute (liftM (Shared.query (.inr t))) c = (MerkleSpec.randomOracle t).run c := by
  simp [execute]

theorem digest_only {α : Type} (p : OracleComp MerkleSpec α) (c : Cache) :
    execute (liftComp p Shared) c = (simulateQ MerkleSpec.randomOracle p).run c := by
  induction p using OracleComp.inductionOn generalizing c with
  | pure a => simp [execute_pure]
  | query_bind t f ih =>
    rw [liftComp_bind,execute_bind]
    simp only [simulateQ_bind,simulateQ_spec_query,StateT.run_bind]
    rw [show liftComp (liftM (MerkleSpec.query t) : OracleComp MerkleSpec _) Shared =
      (liftM (Shared.query (.inr t)) : OracleComp Shared _) from rfl,raw]
    exact bind_congr fun p => ih p.1 p.2

/-- Moving an unused digest query to the end preserves the client's
output distribution. Intermediate states may differ. Private coins
can be interleaved with the public hash calls in any order. -/
theorem ignore_one {α : Type} (t : Wire) (client : OracleComp Shared α) (c : Cache) :
    ((MerkleSpec.randomOracle t).run c >>= fun p => play client p.2) =ᵈ play client c := by
  let : MeasurableSpace α := ⊤
  apply evalDistEq_iff_evalDist_eq.mpr
  induction client using OracleComp.inductionOn generalizing c with
  | pure a =>
    simp only [play_pure]
    exact OracleComp.evalDist_bind_const _ _
  | query_bind q next ih =>
    simp only [play_bind]
    cases q with
    | inl i =>
      simp only [coins,bind_map_left]
      rw [OracleComp.evalDist_bind_bind_swap]
      exact evalDist_bind_congr_of_support _ _ _ fun a _ => ih a c
    | inr x =>
      simp only [raw]
      refine (randomOracle.evalDist_run_bind_run_swap (spec₀ := MerkleSpec) t x c
        (fun _ a nextCache => play (next a) nextCache)).trans ?_
      exact evalDist_bind_congr_of_support _ _ _ fun p _ => ih p.1 p.2

theorem ignore {α β : Type} (p : OracleComp MerkleSpec β)
    (client : OracleComp Shared α) (c : Cache) :
    ((simulateQ MerkleSpec.randomOracle p).run c >>= fun out => play client out.2) =ᵈ
      play client c := by
  induction p using OracleComp.inductionOn generalizing c with
  | pure a => simp
  | query_bind t f ih =>
    simp only [simulateQ_bind,simulateQ_spec_query,StateT.run_bind,bind_assoc]
    exact EvalDistEq.trans (EvalDistEq.bind_right _ fun out => ih out.1 out.2)
      (ignore_one t client c)

open FirstAlphaBridge

local instance : SampleableType Quintic := SampleableType.ofFintype _

def lower {α : Type} (seeds : DigestRoute.Seeds) (extra : ℕ) (client : OracleComp RealAPI α) :
    OracleComp Shared α :=
  simulateQ (DigestRoute.lower seeds (3 + extra)) (client.mapLens directLens)

def real {α : Type} (seeds : DigestRoute.Seeds) (extra : ℕ)
    (client : OracleComp RealAPI α) (c : Cache) : ProbComp α :=
  play (lower seeds extra client) c

theorem experiment {α : Type} (seeds : DigestRoute.Seeds) (extra : ℕ)
    (client : OracleComp RealAPI α) :
    runReal seeds extra client = real seeds extra client ∅ := by
  simp [runReal,StateT.run'_eq,real,play,execute,lower]

variable {α : Type} (seeds : DigestRoute.Seeds) (extra : ℕ)

theorem real_pure (x : α) (c : Cache) :
    real seeds extra (pure x) c = pure x := by
  simp [real,lower,play_pure]

theorem real_step (q : RealAPI.Domain) (next : RealAPI q → OracleComp RealAPI α)
    (c : Cache) :
    real seeds extra ((liftM (RealAPI.query q) : OracleComp RealAPI _) >>= next) c =
      execute (DigestRoute.lower seeds (3 + extra) (directLens.toFunA q)) c >>= fun p =>
        real seeds extra (next (directLens.toFunB q p.1)) p.2 := by
  simp only [real,lower,mapLens_bind,mapLens_liftM_query,bind_map_left,
    simulateQ_bind,simulateQ_spec_query,play_bind]

theorem real_coins (i : unifSpec.Domain) (next : unifSpec i → OracleComp RealAPI α)
    (c : Cache) :
    real seeds extra ((liftM (RealAPI.query (.inl i)) : OracleComp RealAPI _) >>= next) c =
      (liftM (unifSpec.query i) : ProbComp _) >>= fun x => real seeds extra (next x) c := by
  rw [real_step]
  simp only [directLens,DigestRoute.lower,id_eq]
  erw [coins i c, bind_map_left]

theorem real_raw (bs : List UInt8) (next : FirstAlphaBridge.Digest → OracleComp RealAPI α)
    (c : Cache) :
    real seeds extra ((liftM (RealAPI.query (.inr (.inl bs))) : OracleComp RealAPI _) >>= next) c =
      (MerkleSpec.randomOracle (wire bs)).run c >>= fun p =>
        real seeds extra (next (AlphaPrefix.digestEquiv p.1)) p.2 := by
  rw [real_step]
  simp only [directLens,DigestRoute.lower]
  erw [raw (wire bs) c]
  rfl

def prefixInput (seeds : DigestRoute.Seeds) (k : AlphaKey) : Wire :=
  AlphaPrefix.encode (seeds false) (alphaKeyEquiv.symm k)

theorem real_typed (k : AlphaKey) (next : AlphaReply → OracleComp RealAPI α) (c : Cache) :
    real seeds extra ((liftM (RealAPI.query (.inr (.inr k))) : OracleComp RealAPI _) >>= next) c =
      LazyDraw.lazyDraw c (3 + extra) (prefixInput seeds k) [] >>= fun p =>
        real seeds extra (next (SamplerReply.report p.1)) p.2 := by
  rw [real_step]
  simp only [directLens,DigestRoute.lower,DigestRoute.first,LazyDraw.lazyDraw,prefixInput]
  erw [digest_only]
  rfl

theorem preserves {β : Type} (p : OracleComp MerkleSpec β) (c : Cache) (v : β × Cache)
    (hit : v ∈ support ((simulateQ MerkleSpec.randomOracle p).run c)) : c ≤ v.2 := by
  induction p using OracleComp.inductionOn generalizing c with
  | pure a =>
    simp only [simulateQ_pure,StateT.run_pure,mem_support_pure_iff] at hit
    subst v
    exact le_rfl
  | query_bind t f ih =>
    simp only [simulateQ_bind,simulateQ_spec_query,StateT.run_bind,mem_support_bind_iff] at hit
    obtain ⟨u,h,k⟩ := hit
    exact (QueryImpl.withCaching_cache_le _ _ _ _ h).trans (ih u.1 u.2 k)

def saved (c : Cache) (t : Wire) : FirstAlphaBridge.Digest :=
  ((c t).map AlphaPrefix.digestEquiv).getD 0

theorem saved_hit {c : Cache} {t : Wire} {d : SealPool.OpeningBinding.Digest} (h : c t = some d) :
    saved c t = AlphaPrefix.digestEquiv d := by simp [saved,h]

theorem discard_resume (t : Wire) (fuel : ℕ)
    (next : FirstAlphaBridge.Digest → OracleComp Shared α)
    (d : SealPool.OpeningBinding.Digest) (c : Cache) (old : c t = some d) :
    (LazyDraw.resume fuel [] (d,c) >>= fun out => play (next (saved out.2 t)) out.2) =ᵈ
      play (next (AlphaPrefix.digestEquiv d)) c := by
  simp only [LazyDraw.resume]
  split
  · simp [saved_hit old]
  · let : MeasurableSpace α := ⊤
    apply evalDistEq_iff_evalDist_eq.mpr
    have h := ignore (TraceAlpha.draw fuel (wire d.toList) ([] ++ TraceAlpha.words d))
      (next (AlphaPrefix.digestEquiv d)) c
    refine Eq.trans ?_ (evalDistEq_iff_evalDist_eq.mp h)
    apply evalDist_bind_congr_of_support
    intro out hit
    have le := preserves (TraceAlpha.draw fuel (wire d.toList) ([] ++ TraceAlpha.words d)) c out hit
    exact congrArg (fun a => 𝒟[play (next a) out.2]) (saved_hit (le old))

/-- A raw request may eagerly run the whole bounded sampler. The
caller observes only the first digest. Everything following that
request can still adapt to the answer, reuse refills or flip coins. -/
theorem eager (t : Wire) (fuel : ℕ)
    (next : FirstAlphaBridge.Digest → OracleComp Shared α) (c : Cache) :
    (LazyDraw.lazyDraw c (fuel+1) t [] >>= fun out => play (next (saved out.2 t)) out.2) =ᵈ
      ((MerkleSpec.randomOracle t).run c >>= fun p => play (next (AlphaPrefix.digestEquiv p.1)) p.2) := by
  let : MeasurableSpace α := ⊤
  apply evalDistEq_iff_evalDist_eq.mpr
  rw [LazyDraw.split_draw,bind_assoc]
  apply evalDist_bind_congr_of_support
  rintro ⟨d,u⟩ hit
  have old : u t = some d := QueryImpl.withCaching_run_caches _ _ _ _ hit
  exact evalDistEq_iff_evalDist_eq.mp (discard_resume t fuel next d u old)

abbrev Observation := (FirstAlphaBridge.Digest × AlphaReply) × Cache

/-- An internal observation for the proof. A client sees only one
projection. The residual cache is passed to the next call. -/
def joint (k : AlphaKey) (c : Cache) : ProbComp Observation :=
  (fun p => ((saved p.2 (prefixInput seeds k), SamplerReply.report p.1),p.2)) <$>
    LazyDraw.lazyDraw c (3 + extra) (prefixInput seeds k) []

theorem prefix_wire (k : AlphaKey) :
    wire (prefixBytes (seeds false) k) = prefixInput seeds k := by
  simp [wire,prefixBytes,prefixInput,Function.comp_def]

theorem raw_prefix (k : AlphaKey)
    (next : FirstAlphaBridge.Digest → OracleComp RealAPI α) (c : Cache) :
    real seeds extra ((liftM
      (RealAPI.query (.inr (.inl (prefixBytes (seeds false) k)))) :
        OracleComp RealAPI _) >>= next) c =ᵈ
      (joint seeds extra k c >>= fun p => real seeds extra (next p.1.1) p.2) := by
  rw [real_raw,prefix_wire,joint,bind_map_left]
  have h := eager (prefixInput seeds k) (2 + extra) (fun d => lower seeds extra (next d)) c
  rw [show 2 + extra + 1 = 3 + extra by omega] at h
  exact h.symm

theorem typed (k : AlphaKey) (next : AlphaReply → OracleComp RealAPI α) (c : Cache) :
    real seeds extra ((liftM (RealAPI.query (.inr (.inr k))) : OracleComp RealAPI _) >>= next) c =
      (joint seeds extra k c >>= fun p => real seeds extra (next p.1.2) p.2) := by
  rw [real_typed,joint,bind_map_left]

theorem replay {k : AlphaKey} {c : Cache}
    {f : Wire → SealPool.OpeningBinding.Digest}
    (ready : LazyDraw.Stored c f (3 + extra) (prefixInput seeds k) []) :
    joint seeds extra k c =
      pure ((saved c (prefixInput seeds k),
        SamplerReply.report (SamplerReply.run f (3 + extra) (prefixInput seeds k) [])),c) := by
  rw [joint,LazyDraw.replay ready,map_pure]

theorem saved_restore (k : AlphaKey) (c : Cache) (v : RefillTrace.View) :
    saved (LazyDraw.restore c (prefixInput seeds k) v) (prefixInput seeds k) = v.first := by
  have len : (prefixInput seeds k).length ≠ 32 := AlphaPrefix.not_refill _ _
  have hit : (LazyDraw.restore c (prefixInput seeds k) v) (prefixInput seeds k) =
      some (AlphaPrefix.digestEquiv.symm v.first) := by
    exact (ite_eq_right len).trans (ite_eq_left rfl)
  rw [saved_hit hit,Equiv.apply_symm_apply]

open FirstAlphaBridge.Online

abbrev IdealResult := ((Quintic × Entry) × Tables) × PublicCache

def install (k : AlphaKey) (c : Cache) (a : Entry) (t : Tables) : Cache :=
  LazyDraw.restore c (prefixInput seeds k) ⟨a.first,some a.tail,t.refills⟩

def mirror (k : AlphaKey) (c : Cache) (out : IdealResult) : Observation :=
  let (((z,a),s),_) := out
  ((a.first,some (z,a.tail)),install seeds k c a s)

def expose (q : Wire) (p : AlphaReply × Cache) : Observation := ((saved p.2 q,p.1),p.2)

theorem mirror_record (k : AlphaKey) (c : Cache) (z : Quintic) (v : RefillTrace.View)
    (s : Tables) (d : PublicCache) :
    expose (prefixInput seeds k) (LazyDraw.view c (prefixInput seeds k) (some z) v) =
      mirror seeds k c (((z,(record k z s v).1),(record k z s v).2),d.cacheQuery (.inr k) z) := by
  simp only [expose,LazyDraw.view,Option.map_some,saved_restore]
  rfl

/-- Compare the full first observation with the actual ideal query,
including the reconstructed state for any subsequent computation.
Either public projection has the same cost. -/
theorem fresh_joint {s : Tables} {d : PublicCache} {n : ℕ} (k : AlphaKey) (c : Cache)
    (hc : Agrees s d) (good : Good (seeds false) extra s n)
    (miss : s.keys k = none) (new : c (prefixInput seeds k) = none)
    (same : LazyDraw.project c = s.refills) (next : Observation → ProbComp α) :
    discreteTVDist (joint seeds extra k c >>= next)
      (evaluate (dispatch (seeds false) extra k s) d >>= fun out =>
        next (mirror seeds k c out)) ≤
    1/(2:ℝ)^126 + (2*n+1)/(2:ℝ)^256 := by
  obtain ⟨seen,le,unseen⟩ := good.bounded
  have hd := LazyDraw.direct (AlphaPrefix.initial (seeds false) (alphaKeyEquiv.symm k)) extra c new seen
    (by rw [same];exact unseen) (fun p => next (expose (prefixInput seeds k) p))
  rw [same] at hd
  rw [joint,bind_map_left,Online.fresh hc _ _ _ miss]
  simp only [bind_assoc,bind_map_left]
  change discreteTVDist _
    (($ᵗ Quintic) >>= fun z =>
      RefillTrace.program (AlphaPrefix.initial (seeds false) (alphaKeyEquiv.symm k)) extra s.refills z >>= fun v =>
        next (mirror seeds k c
          (((z,(record k z s v).1),(record k z s v).2),d.cacheQuery (.inr k) z))) ≤ _
  simp only [← mirror_record]
  refine hd.trans (add_le_add le_rfl (div_le_div_of_nonneg_right ?_ (by positivity)))
  exact add_le_add (mul_le_mul_of_nonneg_left (Nat.cast_le.mpr le) (by norm_num)) le_rfl

theorem installed_first (k : AlphaKey) (c : Cache) (a : Entry) (t : Tables) :
    install seeds k c a t (prefixInput seeds k) = some (AlphaPrefix.digestEquiv.symm a.first) := by
  have len : (prefixInput seeds k).length ≠ 32 := AlphaPrefix.not_refill _ _
  exact (ite_eq_right len).trans (ite_eq_left rfl)

theorem installed_other (k : AlphaKey) (c : Cache) (a : Entry) (t : Tables) (q : Wire)
    (len : q.length ≠ 32) (diff : q ≠ prefixInput seeds k) :
    install seeds k c a t q = c q :=
  (ite_eq_right len).trans (ite_eq_right diff)

theorem installed_short (k : AlphaKey) (c : Cache) (a : Entry) (t : Tables) (q : Wire)
    (len : q.length = 32) :
    install seeds k c a t q = (t.refills (RefillTrace.index q)).map AlphaPrefix.digestEquiv.symm :=
  LazyDraw.restore_short c (prefixInput seeds k) ⟨a.first,some a.tail,t.refills⟩ q len

theorem installed_project (k : AlphaKey) (c : Cache) (a : Entry) (t : Tables) :
    LazyDraw.project (install seeds k c a t) = t.refills :=
  LazyDraw.project_restore c (prefixInput seeds k) ⟨a.first,some a.tail,t.refills⟩

theorem unchanged {s : Tables} (k : AlphaKey) (c : Cache) (a : Entry)
    (old : c (prefixInput seeds k) = some (AlphaPrefix.digestEquiv.symm a.first))
    (same : LazyDraw.project c = s.refills) : install seeds k c a s = c := by
  apply QueryCache.ext
  intro x
  by_cases len : x.length = 32
  · rw [installed_short _ _ _ _ _ _ len,← same,LazyDraw.project_at _ x len]
    simp [Function.comp_def]
  by_cases eq : x = prefixInput seeds k
  · subst x
    rw [installed_first,old]
  exact installed_other _ _ _ _ _ _ len eq

/-- A stored trace justifies the comparison at a hit. There is no
additional distance and neither side draws another digest. -/
theorem cached_joint {s : Tables} {d : PublicCache} {a : Entry}
    {f : Wire → SealPool.OpeningBinding.Digest} (k : AlphaKey) (c : Cache)
    (hc : Agrees s d) (hit : s.keys k = some a)
    (old : c (prefixInput seeds k) = some (AlphaPrefix.digestEquiv.symm a.first))
    (same : LazyDraw.project c = s.refills)
    (ready : LazyDraw.Stored c f (3 + extra) (prefixInput seeds k) [])
    (output : SamplerReply.report (SamplerReply.run f (3 + extra) (prefixInput seeds k) []) =
      some (a.value,a.tail)) :
    joint seeds extra k c = mirror seeds k c <$>
      evaluate (dispatch (seeds false) extra k s) d := by
  rw [replay seeds extra ready,output,saved_hit old,Equiv.apply_symm_apply,
    Online.cached hc _ _ k a hit,map_pure]
  simp only [mirror,unchanged seeds k c a old same]

end
end SealStark.DigestExperiment

module

public import SealStark.DigestExperiment

/-! Relate the full digest cache to the tables used by the ideal simulator. -/

@[expose] public section

namespace SealStark.DigestExperiment

open OracleComp OracleSpec LeafCache LeafOracle
open FirstAlphaBridge FirstAlphaBridge.Online
open scoped Classical ProbabilityTheory

noncomputable section

variable {seeds : DigestRoute.Seeds} {extra n : ℕ} {s : Tables} {c : Cache} {d : PublicCache}

open AlphaPrefix (digestEquiv)

def Ready (seeds : DigestRoute.Seeds) (extra : ℕ) (c : Cache) (k : AlphaKey) (a : Entry) :=
  ∃ f, LazyDraw.Stored c f (3 + extra) (prefixInput seeds k) [] ∧
    SamplerReply.report (SamplerReply.run f (3 + extra) (prefixInput seeds k) []) =
      some (a.value,a.tail)

theorem Ready.mono {k : AlphaKey} {a : Entry} {u : Cache}
    (h : Ready seeds extra c k a) (more : LazyDraw.Extends c u) :
    Ready seeds extra u k a := by
  obtain ⟨f,seen,result⟩ := h
  exact ⟨f,seen.mono more,result⟩

/-- The simulator can reserve a refill without querying the public hash oracle.
A missing reservation rules out an earlier forwarded answer at that input.
Every recorded prefix also has its entire consumed trace in the raw cache. -/
structure Related (seeds : DigestRoute.Seeds) (extra : ℕ)
    (c : Cache) (s : Tables) (d : PublicCache) : Prop where
  agree : Agrees s d
  refills : LazyDraw.project c = s.refills
  keys : ∀ k, c (prefixInput seeds k) = (s.keys k).map (fun a => digestEquiv.symm a.first)
  other : ∀ bs, prefixKey (seeds false) bs = none → bs.length ≠ 32 →
    d (.inl bs) = (c (wire bs)).map digestEquiv
  missing : ∀ bs, bs.length = 32 → s.refills (RefillTrace.index (wire bs)) = none →
    d (.inl bs) = none
  replay : ∀ k a, s.keys k = some a → Ready seeds extra c k a

theorem empty_related (seeds : DigestRoute.Seeds) (extra : ℕ) :
    Related seeds extra ∅ empty ∅ := by
  exact ⟨agrees_empty,rfl,fun _ => rfl,fun _ _ _ => rfl,fun _ _ _ => rfl,
    fun _ _ h => by cases h⟩

theorem wire_injective : Function.Injective wire := by
  have inv : Function.LeftInverse (fun w : Wire => w.map UInt8.ofFin) wire := by
    intro bs
    simp [wire,Function.comp_def]
  exact inv.injective

theorem separate {bs : List UInt8} (h : prefixKey (seeds false) bs = none)
    (k : AlphaKey) : wire bs ≠ prefixInput seeds k := by
  rw [← prefix_wire]
  intro eq
  have h' := (recognizes _ _ k).mpr (wire_injective eq.symm)
  rw [h] at h'
  contradiction

theorem prefix_injective (seeds : DigestRoute.Seeds) :
    Function.Injective (prefixInput seeds) := by
  intro j k h
  exact alphaKeyEquiv.symm.injective (AlphaPrefix.encode_injective _ h)

theorem write_grows (q : Wire) (x : SealPool.OpeningBinding.Digest)
    (miss : c q = none) : LazyDraw.Extends c (c.cacheQuery q x) := by
  intro u y old
  have ne : u ≠ q := by rintro rfl; simp [miss] at old
  exact (QueryCache.cacheQuery_of_ne _ _ ne).trans old

def reserveRaw (s : Tables) (bs : List UInt8) (y : Digest) : Tables :=
  if bs.length = 32 then
    {s with refills := Function.update s.refills (RefillTrace.index (wire bs)) (some y)}
  else s

theorem reserve_keys (s : Tables) (bs : List UInt8) (y : Digest) :
    (reserveRaw s bs y).keys = s.keys := by unfold reserveRaw; split <;> rfl

theorem Related.forward (h : Related seeds extra c s d) (bs : List UInt8)
    (away : prefixKey (seeds false) bs = none) (miss : c (wire bs) = none)
    (x : SealPool.OpeningBinding.Digest) :
    Related seeds extra (c.cacheQuery (wire bs) x) (reserveRaw s bs (digestEquiv x))
      (d.cacheQuery (.inl bs) (digestEquiv x)) := by
  constructor
  · intro k
    rw [reserve_keys]
    exact h.agree.raw bs (digestEquiv x) k
  · unfold reserveRaw
    split
    next len =>
      rw [LazyDraw.project_update c _ (by simpa [wire] using len),h.refills]
    next len =>
      rw [LazyDraw.project_prefix c _ (by simpa [wire] using len),h.refills]
  · intro k
    rw [QueryCache.cacheQuery_of_ne _ _ (separate away k).symm,reserve_keys,h.keys k]
  · intro us apart len
    by_cases same : us = bs
    · subst us
      simp
    have diff : (Sum.inl us : IdealPublic.Domain) ≠ .inl bs := by simp [same]
    rw [QueryCache.cacheQuery_of_ne _ _ diff,
      QueryCache.cacheQuery_of_ne _ _ (wire_injective.ne same),h.other us apart len]
  · intro us len free
    have ne : us ≠ bs := by
      rintro rfl
      simp [reserveRaw,len] at free
    have diff : (Sum.inl us : IdealPublic.Domain) ≠ .inl bs := by simp [ne]
    rw [QueryCache.cacheQuery_of_ne _ _ diff]
    apply h.missing us len
    unfold reserveRaw at free
    split at free
    next len' =>
      have neq : RefillTrace.index (wire us) ≠ RefillTrace.index (wire bs) := by
        intro eq
        have eq' := congrArg LazyDraw.refill eq
        rw [LazyDraw.refill_index _ (by simpa [wire] using len),
          LazyDraw.refill_index _ (by simpa [wire] using len')] at eq'
        exact ne (wire_injective eq')
      simpa only [Function.update_of_ne neq] using free
    next => exact free
  · intro k a hit
    rw [reserve_keys] at hit
    exact (h.replay _ _ hit).mono (write_grows _ x miss)

theorem Related.short (h : Related seeds extra c s d) (bs : List UInt8)
    (len : bs.length = 32) :
    s.refills (RefillTrace.index (wire bs)) = (c (wire bs)).map digestEquiv := by
  rw [← h.refills, LazyDraw.project_at _ _ (by simpa [wire] using len)]

theorem Related.unseen (h : Related seeds extra c s d) (bs : List UInt8)
    (away : prefixKey (seeds false) bs = none) (miss : c (wire bs) = none) :
    d (.inl bs) = none := by
  by_cases len : bs.length = 32
  · apply h.missing bs len
    rw [h.short bs len,miss]
    rfl
  rw [h.other bs away len,miss]
  rfl

/-- The support of the conditional sampler supplies a full table witness.
Only entries read by the sampler are needed to replay this particular call. -/
theorem Related.recorded (h : Related seeds extra c s d) (k : AlphaKey)
    (z : Quintic) (v : RefillTrace.View) (miss : s.keys k = none)
    (out : v ∈ support (RefillTrace.program (AlphaPrefix.initial (seeds false) (alphaKeyEquiv.symm k)) extra
      s.refills z)) :
    let (a,t) := record k z s v
    let next := install seeds k c a t
    LazyDraw.Extends c next ∧ Ready seeds extra next k a := by
  rw [RefillTrace.program,support_map] at out
  obtain ⟨u,hu,rfl⟩ := out
  obtain ⟨w,final,left,rfl,hit⟩ := ChallengeView.consistent (AlphaPrefix.initial (seeds false) (alphaKeyEquiv.symm k)) extra s.refills z hu
  dsimp only [AlphaPrefix.initial] at hit
  let q := prefixInput seeds k
  let view := RefillTrace.publish s.refills w (3 + extra) q
  have tail : view.tail = some (final,left) := by
    simp only [view,q,prefixInput,RefillTrace.publish,hit,Option.map_some]
  have fresh : c q = none := by rw [show q = prefixInput seeds k from rfl,h.keys,miss]; rfl
  have exactTrace :
      install seeds k c (record k z s view).1 (record k z s view).2 =
        (LazyDraw.result c (LazyDraw.complete c w) (3 + extra) q []).2 := by
    change LazyDraw.restore c q ⟨view.first,some (view.tail.getD (0,0)),view.cache⟩ = _
    rw [tail,Option.getD_some,← tail]
    change LazyDraw.restore c q (RefillTrace.publish s.refills w (3 + extra) q) = _
    rw [← h.refills,show 3 + extra = (2 + extra) + 1 by omega]
    exact LazyDraw.restored _ _ _ _ (AlphaPrefix.not_refill _ _)
  change LazyDraw.Extends c (install seeds k c (record k z s view).1 (record k z s view).2) ∧
    Ready seeds extra (install seeds k c (record k z s view).1 (record k z s view).2)
      k (record k z s view).1
  rw [exactTrace]
  refine ⟨LazyDraw.grows _ _ _ _ fresh, LazyDraw.complete c w,
    LazyDraw.stored _ _ _ _ _, ?_⟩
  simp only [LazyDraw.complete,h.refills,record,tail,Option.getD_some,prefixInput]
  exact hit

theorem Related.new_key (h : Related seeds extra c s d)
    (good : Good (seeds false) extra s n) (k : AlphaKey)
    (z : Quintic) (v : RefillTrace.View) (miss : s.keys k = none)
    (out : v ∈ support (RefillTrace.program (AlphaPrefix.initial (seeds false) (alphaKeyEquiv.symm k)) extra
      s.refills z)) :
    let (a,t) := record k z s v
    Related seeds extra (install seeds k c a t) t (d.cacheQuery (.inr k) z) ∧
      Good (seeds false) extra t (n + (2 + extra)) := by
  have mem : record k z s v ∈ support (lookup (seeds false) extra k z s) := by
    rw [lookup,miss,support_map]
    refine ⟨v,?_,rfl⟩
    rw [mem_support_liftComp_iff]
    exact out
  obtain ⟨growth,next,_,_⟩ := fresh_lookup good k z miss (record k z s v).1 mem
  obtain ⟨more,ready⟩ := h.recorded k z v miss out
  refine ⟨⟨h.agree.install k z v,installed_project _ _ _ _ _,?_,?_,?_,?_⟩,next⟩
  · intro j
    by_cases eq : j = k
    · subst j
      rw [installed_first]
      simp
    rw [installed_other _ _ _ _ _ (prefixInput seeds j) (AlphaPrefix.not_refill _ _) ((prefix_injective seeds).ne eq),
      h.keys j]
    simp [eq]
  · intro bs away len
    rw [QueryCache.cacheQuery_of_ne _ _ (by simp),
      installed_other _ _ _ _ _ _ (by simpa [wire] using len) (separate away k)]
    exact h.other bs away len
  · intro bs len no
    rw [QueryCache.cacheQuery_of_ne _ _ (by simp)]
    apply h.missing bs len
    cases prev : s.refills (RefillTrace.index (wire bs)) with
    | none => rfl
    | some x =>
      have p := growth.refills _ _ prev
      rw [no] at p
      contradiction
  · intro j a old
    by_cases eq : j = k
    · subst j
      simp only [Function.update_self,Option.some.injEq] at old
      subst a
      exact ready
    simp only [Function.update_of_ne eq] at old
    exact (h.replay j a old).mono more

/-- Both projections of the ideal dispatch lead to the same related state.
A repeated request reads the old entry without allocating another trace. -/
theorem Related.dispatch_step (h : Related seeds extra c s d)
    (good : Good (seeds false) extra s n) (k : AlphaKey) (out : IdealResult)
    (hit : out ∈ support (evaluate (dispatch (seeds false) extra k s) d)) :
    Related seeds extra (mirror seeds k c out).2 out.1.2 out.2 ∧
      Good (seeds false) extra out.1.2 (n + (2 + extra)) := by
  cases prior : s.keys k with
  | some a =>
    rw [Online.cached h.agree _ _ k a prior,mem_support_pure_iff] at hit
    subst out
    have present := h.keys k
    rw [prior,Option.map_some] at present
    simp only [mirror,unchanged seeds k c a present h.refills]
    exact ⟨h,good.mono (by omega)⟩
  | none =>
    rw [Online.fresh h.agree _ _ k prior,mem_support_bind_iff] at hit
    obtain ⟨z,_,p⟩ := hit
    rw [support_map] at p
    obtain ⟨v,hv,rfl⟩ := p
    exact h.new_key good k z v prior hv

end
end SealStark.DigestExperiment

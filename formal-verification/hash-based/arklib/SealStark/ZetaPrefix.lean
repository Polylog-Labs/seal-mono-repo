module

public import SealStark.DigestRoute

/-! The second direct draw starts with the last digest of the first draw,
then absorbs the quotient and randomizer commitments. The raw oracle sees
these three words. It does not see the full path to the previous draw. -/

@[expose] public section

namespace SealStark.ZetaPrefix

open TraceAlpha LeafCache LeafOracle OracleComp OracleSpec
open SealPool.OpeningBinding

abbrev Roots := Digest × Digest
abbrev Key := Digest × Roots

/-- The first word may come from a refill. The next two are the 64 bytes
at proof offsets [32,96), in calldata order, with no field conversion. -/
def encode (k : Key) : Wire :=
  wire k.1.toList ++ (wire k.2.1.toList ++ wire k.2.2.toList)

theorem size (k : Key) : (encode k).length = 96 := by simp [encode, wire]

def initial (k : Key) : FlushKey := ⟨encode k, by rw [size]; decide⟩

def head32 (q : Wire) (h : 32 ≤ q.length) : Digest :=
  ⟨((q.take 32).map UInt8.ofFin).toArray, by simp [Nat.min_eq_left h]⟩

private theorem read_head (d : Digest) (q : Wire) (h) :
    head32 (wire d.toList ++ q) h = d := by
  simp [head32, wire, Function.comp_def]
  change d.toArray.toList.toArray = d.toArray
  simp

private theorem read_back (q : Wire) (h : 32 ≤ q.length) :
    wire (head32 q h).toList = q.take 32 := by
  simp [wire, head32, Function.comp_def]

def split (q : Wire) (h : q.length = 96) : Key :=
  (head32 q (by omega), head32 (q.drop 32) (by simp [h]),
    head32 (q.drop 64) (by simp [h]))

def decode (q : Wire) : Option Key :=
  if h : q.length = 96 then some (split q h) else none

private theorem split_encode (k : Key) (h) : split (encode k) h = k := by
  have skip (d : Digest) (q : Wire) : (wire d.toList ++ q).drop 32 = q := by
    simp [wire]
  have final (d : Digest) (hn) : head32 (wire d.toList) hn = d := by
    simpa using read_head d [] (by simp [wire])
  simp only [split, encode, read_head, show 64 = 32 + 32 from rfl, ← List.drop_drop,
    skip, final]

theorem decode_iff (q : Wire) (k : Key) :
    decode q = some k ↔ encode k = q := by
  constructor
  · intro ok
    unfold decode at ok
    split at ok
    · rename_i len
      cases Option.some.inj ok
      simp only [encode, split, read_back]
      have last : (q.drop 64).take 32 = q.drop 64 := by
        apply List.take_of_length_le
        simp [len]
      rw [last, show 64 = 32 + 32 from rfl, ← List.drop_drop, List.take_append_drop,
        List.take_append_drop]
    · contradiction
  · rintro rfl
    simp [decode, size, split_encode]

theorem encode_injective : Function.Injective encode := by
  intro k k' e
  exact Option.some.inj (((decode_iff _ k).2 e).symm.trans ((decode_iff _ k').2 rfl))

/-- A typed path records more than the deployed raw key. Two paths use
the same first zeta address precisely under this joint equality. -/
theorem alias_iff {I : Type} (last : I → Digest) (i j : I) (a b : Roots) :
    encode (last i, a) = encode (last j, b) ↔ last i = last j ∧ a = b := by
  rw [encode_injective.eq_iff, Prod.mk.injEq]

theorem separate (c : Bool) (k : Key) :
    (encode k).length ∉ sizes c ∧ (encode k).length ≠ 32 ∧ (encode k).length ≠ 64 := by
  rw [size]
  cases c <;> decide

theorem slot (seeds : DigestRoute.Seeds) (k : Key) :
    DigestRoute.slot seeds (encode k) = .inr (encode k) := by
  have miss (c : Bool) : AlphaPrefix.decode c (seeds c) (encode k) = none :=
    AlphaPrefix.off_size c _ _ (by rw [size]; cases c <;> decide)
  simp [DigestRoute.slot, miss]

/-- The index can include the public statement and all first-round
commitments. Restrict it to histories that actually reach zeta. -/
def address {I : Type} (last : I → Digest) (k : I × Roots) : Wire :=
  encode (last k.1, k.2)

theorem address_injective_iff {I : Type} (last : I → Digest) :
    Function.Injective (address last) ↔ Function.Injective last := by
  constructor
  · intro unique i j same
    let roots : Roots := (last i, last i)
    have e := unique (a₁ := (i, roots)) (a₂ := (j, roots))
      ((alias_iff last i j roots roots).2 ⟨same,rfl⟩)
    exact congrArg Prod.fst e
  · intro unique a b same
    have h := (alias_iff last a.1 b.1 a.2 b.2).mp same
    exact Prod.ext (unique h.1) h.2

abbrev Spec (I : Type) := (I × Roots) →ₒ Digest

noncomputable local instance : SampleableType Digest := SampleableType.ofFintype _

def project {I : Type} (last : I → Digest) (cache : MerkleSpec.QueryCache) :
    (Spec I).QueryCache :=
  QueryCache.ofFn (fun k => cache (address last k))

section

variable {I : Type} [DecidableEq I] {last : I → Digest}

/-- On distinct predecessor digests, a raw write updates exactly one
typed entry. No assumption is needed about the old cache. -/
theorem project_update (inj : Function.Injective last) (cache : MerkleSpec.QueryCache)
    (k : I × Roots) (d : Digest) :
    project last (cache.cacheQuery (address last k) d) =
      (project last cache).cacheQuery k d := by
  apply QueryCache.ext
  intro other
  by_cases h : other = k
  · subst other
    simp [project]
  · rw [QueryCache.cacheQuery_of_ne _ _ h]
    change (cache.cacheQuery (address last k) d) (address last other) = _
    rw [QueryCache.cacheQuery_of_ne _ _ (((address_injective_iff last).2 inj).ne h)]
    rfl

/-- Conversely, if arbitrary single-entry writes commute with projection,
distinct histories must have distinct final digests. -/
theorem updates_iff (last : I → Digest) :
    (∀ (cache : MerkleSpec.QueryCache) (k : I × Roots) (d : Digest),
      project last (cache.cacheQuery (address last k) d) =
        (project last cache).cacheQuery k d) ↔ Function.Injective last := by
  refine ⟨?_, fun h => project_update h⟩
  intro updates
  apply (address_injective_iff last).mp
  intro i j same
  by_contra ne
  let empty : MerkleSpec.QueryCache := QueryCache.ofFn (fun _ => none)
  have h := congrArg (fun t : (Spec I).QueryCache => t i) (updates empty j (last i.1))
  simp only [QueryCache.cacheQuery_of_ne _ _ ne] at h
  change (empty.cacheQuery (address last j) (last i.1)) (address last i) = none at h
  change address last i = address last j at same
  rw [same] at h
  simp at h

/-- At the first zeta flush the byte and typed digest oracles agree on
the result and the whole projected cache, including anticipated reads. -/
theorem projected_query (inj : Function.Injective last) (cache : MerkleSpec.QueryCache)
    (k : I × Roots) :
    (do let (d,after) ← (MerkleSpec.randomOracle (address last k)).run cache
        pure (d,project last after)) =
      ((Spec I).randomOracle k).run (project last cache) := by
  rw [randomOracle.run_eq, randomOracle.run_eq]
  have lookup : project last cache k = cache (address last k) := rfl
  rw [lookup]
  cases h : cache (address last k) with
  | some d => simp
  | none => simp [project_update inj]

end

/-- The sampler may reject words and ask for another digest. Its refill
addresses are 32 bytes, outside the 96-byte zeta space. -/
theorem project_off_size {I : Type} (last : I → Digest) (cache : MerkleSpec.QueryCache)
    (q : Wire) (away : q.length ≠ 96) (d : Digest) :
    project last (cache.cacheQuery q d) = project last cache := by
  apply QueryCache.ext
  intro k
  have ne : address last k ≠ q := fun h => away (h ▸ size (last k.1,k.2))
  change (cache.cacheQuery q d) (address last k) = _
  rw [QueryCache.cacheQuery_of_ne _ _ ne]
  rfl

end SealStark.ZetaPrefix

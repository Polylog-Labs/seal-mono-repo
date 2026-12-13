module

public import SealStark.TraceAlpha
public import VCVio.OracleComp.QueryTracking.QueryBound.Basic

/-! Recognize the first challenge key in arbitrary raw oracle traffic.
The typed cache here still holds a digest. Replacing it with an independent
ideal quintic requires a separate simulation of that digest and refills. -/

@[expose] public section

namespace SealStark.AlphaPrefix

open TraceAlpha LeafCache LeafOracle CalldataField OracleComp OracleSpec
open SealPool.OpeningBinding

abbrev Key (c : Bool) := (Fin (publicCount c) → FieldWord) × Digest
abbrev KeySpec (c : Bool) := Key c →ₒ Digest

/-- The query key used by the direct transaction probe carries the
commitment as a big-endian EVM word. Index zero in the packing equivalence
is the least significant byte. -/
def digestEquiv : Digest ≃ KeccakSampling.Digest :=
  let digits : Digest ≃ (Fin 32 → Fin 256) := {
    toFun := fun d i => (d.get i.rev).toFin
    invFun := fun f => Vector.ofFn fun i => UInt8.ofFin (f i.rev)
    left_inv := by
      intro d
      apply Vector.ext
      intro i hi
      simp only [Vector.getElem_ofFn, Fin.rev_rev, UInt8.ofFin_toFin]
      rfl
    right_inv := by
      intro f
      funext i
      have get (j : Fin 32) :
          (Vector.ofFn (fun n : Fin 32 => UInt8.ofFin (f n.rev))).get j = UInt8.ofFin (f j.rev) :=
        Vector.getElem_ofFn j.isLt
      simp only [get, Fin.rev_rev, UInt8.toFin_ofFin] }
  digits.trans (finFunctionFinEquiv.trans (finCongr (by decide)))

theorem words_agree (d : Digest) :
    words d = List.ofFn (KeccakSampling.digestWords (digestEquiv d)) := rfl

def wordKey (c : Bool) :
    Key c ≃ ((Fin (publicCount c) → FieldWord) × KeccakSampling.Digest) :=
  Equiv.prodCongr (Equiv.refl _) digestEquiv

def encode {c : Bool} (seed : Seed) (key : Key c) : Wire :=
  firstKey seed key.1 key.2

theorem not_refill {c : Bool} (seed : Seed) (key : Key c) : (encode seed key).length ≠ 32 := by
  rw [encode, key_length]
  split <;> decide

def initial {c : Bool} (seed : Seed) (key : Key c) : FlushKey :=
  ⟨encode seed key, not_refill seed key⟩

def unpackKey (c : Bool) (q : Wire) : Key c :=
  let pv := fun i : Fin (publicCount c) =>
    let packed : Fin (256^4) := finFunctionFinEquiv fun j : Fin 4 =>
      q[300+4*i.val+j.val]?.getD 0
    fromMonty packed.val
  let root : Digest := Vector.ofFn fun i : Fin 32 => UInt8.ofFin (q[268+i.val]?.getD 0)
  (pv,root)

/-- Require the exact profile length and byte-for-byte re-encoding. In
particular the modular reduction in fromMonty cannot create an alias. -/
def decode (c : Bool) (seed : Seed) (q : Wire) : Option (Key c) := do
  guard (q.length = if c then 672 else 604)
  let k := unpackKey c q
  guard (encode seed k = q)
  return k

private theorem read_encode {c : Bool} (seed : Seed) (k : Key c) :
    unpackKey c (encode seed k) = k := by
  apply Prod.ext
  · funext i
    exact public_word seed k.1 k.2 i
  · apply Vector.ext
    intro n hn
    change (Vector.ofFn (fun i : Fin 32 =>
      UInt8.ofFin ((firstKey seed k.1 k.2)[268+i.val]?.getD 0)))[n] = k.2[n]
    rw [Vector.getElem_ofFn]
    have h := root_at seed k.1 k.2 ⟨n,hn⟩
    simp only at h
    rw [h]
    rfl

theorem encode_injective {c : Bool} (seed : Seed) :
    Function.Injective (encode (c := c) seed) :=
  Function.LeftInverse.injective (read_encode seed)

theorem decode_iff {c : Bool} (seed : Seed) (q : Wire) (k : Key c) :
    decode c seed q = some k ↔ encode seed k = q := by
  have size (x : Key c) : (encode seed x).length = if c then 672 else 604 :=
    key_length seed x.1 x.2
  constructor
  · intro h
    by_cases len : q.length = if c then 672 else 604
    · by_cases canon : encode seed (unpackKey c q) = q
      · have same : unpackKey c q = k := by simpa [decode,len,canon] using h
        exact same ▸ canon
      · simp [decode,len,canon] at h
    · simp [decode,len] at h
  · rintro rfl
    simp [decode,size,read_encode]

theorem off_size (c : Bool) (seed : Seed) (q : Wire)
    (len : q.length ≠ if c then 672 else 604) : decode c seed q = none := by
  simp [decode,len]

/-- Refills, internal nodes and every salted direct leaf in either profile
are outside both typed prefix domains. -/
theorem not_merkle_or_refill (c other : Bool) (seed : Seed) (q : Wire)
    (len : q.length = 32 ∨ q.length = 64 ∨ q.length ∈ sizes other) :
    decode c seed q = none := by
  apply off_size
  intro e
  rw [e] at len
  cases c <;> cases other <;> revert len <;> decide

theorem different_profile {c : Bool} (a b : Seed) (k : Key c) :
    decode (!c) b (encode a k) = none := by
  apply off_size
  rw [encode, key_length]
  cases c <;> decide

noncomputable local instance : SampleableType Digest := SampleableType.ofFintype _

/-- Use all prior answers at recognized addresses, including raw queries
made before a typed challenge was requested. -/
def project (c : Bool) (seed : Seed) (cache : MerkleSpec.QueryCache) :
    (KeySpec c).QueryCache :=
  QueryCache.ofFn (fun key => cache (encode seed key))

theorem project_update {c : Bool} (seed : Seed) (cache : MerkleSpec.QueryCache)
    (k : Key c) (d : Digest) :
    project c seed (cache.cacheQuery (encode seed k) d) =
      (project c seed cache).cacheQuery k d := by
  apply QueryCache.ext
  intro other
  by_cases h : other = k
  · subst other
    simp [project]
  · rw [QueryCache.cacheQuery_of_ne _ _ h]
    change (cache.cacheQuery (encode seed k) d) (encode seed other) = _
    rw [QueryCache.cacheQuery_of_ne _ _ ((encode_injective seed).ne h)]
    rfl

theorem project_other (c : Bool) (seed : Seed) (cache : MerkleSpec.QueryCache)
    (q : Wire) (miss : decode c seed q = none) (d : Digest) :
    project c seed (cache.cacheQuery q d) = project c seed cache := by
  apply QueryCache.ext
  intro k
  have away : encode seed k ≠ q := fun e => by
    have h := (decode_iff seed q k).mpr e
    rw [miss] at h
    contradiction
  change (cache.cacheQuery q d) (encode seed k) = _
  rw [QueryCache.cacheQuery_of_ne _ _ away]
  rfl

/-- One byte-oracle read and the typed digest read agree on the reply
and the entire projected cache, including on repeated and anticipated hits. -/
theorem projected_query {c : Bool} (seed : Seed) (cache : MerkleSpec.QueryCache) (k : Key c) :
    (do let (d,after) ← (MerkleSpec.randomOracle (encode seed k)).run cache
        pure (d,project c seed after)) =
      ((KeySpec c).randomOracle k).run (project c seed cache) := by
  rw [randomOracle.run_eq, randomOracle.run_eq]
  have lookup : project c seed cache k = cache (encode seed k) := rfl
  rw [lookup]
  cases h : cache (encode seed k) with
  | some d => simp
  | none => simp [project_update]

/-- A flush always consumes one raw call, up to the explicit fuel bound.
This applies to every reply, including paths which reject all words. -/
theorem raw_cost (fuel : ℕ) (q : Wire) (pending : List KeccakSampling.Word) :
    IsQueryBoundP (draw fuel q pending) (fun _ => True) fuel := by
  induction fuel generalizing q pending with
  | zero => simp [draw]
  | succ fuel ih =>
    simp only [draw]
    rw [isQueryBoundP_query_bind_iff]
    refine ⟨.inr (by omega), fun d => ?_⟩
    split
    · apply isQueryBoundP_pure
    · simpa using ih (wire d.toList) (pending ++ words d)

def recognized (c : Bool) (seed : Seed) (q : Wire) : Prop := (decode c seed q).isSome = true

instance (c : Bool) (seed : Seed) : DecidablePred (recognized c seed) :=
  fun _ => inferInstanceAs (Decidable (_ = true))

/-- Only the first call can cost a typed key. Subsequent calls all have
32-byte preimages, even on a rejection path requiring many refills. -/
theorem prefix_cost (c : Bool) (seed : Seed) (fuel : ℕ) (q : Wire)
    (pending : List KeccakSampling.Word) :
    IsQueryBoundP (draw fuel q pending) (recognized c seed)
      (if recognized c seed q then 1 else 0) := by
  induction fuel generalizing q pending with
  | zero => simp [draw]
  | succ fuel ih =>
    simp only [draw]
    rw [isQueryBoundP_query_bind_iff]
    refine ⟨by by_cases h : recognized c seed q <;> simp [h], fun d => ?_⟩
    split
    · apply isQueryBoundP_pure
    · have away : ¬ recognized c seed (wire d.toList) := by
        have miss := not_merkle_or_refill c false seed (wire d.toList) (.inl (by simp [wire]))
        simp [recognized,miss]
      have h := ih (wire d.toList) (pending ++ words d)
      rw [ite_eq_right away] at h
      exact h.mono (Nat.zero_le _)

theorem typed_cost {c : Bool} (seed : Seed) (k : Key c) (fuel : ℕ) :
    IsQueryBoundP (draw fuel (encode seed k) []) (recognized c seed) 1 := by
  apply (prefix_cost c seed fuel (encode seed k) []).mono
  split <;> decide

end SealStark.AlphaPrefix

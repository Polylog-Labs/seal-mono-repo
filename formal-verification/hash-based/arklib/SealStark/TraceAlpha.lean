module

public import SealStark.LeafCache
public import SealStark.KeccakSampling

/-! A shared byte oracle for the trace tree and first direct challenge.
The simulator samples labels and runs the transcript without the trace or
its salts. Leaf programming for a later continuation still needs the keys. -/

@[expose] public section

namespace SealStark.TraceAlpha

open OracleComp OracleSpec LeafOracle LeafCache CalldataField KoalaBear VerifierMul
open SealPool.OpeningBinding

noncomputable local instance : SampleableType Digest := SampleableType.ofFintype _

abbrev FieldWord := Fin fieldSize
abbrev Seed := Vector Byte 268
def publicCount (c : Bool) : ℕ := if c then 93 else 76
def traceBytes (c : Bool) : ℕ := if c then 864 else 868

theorem profile (c : Bool) : (directLeaves c).inputBytes[1]? = some (traceBytes c) ∧
    (directLeaves c).logLde = (if c then 20 else 19) ∧ 2^32 % fieldSize = 33554430 := by
  cases c <;> decide

/-- t_obs_cd absorbs exactly the first 32 proof bytes. t_obs_u32 then
absorbs four little-endian bytes of the Montgomery image of each public word. -/
def firstKey {c : Bool} (seed : Seed) (pv : Fin (publicCount c) → FieldWord)
    (root : Digest) : Wire :=
  seed.toList ++ wire root.toList ++ List.ofFn fun k : Fin (publicCount c * 4) =>
    finFunctionFinEquiv.symm (SaltQueries.montgomery (pv ⟨k.val/4, by omega⟩))
      ⟨k.val%4, by omega⟩

theorem key_length {c : Bool} (seed : Seed) (pv : Fin (publicCount c) → FieldWord)
    (root : Digest) : (firstKey seed pv root).length = if c then 672 else 604 := by
  simp only [firstKey, wire, List.length_append, Vector.length_toList, List.length_map, List.length_ofFn]
  cases c <;> decide

theorem root_at {c : Bool} (seed : Seed) (pv : Fin (publicCount c) → FieldWord)
    (root : Digest) (i : Fin 32) :
    (firstKey seed pv root)[268+i.val]? = some (root.get i).toFin := by
  unfold firstKey
  rw [List.getElem?_append_left (by
        simp only [wire, List.length_append, Vector.length_toList, List.length_map]; omega),
      List.getElem?_append_right (by simp),
      Vector.length_toList, Nat.add_sub_cancel_left]
  simp [wire, Vector.get]

/-- Reading the four bytes after the seed and root recovers the exact
statement word, in its original lane, after Montgomery conversion. -/
theorem public_word {c : Bool} (seed : Seed) (pv : Fin (publicCount c) → FieldWord)
    (root : Digest) (i : Fin (publicCount c)) :
    let bytes := firstKey seed pv root
    let x : Fin (256^4) := finFunctionFinEquiv fun j : Fin 4 =>
      bytes[300+4*i.val+j.val]?.getD 0
    fromMonty x.val = pv i := by
  intro bytes x
  suffices x = SaltQueries.montgomery (pv i) by rw [this, SaltQueries.convert_back]
  apply finFunctionFinEquiv.symm.injective
  unfold x bytes firstKey
  rw [Equiv.symm_apply_apply]
  funext j
  rw [List.getElem?_append_right (by
        simp only [wire, List.length_append, Vector.length_toList, List.length_map]; omega)]
  simp only [List.length_append, wire, List.length_map, Vector.length_toList,
    show 300+4*i.val+j.val-(268+32) = 4*i.val+j.val by omega, List.getElem?_ofFn,
    dite_eq_left (by omega : 4*i.val+j.val < publicCount c * 4)]
  change finFunctionFinEquiv.symm (SaltQueries.montgomery (pv ⟨(4*i.val+j.val)/4, _⟩))
    ⟨(4*i.val+j.val)%4, _⟩ = _
  have hi : (⟨(4*i.val+j.val)/4, by omega⟩ : Fin (publicCount c)) = i := Fin.ext (by
    change (4*i.val+j.val)/4 = i.val
    omega)
  have hj : (⟨(4*i.val+j.val)%4, by omega⟩ : Fin 4) = j := Fin.ext (by
    change (4*i.val+j.val)%4 = j.val
    omega)
  rw [hi, hj]

/-- EVM mstore writes a big-endian digest. t_u32 pops its least significant
word first, matching KeccakSampling.digest_word. -/
def words (d : Digest) : List KeccakSampling.Word :=
  let big : Fin (256^32) := finFunctionFinEquiv fun i : Fin 32 => (d.get i.rev).toFin
  let value : KeccakSampling.Digest := ⟨big.val, by exact big.isLt⟩
  List.ofFn (KeccakSampling.digestWords value)

/-- Initial flushes have their own address. A refill hashes only the
previous digest and therefore always uses a 32-byte input. -/
abbrev FlushKey := { q : Wire // q.length ≠ 32 }

structure Reply where
  lanes : Fin 5 → FieldWord
  digest : Digest
  remaining : ℕ

/-- Keep the digest and unused-word count carried to the next observation.
A failed read requires another digest, not an independent fresh challenge. -/
def five (d : Digest) (ws : List KeccakSampling.Word) : Option Reply := do
  let (a,s) ← KeccakSampling.readField ws
  let (b,s) ← KeccakSampling.readField s
  let (c,s) ← KeccakSampling.readField s
  let (e,s) ← KeccakSampling.readField s
  let (f,s) ← KeccakSampling.readField s
  return ⟨![a,b,c,e,f], d, s.length⟩

/-- Limit the number of flushes, reporting exhaustion explicitly. Only
query the next digest when fewer than five accepted words have arrived. -/
def draw : ℕ → Wire → List KeccakSampling.Word → OracleComp MerkleSpec (Option Reply)
  | 0, _, _ => pure none
  | fuel+1, q, pending => do
    let d ← liftM (MerkleSpec.query q)
    let ws := pending ++ words d
    match five d ws with
    | some r => pure (some r)
    | none => draw fuel (wire d.toList) ws

theorem draw_delays {n : ℕ} (key : Fin n → Wire) (inj : Function.Injective key)
    (label : Fin n → Digest) (long : ∀ i, 672 < (key i).length)
    (fuel : ℕ) (q : Wire) (small : q.length ≤ 672) (pending : List KeccakSampling.Word) :
    DelaysInstall (install n key label) (draw fuel q pending) := by
  induction fuel generalizing q pending with
  | zero => intro cache; simp [draw]
  | succ k ih =>
    have away (i) : key i ≠ q := fun e => (long i).not_ge (e.symm ▸ small)
    simp only [draw]
    apply delays_bind _ _ _ (delays_query n key inj label q away)
    intro d
    split
    · intro cache; simp
    · exact ih _ (by simp [wire]) _

/-- The fixed binary input tree, in consecutive leaf order. -/
def full {I : Type} : (h : ℕ) → (Fin (2^h) → I) → LeafOracle.Tree I
  | 0, f => .leaf (f 0)
  | h+1, f => .node
      (full h fun i => f ⟨i.val, by rw [pow_succ]; omega⟩)
      (full h fun i => f ⟨2^h + i.val, by rw [pow_succ]; omega⟩)

def count (c : Bool) := 2^(directLeaves c).logLde
abbrev Labels (c : Bool) := Fin (count c) → Digest
abbrev View := Digest × Option Reply

def stage {c : Bool} (seed : Seed) (pv : Fin (publicCount c) → FieldWord)
    (fuel : ℕ) (labels : Labels c) : OracleComp MerkleSpec View := do
  let root ← rootM labels (full (directLeaves c).logLde id)
  let reply ← draw fuel (firstKey seed pv root) []
  return (root,reply)

private theorem stage_delays {c : Bool} (seed : Seed) (pv : Fin (publicCount c) → FieldWord)
    (fuel : ℕ) (key : Fin (count c) → Wire) (inj : Function.Injective key)
    (lengths : ∀ i, (key i).length = traceBytes c) (labels : Labels c) :
    DelaysInstall (install (count c) key labels) (stage seed pv fuel labels) := by
  have long (i) : 672 < (key i).length := by rw [lengths]; cases c <;> decide
  have sep (i) : (key i).length ≠ 64 := by have := long i; omega
  apply delays_bind _ _ _ (root_delays _ key inj sep labels _)
  intro root
  have short : (firstKey seed pv root).length ≤ 672 := by rw [key_length]; split <;> decide
  apply delays_bind _ _ _ (draw_delays key inj labels long fuel _ short [])
  intro reply cache
  simp

/-- The pre-disclosure simulation needs no private rows. It retains the
sampled labels and the shared cache, including any hits on existing entries. -/
noncomputable def simulator {c : Bool} (seed : Seed) (pv : Fin (publicCount c) → FieldWord)
    (fuel : ℕ) (cache : MerkleSpec.QueryCache) :
    ProbComp (View × Labels c × MerkleSpec.QueryCache) := do
  let labels ← Fin.mOfFn (count c) (fun _ => ($ᵗ Digest))
  let (view,base) ← (simulateQ (randomOracle (spec := MerkleSpec)) (stage seed pv fuel labels)).run cache
  return (view,labels,base)

/-- Exact equality for the root, the bounded draw (including exhaustion)
and every subsequent oracle computation. The right side installs private
leaves *after* the simulator returns. No independence of digest replies,
absence of internal-node collisions, or fresh transcript keys is assumed. -/
theorem fresh_stage {X : Type} {c : Bool} (seed : Seed) (pv : Fin (publicCount c) → FieldWord)
    (fuel : ℕ) (key : Fin (count c) → Wire) (inj : Function.Injective key)
    (lengths : ∀ i, (key i).length = traceBytes c)
    (cache : MerkleSpec.QueryCache) (fresh : ∀ i, cache (key i) = none)
    (next : View → Labels c → OracleComp MerkleSpec X) :
    (simulateQ (randomOracle (spec := MerkleSpec)) (do
      let labels ← Fin.mOfFn (count c) fun i => (liftM (MerkleSpec.query (key i)) : OracleComp MerkleSpec Digest)
      let view ← stage seed pv fuel labels
      next view labels)).run cache =
    (do let (view,labels,base) ← simulator seed pv fuel cache
        (simulateQ (randomOracle (spec := MerkleSpec)) (next view labels)).run
          (install (count c) key labels base)) := by
  rw [fresh_commit _ key inj cache fresh (fun labels => stage seed pv fuel labels >>= (fun v => next v labels))]
  simp only [simulator,bind_assoc,pure_bind]
  apply bind_congr
  intro labels
  simp only [simulateQ_bind,StateT.run_bind,stage_delays seed pv fuel key inj lengths labels cache,
    bind_assoc,pure_bind]


/-- Projecting to what is known before disclosure removes all leaf keys from
the right side. In particular the simulated law is the same for any two
fresh and injective key families with the same public inputs and prior cache. -/
theorem public_view {c : Bool} (seed : Seed) (pv : Fin (publicCount c) → FieldWord)
    (fuel : ℕ) (key : Fin (count c) → Wire) (inj : Function.Injective key)
    (lengths : ∀ i, (key i).length = traceBytes c)
    (cache : MerkleSpec.QueryCache) (fresh : ∀ i, cache (key i) = none) :
    (do let (view,_) ← (simulateQ (randomOracle (spec := MerkleSpec)) (do
          let labels ← Fin.mOfFn (count c) fun i => (liftM (MerkleSpec.query (key i)) : OracleComp MerkleSpec Digest)
          stage seed pv fuel labels)).run cache
        pure view : ProbComp View) =
    (do let (view,_) ← simulator seed pv fuel cache
        pure view) := by
  have h := fresh_stage seed pv fuel key inj lengths cache fresh (fun view _ => pure view)
  have proj := congrArg (fun m : ProbComp (View × MerkleSpec.QueryCache) =>
    m >>= fun pair => pure pair.1) h
  simpa [bind_assoc] using proj

end SealStark.TraceAlpha

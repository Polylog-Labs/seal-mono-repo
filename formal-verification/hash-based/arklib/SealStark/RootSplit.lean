module

public import SealStark.RootInputMmcs

/-! The 16-slot root's typed path claims and the split-cache model. The inline
route consumes the input and FRI sibling streams consecutively. The split
route authenticates their heads independently and caches their Keccak digests. -/

@[expose] public section

namespace SealStark.RootSplit

open SealPool.OpeningBinding
open RootInputMmcs (Query InputDigests)
abbrev Round := RootQueryRows.Round
abbrev Hash := Bytes → Digest

abbrev rootCount (fri : Bool) := if fri then 8 else 3
def slotCount (fri : Bool) := if fri then 8 else 4 * VerifierMul.rootHeights.length

def headWords (fri : Bool) :=
  rootCount fri + VerifierMul.rootQueries + slotCount fri * VerifierMul.rootQueries

abbrev Head (fri : Bool) := Vector Digest (headWords fri)

def encode {fri : Bool} (h : Head fri) : Bytes := h.toList.flatMap Vector.toList

private theorem flat_injective {a b : List Digest}
    (eq : a.flatMap Vector.toList = b.flatMap Vector.toList) : a = b := by
  induction a generalizing b with
  | nil =>
    cases b with
    | nil => rfl
    | cons y ys =>
      have h := congrArg List.length eq
      simp at h
      omega
  | cons x xs ih =>
    cases b with
    | nil =>
      have h := congrArg List.length eq
      simp at h
    | cons y ys =>
      have h := List.append_inj eq (by simp : x.toList.length = y.toList.length)
      rw [Vector.toList_inj.mp h.1, ih h.2]

theorem encode_injective (fri : Bool) : Function.Injective (@encode fri) :=
  fun _ _ eq => Vector.toList_inj.mp (flat_injective eq)

def queryIndex {fri : Bool} (h : Head fri) (q : Query) : Nat :=
  h[rootCount fri + q.val]'(by
    have hq := q.isLt
    unfold headWords
    omega) |>.toList.foldl (fun acc byte => 256*acc + byte.toNat) 0

/-- Each query is a big-endian EVM word. Both staged paths reject words
with a bit set above the 24-bit LDE index. -/
def indices {fri : Bool} (h : Head fri) : Option RootQueryRows.Draws :=
  if good : ∀ q, queryIndex h q < 2^24 then
    some (fun q => ⟨queryIndex h q, (good q).trans (by decide)⟩)
  else none

def leaf {fri : Bool} (h : Head fri) (s : Fin (slotCount fri)) (q : Query) : Digest :=
  h[rootCount fri + VerifierMul.rootQueries + s.val*VerifierMul.rootQueries + q.val]'(by
    have hs := s.isLt
    have hq := q.isLt
    unfold headWords VerifierMul.rootQueries at *
    omega)

def root {fri : Bool} (h : Head fri) (i : Fin (rootCount fri)) : Digest :=
  h[i.val]'(i.isLt.trans_le (by unfold headWords; omega))

/-- The calldata orders the main, permutation and quotient roots. The
lockstep MMCS frontier places quotient second and inserts the immutable
preprocessed root in the third slot. -/
def inputRoots (preprocessed : Digest) (h : Head false) : SealPool.SparseOpenings.Row 4 :=
  ![root h 0, root h 2, preprocessed, root h 1]

def friFrontier (words : RootQueryRows.Draws) (ds : Round → Query → Digest) (r : Round) :
    List (SealPool.SparseOpenings.Node 1) :=
  let address := RootInputMmcs.projected words (RootQueryRows.shift r)
  (CompressedQueries.retainFirst address none
    (CompressedQueries.sorted (RootInputMmcs.queryTag words))).map fun q =>
      (address q, fun _ => ds r q)

def friRound (hash : Hash) (words : RootQueryRows.Draws) (ds : Round → Query → Digest)
    (roots : Round → Digest) (r : Round) (stream : List Digest) : Option (List Digest) :=
  (SealPool.SparseOpenings.levels hash (fun _ => roots r) (RootQueryRows.height r)
    (friFrontier words ds r) (stream.map fun d _ => d)).map (·.map fun row => row 0)

def friOpenings (hash : Hash) (words : RootQueryRows.Draws) (ds : Round → Query → Digest)
    (roots : Round → Digest) (stream : List Digest) : Option (List Digest) :=
  CompressedQueries.checkRounds (friRound hash words ds roots) (List.finRange 8) stream

/-- After the consecutive FRI duplicate checks, each requested row has an
individual path, including queries sharing a retained frontier row. -/
theorem fri_authenticated {hash : Hash} {words ds roots stream rest}
    (ok : friOpenings hash words ds roots stream = some rest)
    (r : Round)
    (checked : (CompressedQueries.sorted (RootInputMmcs.queryTag words)).IsChain
      (fun a b => RootInputMmcs.projected words (RootQueryRows.shift r) a =
        RootInputMmcs.projected words (RootQueryRows.shift r) b → ds r a = ds r b))
    (q : Query) :
    ∃ path, path.length = RootQueryRows.height r ∧
      (walk hash (RootInputMmcs.projected words (RootQueryRows.shift r) q)
        (ds r q) path).2 = roots r := by
  obtain ⟨_, _, run⟩ := CompressedQueries.round_success ok (List.mem_finRange r)
  obtain ⟨_, levels, _⟩ := Option.map_eq_some_iff.mp run
  obtain impossible | ⟨lead, kept, address⟩ :=
    CompressedQueries.retainFirst_covers _ none
      (CompressedQueries.sorted_mem (RootInputMmcs.queryTag words) q)
  · cases impossible
  have eq := RootInputMmcs.duplicate_rows words (RootQueryRows.shift r) (ds r) checked lead q address
  have selected : (RootInputMmcs.projected words (RootQueryRows.shift r) q,
      fun _ : Fin 1 => ds r q) ∈ friFrontier words ds r := by
    refine List.mem_map.mpr ⟨lead, kept, ?_⟩
    simp only [address, eq]
  exact SealPool.SparseOpenings.levels_path levels selected 0

def checkPath (hash : Hash) (preprocessed : Digest) :
    (fri : Bool) → Head fri → List Digest → Option (List Digest)
  | false, h, stream => do
    let words ← indices h
    RootInputMmcs.verify hash words (leaf h) (inputRoots preprocessed h) stream
  | true, h, stream => do
    let words ← indices h
    friOpenings hash words (leaf h) (root h) stream

structure Heads where
  input : Head false
  fri : Head true

def Heads.at (heads : Heads) (fri : Bool) : Head fri :=
  match fri with
  | false => heads.input
  | true => heads.fri

abbrev Cache := Bool → Digest → Prop

def empty : Cache := fun _ _ => False

def insert (cache : Cache) (fri : Bool) (claim : Digest) : Cache :=
  fun tag key => (tag = fri ∧ key = claim) ∨ cache tag key

/-- A cache entry is written only after its path checker consumes the entire
opening. The cache and the preprocessed root belong to one verifier key. -/
inductive Reachable (hash : Hash) (preprocessed : Digest) : Cache → Prop where
  | init : Reachable hash preprocessed empty
  | authenticate {cache : Cache} {fri : Bool} (head : Head fri) (siblings : List Digest)
      (prior : Reachable hash preprocessed cache)
      (opened : checkPath hash preprocessed fri head siblings = some []) :
      Reachable hash preprocessed (insert cache fri (hash (encode head)))

private theorem provenance {hash : Hash} {preprocessed : Digest} {cache : Cache}
    (reach : Reachable hash preprocessed cache) {fri : Bool} {claim : Digest} (hit : cache fri claim) :
    ∃ h : Head fri, ∃ s, checkPath hash preprocessed fri h s = some [] ∧ hash (encode h) = claim := by
  induction reach with
  | init => exact False.elim hit
  | @authenticate cache tag h s prior opened ih =>
    rcases hit with ⟨rfl, rfl⟩ | old
    · exact ⟨h, s, opened, rfl⟩
    · exact ih old

def Collision (hash : Hash) (a b : Bytes) : Prop := a ≠ b ∧ hash a = hash b

private theorem cache_hit {hash : Hash} {preprocessed : Digest} {cache : Cache}
    (reach : Reachable hash preprocessed cache) {fri : Bool} (expected : Head fri)
    (hit : cache fri (hash (encode expected))) :
    (∃ s, checkPath hash preprocessed fri expected s = some []) ∨
    ∃ h : Head fri, ∃ s, checkPath hash preprocessed fri h s = some [] ∧
      Collision hash (encode h) (encode expected) := by
  obtain ⟨h, s, ok, eq⟩ := provenance reach hit
  by_cases same : encode h = encode expected
  · exact .inl ⟨s, encode_injective fri same ▸ ok⟩
  · exact .inr ⟨h, s, ok, same, eq⟩

def inline (hash : Hash) (preprocessed : Digest) (heads : Heads) (siblings : List Digest) :
    Option (List Digest) := do
  let rest ← checkPath hash preprocessed false heads.input siblings
  checkPath hash preprocessed true heads.fri rest

def split (hash : Hash) (cache : Cache) (heads : Heads) : Prop :=
  cache false (hash (encode heads.input)) ∧ cache true (hash (encode heads.fri))

private theorem input_cut {hash : Hash} {preprocessed : Digest} {h : Head false} {stream rest}
    (ok : checkPath hash preprocessed false h stream = some rest) :
    ∃ used, stream = used ++ rest ∧ ∀ suffix,
      checkPath hash preprocessed false h (used ++ suffix) = some suffix := by
  simp only [checkPath, bind] at ok ⊢
  obtain ⟨words, valid, opened⟩ := Option.bind_eq_some_iff.mp ok
  obtain ⟨used, eq, run⟩ := RootInputMmcs.cut opened
  refine ⟨used, eq, fun suffix => ?_⟩
  exact Option.bind_eq_some_iff.mpr ⟨words, valid, run suffix⟩

/-- If stage 6's two exact claim heads are cached, the same input and FRI
openings can be consumed by the inline route. The alternative supplies the
two distinct claim preimages involved in an actual cache hit. -/
theorem inline_of_split {hash : Hash} {preprocessed : Digest} {cache : Cache} {heads : Heads}
    (reach : Reachable hash preprocessed cache) (accepted : split hash cache heads) :
    (∃ input fri, checkPath hash preprocessed false heads.input input = some [] ∧
      checkPath hash preprocessed true heads.fri fri = some [] ∧
      inline hash preprocessed heads (input ++ fri) = some []) ∨
    ∃ (fri : Bool) (h : Head fri) (siblings : List Digest),
      checkPath hash preprocessed fri h siblings = some [] ∧
      Collision hash (encode h) (encode (heads.at fri)) := by
  rcases cache_hit reach heads.input accepted.1 with ⟨input, input_ok⟩ | ⟨h, s, ok, collision⟩
  · rcases cache_hit reach heads.fri accepted.2 with ⟨fri, fri_ok⟩ | ⟨h, s, ok, collision⟩
    · obtain ⟨used, eq, run⟩ := input_cut input_ok
      have same : input = used := by simpa using eq
      refine .inl ⟨input, fri, input_ok, fri_ok, ?_⟩
      rw [same]
      simp only [inline, bind]
      exact Option.bind_eq_some_iff.mpr ⟨fri, run fri, fri_ok⟩
    · exact .inr ⟨true, h, s, ok, collision⟩
  · exact .inr ⟨false, h, s, ok, collision⟩

/-- An accepted inline stream can be separated at the input cursor. Both
segments pass the corresponding path-only checker with exact exhaustion. -/
theorem split_of_inline {hash : Hash} {preprocessed : Digest} {heads : Heads} {siblings}
    (accepted : inline hash preprocessed heads siblings = some []) :
    ∃ input fri, siblings = input ++ fri ∧
      checkPath hash preprocessed false heads.input input = some [] ∧
      checkPath hash preprocessed true heads.fri fri = some [] := by
  simp only [inline, bind] at accepted
  obtain ⟨fri, input_ok, fri_ok⟩ := Option.bind_eq_some_iff.mp accepted
  obtain ⟨input, eq, run⟩ := input_cut input_ok
  exact ⟨input, fri, eq, List.append_nil input ▸ run [], fri_ok⟩

/-- Authenticating the two segments of an accepted inline proof populates
both cache entries, starting from any reachable cache for the same key. -/
theorem cache_of_inline {hash : Hash} {preprocessed : Digest} {heads : Heads} {siblings cache}
    (reach : Reachable hash preprocessed cache)
    (accepted : inline hash preprocessed heads siblings = some []) :
    ∃ cache', Reachable hash preprocessed cache' ∧ split hash cache' heads := by
  obtain ⟨si, sf, _, hi, hf⟩ := split_of_inline accepted
  have first := Reachable.authenticate (fri := false) heads.input si reach hi
  have both := Reachable.authenticate (fri := true) heads.fri sf first hf
  exact ⟨_, both, Or.inr (Or.inl ⟨rfl, rfl⟩), Or.inl ⟨rfl, rfl⟩⟩

/-- The shared evaluation prefix supplies one set of transcript queries
and checks duplicate rows before either authentication route is used. -/
structure EvaluatedClaims (heads : Heads) (words : RootQueryRows.Draws) : Prop where
  inputIndices : indices heads.input = some words
  friIndices : indices heads.fri = some words
  inputDuplicates : RootInputMmcs.Consistent words (leaf heads.input)
  friDuplicates : ∀ r : Round, (CompressedQueries.sorted (RootInputMmcs.queryTag words)).IsChain
    (fun a b => RootInputMmcs.projected words (RootQueryRows.shift r) a =
      RootInputMmcs.projected words (RootQueryRows.shift r) b → leaf heads.fri r a = leaf heads.fri r b)

structure AuthenticatedRows (hash : Hash) (preprocessed : Digest) (heads : Heads)
    (words : RootQueryRows.Draws) : Prop where
  input : ∀ q tree, ∃ path, path.length = 24 ∧
    RootInputMmcs.pathRoot hash words (leaf heads.input) q tree 0
      (RootInputMmcs.inputRow (leaf heads.input) RootInputMmcs.highestGroup q tree) path =
        inputRoots preprocessed heads.input tree
  fri : ∀ r q, ∃ path, path.length = RootQueryRows.height r ∧
    (walk hash (RootInputMmcs.projected words (RootQueryRows.shift r) q)
      (leaf heads.fri r q) path).2 = root heads.fri r

/-- Both sets of decoded query rows have individual authentications through
the same heads constructed by the evaluation prefix. -/
theorem inline_authenticates {hash : Hash} {preprocessed : Digest} {heads : Heads} {words siblings}
    (evaluated : EvaluatedClaims heads words)
    (accepted : inline hash preprocessed heads siblings = some []) :
    AuthenticatedRows hash preprocessed heads words := by
  obtain ⟨si, sf, _, hi, hf⟩ := split_of_inline accepted
  simp only [checkPath, bind] at hi hf
  obtain ⟨wi, inputWord, inputCheck⟩ := Option.bind_eq_some_iff.mp hi
  obtain ⟨wf, friWord, friCheck⟩ := Option.bind_eq_some_iff.mp hf
  have sameInput := Option.some.inj (inputWord.symm.trans evaluated.inputIndices)
  have sameFri := Option.some.inj (friWord.symm.trans evaluated.friIndices)
  subst wi wf
  exact ⟨RootInputMmcs.all_rows inputCheck evaluated.inputDuplicates,
    fun r q => fri_authenticated friCheck r (evaluated.friDuplicates r) q⟩

/-- Both routes authenticate the same per-query input (including injected
lower-height groups) and FRI rows, or the split cache exposes a collision. -/
theorem split_authenticates {hash : Hash} {preprocessed : Digest} {heads : Heads} {words cache}
    (evaluated : EvaluatedClaims heads words) (reach : Reachable hash preprocessed cache)
    (accepted : split hash cache heads) :
    AuthenticatedRows hash preprocessed heads words ∨
    ∃ (fri : Bool) (h : Head fri) (siblings : List Digest),
      checkPath hash preprocessed fri h siblings = some [] ∧
      Collision hash (encode h) (encode (heads.at fri)) := by
  rcases inline_of_split reach accepted with ⟨_, _, _, _, inline_ok⟩ | collision
  · exact .inl (inline_authenticates evaluated inline_ok)
  · exact .inr collision

end SealStark.RootSplit

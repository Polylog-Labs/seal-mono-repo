module

public import SealStark.RootQueryRows

/-! The lead query carried by a root MMCS frontier entry. -/

@[expose] public section

namespace SealStark.RootInputMmcs

open SealPool.OpeningBinding SealPool.SparseOpenings

abbrev Query := RootQueryRows.Query
abbrev Group := Fin VerifierMul.rootHeights.length
abbrev Tree := Fin 4

def highestGroup : Group := ⟨0, by decide⟩

def slot (tree : Tree) (group : Group) : Fin (4 * VerifierMul.rootHeights.length) :=
  ⟨VerifierMul.rootInputSlot tree.val group.val, by
    have ht := tree.isLt
    have hg := group.isLt
    unfold VerifierMul.rootInputSlot VerifierMul.rootHeights at *
    simp at *
    omega⟩

def height (group : Group) : ℕ := VerifierMul.rootHeights[group.val]'group.isLt

def injectedGroup (depth : ℕ) : Option Group :=
  (List.finRange VerifierMul.rootHeights.length).find?
    (fun group => group.val != 0 && height group == 24 - depth)

theorem injected_height {d : ℕ} {group : Group} (h : injectedGroup d = some group) :
    group.val ≠ 0 ∧ height group = 24 - d := by
  have found := List.find?_some h
  simpa using found

theorem injection_schedule (d : Fin 25) :
    (injectedGroup d.val).map Fin.val =
      ([(2, 1), (4, 2), (5, 3), (9, 4), (16, 5)].find? (fun p => p.1 == d.val)).map Prod.snd := by
  fin_cases d <;> decide

def projected (words : RootQueryRows.Draws) (depth : ℕ) (q : Query) : ℕ :=
  (RootQueryRows.draw (words q)).val >>> depth

theorem projected_parent (words : RootQueryRows.Draws) (depth : ℕ) (q : Query) :
    projected words (depth+1) q = projected words depth q / 2 := by
  simp [projected, Nat.shiftRight_eq_div_pow, pow_succ, Nat.div_div_eq_div_mul]

def queryTag (words : RootQueryRows.Draws) (q : Query) :=
  QueryPositions.packTag (RootQueryRows.draw (words q)).val q.val

private theorem projected_tag (words : RootQueryRows.Draws) (d : ℕ) (q : Query) :
    (queryTag words q).toNat >>> (8+d) = projected words d q := by
  exact (QueryPositions.unpack _ _ d (RootQueryRows.draw (words q)).isLt
    (q.isLt.trans (by decide))).2

theorem projected_order (words : RootQueryRows.Draws) (d : ℕ) :
    (CompressedQueries.sorted (queryTag words)).Pairwise
      (fun a b => projected words d a ≤ projected words d b) := by
  apply (CompressedQueries.sorted_order _).imp
  intro a b order
  rw [← projected_tag words d a, ← projected_tag words d b,
    Nat.shiftRight_eq_div_pow, Nat.shiftRight_eq_div_pow]
  exact Nat.div_le_div_right order

private theorem chain_agrees {α β : Type} (key : α → ℕ) (data : α → β) {xs : List α}
    (monotone : xs.Pairwise fun a b => key a ≤ key b)
    (adjacent : xs.IsChain fun a b => key a = key b → data a = data b) :
    ∀ a ∈ xs, ∀ b ∈ xs, key a = key b → data a = data b := by
  induction xs with
  | nil => simp
  | cons x xs ih =>
    obtain ⟨head, tail⟩ := List.pairwise_cons.mp monotone
    have first (y : α) (hy : y ∈ xs) (same : key x = key y) : data x = data y := by
      cases xs with
      | nil => simp at hy
      | cons u us =>
        obtain ⟨edge, next⟩ := List.isChain_cons_cons.mp adjacent
        by_cases eq : y = u
        · subst y
          exact edge same
        · have step := head u (by simp)
          have through := (List.pairwise_cons.mp tail).1 y
            ((List.mem_cons.mp hy).resolve_left eq)
          exact (edge (by omega)).trans (ih tail next u (by simp) y hy (by omega))
    intro a ha b hb same
    rcases List.mem_cons.mp ha with eqA | ha
    · subst a
      rcases List.mem_cons.mp hb with eqB | hb
      · exact (congrArg data eqB).symm
      · exact first b hb same
    · rcases List.mem_cons.mp hb with eqB | hb
      · have edge := first a ha ((congrArg key eqB).symm.trans same.symm)
        exact edge.symm.trans (congrArg data eqB.symm)
      · exact ih tail adjacent.tail a ha b hb same

/-- The consecutive comparisons made by dups bind every pair of queries
that reaches the same projected row, including the lead used by inject_tree. -/
theorem duplicate_rows {β : Type} (words : RootQueryRows.Draws) (d : ℕ) (data : Query → β)
    (checked : (CompressedQueries.sorted (queryTag words)).IsChain
      (fun a b => projected words d a = projected words d b → data a = data b))
    (a b : Query) (eq : projected words d a = projected words d b) :
    data a = data b :=
  chain_agrees _ data (projected_order words d) checked
    a (CompressedQueries.sorted_mem _ a) b (CompressedQueries.sorted_mem _ b) eq

structure FrontierEntry (words : RootQueryRows.Draws) (depth : ℕ) where
  address : ℕ
  lead : Query
  valid : address = projected words depth lead
  digest : Row 4

/-- The frontier traversal retains the left entry's lead when both children
are present, and the sole entry's lead when the other digest is supplied. -/
def compressAt {words : RootQueryRows.Draws} {depth : ℕ} (hash : Bytes → Digest)
    (child : FrontierEntry words depth) (sibling : Row 4) : FrontierEntry words (depth+1) where
  address := child.address / 2
  lead := child.lead
  valid := by rw [projected_parent, child.valid]
  digest := (join hash child.address child.digest sibling).2

variable {words : RootQueryRows.Draws} {depth : ℕ}

/-- A frontier scan considers the adjacent entry before consuming a
four-digest sibling group. Each parent inherits the first entry's lead. -/
inductive Scan (hash : Bytes → Digest) :
    List (FrontierEntry words depth) → List Digest →
    List (FrontierEntry words (depth+1)) → List Digest → Prop where
  | done (stream) : Scan hash [] stream [] stream
  | pair {left right tail stream parents rem}
      (even : left.address % 2 = 0) (adjacent : right.address = left.address + 1)
      (rest : Scan hash tail stream parents rem) :
      Scan hash (left::right::tail) stream
        (compressAt hash left right.digest :: parents) rem
  | supplied {child tail sibling stream parents rem}
      (needed : ∀ candidate, tail.head? = some candidate →
        ¬ (child.address % 2 = 0 ∧ candidate.address = child.address + 1))
      (rest : Scan hash tail stream parents rem) :
      Scan hash (child::tail) (List.ofFn sibling ++ stream)
        (compressAt hash child sibling :: parents) rem

structure Scanned (hash : Bytes → Digest) (entries : List (FrontierEntry words depth))
    (stream : List Digest) where
  parents : List (FrontierEntry words (depth+1))
  rest : List Digest
  traversal : Scan hash entries stream parents rest

/-- Consume the four interleaved sibling words only when the sibling address
is missing from the frontier. The remaining digest stream can have any length. -/
def scan (hash : Bytes → Digest) (entries : List (FrontierEntry words depth))
    (stream : List Digest) : Option (Scanned hash entries stream) :=
  match entries with
  | [] => some ⟨[], stream, .done stream⟩
  | [child] => match stream with
    | a::b::c::d::rest => some ⟨[compressAt hash child ![a,b,c,d]], rest,
        by simpa [List.ofFn_succ] using
          (Scan.supplied (child := child) (sibling := ![a,b,c,d]) (by simp) (.done rest))⟩
    | _ => none
  | child::other::tail =>
    if h : child.address % 2 = 0 ∧ other.address = child.address + 1 then do
      let next ← scan hash tail stream
      return ⟨compressAt hash child other.digest :: next.parents, next.rest,
        .pair h.1 h.2 next.traversal⟩
    else match stream with
    | a::b::c::d::rest => do
      let next ← scan hash (other::tail) rest
      return ⟨compressAt hash child ![a,b,c,d] :: next.parents, next.rest,
        by simpa [List.ofFn_succ] using
          (Scan.supplied (child := child) (sibling := ![a,b,c,d]) (by simpa using h)
            next.traversal)⟩
    | _ => none
termination_by structural entries

private theorem Scan.run {hash : Bytes → Digest} {entries : List (FrontierEntry words depth)}
    {stream parents rest} (run : Scan hash entries stream parents rest) :
    ∃ out, scan hash entries stream = some out ∧ out.parents = parents ∧ out.rest = rest := by
  induction run with
  | done => exact ⟨_, rfl, rfl, rfl⟩
  | @pair child other tail stream parents rest even adjacent next ih =>
    obtain ⟨out, ran, rfl, rfl⟩ := ih
    unfold scan
    have pairs : child.address % 2 = 0 ∧ other.address = child.address + 1 := ⟨even, adjacent⟩
    simp only [dite_eq_left pairs, ran, Option.pure_def]
    exact ⟨_, rfl, rfl, rfl⟩
  | @supplied child tail sibling stream parents rest needed next ih =>
    have shape : ∃ a b c d, sibling = ![a,b,c,d] := by
      refine ⟨sibling 0, sibling 1, sibling 2, sibling 3, ?_⟩
      funext i
      fin_cases i <;> rfl
    obtain ⟨a, b, c, d, rfl⟩ := shape
    cases tail with
    | nil =>
      cases next
      exact ⟨_, rfl, rfl, rfl⟩
    | cons other tail =>
      obtain ⟨out, ran, rfl, rfl⟩ := ih
      have skip := needed other rfl
      unfold scan
      simp only [dite_eq_right skip]
      change ∃ output : Scanned hash (child::other::tail) (a::b::c::d::stream),
        (scan hash (other::tail) stream).bind _ = some output ∧
        output.parents = compressAt hash child ![a,b,c,d] :: out.parents ∧ output.rest = out.rest
      rw [ran]
      exact ⟨_, rfl, rfl, rfl⟩

private theorem Scan.cut {hash : Bytes → Digest} {entries : List (FrontierEntry words depth)}
    {stream parents rest} (run : Scan hash entries stream parents rest) :
    ∃ used, stream = used ++ rest ∧
      ∀ suffix, Scan hash entries (used ++ suffix) parents suffix := by
  induction run with
  | done => exact ⟨[], rfl, .done⟩
  | pair even adjacent next ih =>
    obtain ⟨used, rfl, follow⟩ := ih
    exact ⟨used, rfl, fun suffix => .pair even adjacent (follow suffix)⟩
  | @supplied child tail sibling stream parents rest needed next ih =>
    obtain ⟨used, rfl, follow⟩ := ih
    refine ⟨List.ofFn sibling ++ used, List.append_assoc .. |>.symm, fun suffix => ?_⟩
    rw [List.append_assoc]
    exact .supplied needed (follow suffix)

/-- Every requested row contributes to a parent before the height-specific
injection. This includes the right input of a pair sharing one parent entry. -/
theorem scan_parent {hash : Bytes → Digest} {children : List (FrontierEntry words depth)}
    {stream parents rem} (scan : Scan hash children stream parents rem)
    {child : FrontierEntry words depth} (mem : child ∈ children) (j : Fin 4) :
    ∃ parent ∈ parents, parent.address = child.address / 2 ∧
      ∃ sibling, parent.digest j = hash (parentInput child.address (child.digest j) sibling) := by
  induction scan with
  | done => simp at mem
  | @pair left right tail stream parents rem even adjacent next ih =>
    rcases List.mem_cons.mp mem with rfl | rest
    · exact ⟨_, List.mem_cons_self, rfl, right.digest j, rfl⟩
    rcases List.mem_cons.mp rest with rfl | rest
    · have same : left.address / 2 = child.address / 2 := by omega
      have odd : child.address % 2 ≠ 0 := by omega
      refine ⟨_, List.mem_cons_self, same, left.digest j, ?_⟩
      simp [compressAt, join, parentInput, even, odd]
    · obtain ⟨p, hp, haddr, sibling, h⟩ := ih rest
      exact ⟨p, List.mem_cons_of_mem _ hp, haddr, sibling, h⟩
  | @supplied only tail sibling stream parents rem needed next ih =>
    rcases List.mem_cons.mp mem with rfl | rest
    · exact ⟨_, List.mem_cons_self, rfl, sibling j, rfl⟩
    · obtain ⟨p, hp, haddr, sibling, h⟩ := ih rest
      exact ⟨p, List.mem_cons_of_mem _ hp, haddr, sibling, h⟩

/-- Model the left/right inputs of the actual h2 call in inject_tree.
The parent digest is followed by the lower-height leaf digest. -/
def inject {words : RootQueryRows.Draws} {depth : ℕ} (hash : Bytes → Digest)
    (low : Query → Row 4) (parent : FrontierEntry words depth) : FrontierEntry words depth :=
  { parent with digest := fun j => hash ((parent.digest j).toList ++ (low parent.lead j).toList) }

/-- Stage 6's duplicate check makes the digest of a projected lower row
independent of which descendant query survived the frontier compression. -/
theorem injection_inputs {words : RootQueryRows.Draws} {depth : ℕ}
    (hash : Bytes → Digest) (low : Query → Row 4) (parent : FrontierEntry words depth)
    (dups : ∀ a b, projected words depth a = projected words depth b → low a = low b)
    (q : Query) (atParent : projected words depth q = parent.address) (j : Fin 4) :
    (inject hash low parent).digest j =
      hash ((parent.digest j).toList ++ (low q j).toList) := by
  dsimp [inject]
  rw [dups parent.lead q (parent.valid.symm.trans atParent.symm)]

/-- A query contributes its own lower-height row digest after compression,
including when the shared parent retains a different descendant as lead. -/
theorem inject_after_scan {hash : Bytes → Digest} {children : List (FrontierEntry words depth)}
    {stream parents rem} (scan : Scan hash children stream parents rem)
    {child : FrontierEntry words depth} (mem : child ∈ children) (j : Fin 4)
    (low : Query → Row 4)
    (checked : (CompressedQueries.sorted (queryTag words)).IsChain
      (fun a b => projected words (depth+1) a = projected words (depth+1) b → low a = low b)) :
    ∃ p ∈ parents.map (inject hash low), p.address = child.address / 2 ∧
      ∃ sibling, p.digest j =
        hash ((hash (parentInput child.address (child.digest j) sibling)).toList ++
          (low child.lead j).toList) := by
  obtain ⟨p, hp, haddr, sibling, h⟩ := scan_parent scan mem j
  have atParent : projected words (depth+1) child.lead = p.address := by
    rw [projected_parent, ← child.valid, haddr]
  refine ⟨inject hash low p, List.mem_map_of_mem hp, haddr, sibling, ?_⟩
  rw [injection_inputs hash low p (duplicate_rows _ _ _ checked) child.lead atParent, h]

/-- The input claim stores all query digests slot-major. Select the six
height groups within each of the four trees using the checked slot layout. -/
abbrev InputDigests := Fin (4 * VerifierMul.rootHeights.length) → Query → Digest

def inputRow (ds : InputDigests) (group : Group) (q : Query) : Row 4 :=
  fun tree => ds (slot tree group) q

def afterCompression {words : RootQueryRows.Draws} {d : ℕ}
    (hash : Bytes → Digest) (ds : InputDigests) (parents : List (FrontierEntry words d)) :
    List (FrontierEntry words d) :=
  match injectedGroup d with
  | none => parents
  | some group => parents.map (inject hash (inputRow ds group))

/-- At the key's injection heights, a compressed entry contributes the
lower-height row from the matching physical claim slot of its input tree. -/
theorem claim_injection {hash : Bytes → Digest} {children : List (FrontierEntry words depth)}
    {stream parents rem} (scan : Scan hash children stream parents rem)
    {child : FrontierEntry words depth} (mem : child ∈ children) (tree : Tree)
    (ds : InputDigests) (group : Group) (active : injectedGroup (depth+1) = some group)
    (checked : (CompressedQueries.sorted (queryTag words)).IsChain
      (fun a b => projected words (depth+1) a = projected words (depth+1) b →
        inputRow ds group a = inputRow ds group b)) :
    ∃ p ∈ afterCompression hash ds parents, p.address = child.address / 2 ∧
      ∃ sibling, p.digest tree =
        hash ((hash (parentInput child.address (child.digest tree) sibling)).toList ++
          (ds (slot tree group) child.lead).toList) := by
  simpa only [afterCompression, active, inputRow] using
    inject_after_scan scan mem tree (inputRow ds group) checked

def initial (words : RootQueryRows.Draws) (ds : InputDigests) :
    List (FrontierEntry words 0) :=
  (CompressedQueries.retainFirst (projected words 0) none
    (CompressedQueries.sorted (queryTag words))).map fun q =>
      ⟨projected words 0 q, q, rfl, inputRow ds highestGroup q⟩

def matchesRoots (roots : Row 4) (entries : List (FrontierEntry words depth)) : Bool :=
  match entries with
  | [root] => root.address == 0 && decide (root.digest = roots)
  | _ => false

private theorem final_root {roots : Row 4} {entries : List (FrontierEntry words depth)}
    {entry : FrontierEntry words depth} (ok : matchesRoots roots entries = true)
    (mem : entry ∈ entries) : entry.digest = roots := by
  cases entries with
  | nil => simp at mem
  | cons r tail =>
    cases tail with
    | nil =>
      have eq := List.mem_singleton.mp mem
      subst entry
      simp only [matchesRoots, Bool.and_eq_true, decide_eq_true_eq] at ok
      exact ok.2
    | cons _ _ => simp [matchesRoots] at ok

def checkLevels (hash : Bytes → Digest) (ds : InputDigests) (roots : Row 4) :
    (n d : ℕ) → List (FrontierEntry words d) → List Digest → Option (List Digest)
  | 0, _, entries, stream => if matchesRoots roots entries then some stream else none
  | n+1, d, entries, stream => do
    let step ← scan hash entries stream
    checkLevels hash ds roots n (d+1) (afterCompression hash ds step.parents) step.rest

/-- Input MMCS uses 24 layers and authenticates the four roots in lockstep.
Its cursor stops at the first word of the FRI sibling stream. -/
def verify (hash : Bytes → Digest) (words : RootQueryRows.Draws) (ds : InputDigests)
    (roots : Row 4) (stream : List Digest) : Option (List Digest) :=
  checkLevels hash ds roots 24 0 (initial words ds) stream

private theorem levels_cut {hash : Bytes → Digest} {ds : InputDigests} {roots : Row 4}
    {n d : ℕ} {entries : List (FrontierEntry words d)} {stream rest}
    (ok : checkLevels hash ds roots n d entries stream = some rest) :
    ∃ used, stream = used ++ rest ∧
      ∀ suffix, checkLevels hash ds roots n d entries (used ++ suffix) = some suffix := by
  induction n generalizing d entries stream with
  | zero =>
    simp only [checkLevels] at ok
    split at ok
    · rename_i same
      cases ok
      exact ⟨[], rfl, fun _ => by simp [checkLevels, same]⟩
    · cases ok
  | succ n ih =>
    obtain ⟨step, _, next⟩ := Option.bind_eq_some_iff.mp ok
    obtain ⟨a, stream_eq, scan_tail⟩ := step.traversal.cut
    obtain ⟨b, rest_eq, levels_tail⟩ := ih next
    refine ⟨a ++ b, by rw [stream_eq, rest_eq, List.append_assoc], fun suffix => ?_⟩
    rw [List.append_assoc]
    obtain ⟨out, ran, parents, remaining⟩ := (scan_tail (b ++ suffix)).run
    rw [checkLevels, ran]
    change checkLevels hash ds roots n (d+1) (afterCompression hash ds out.parents)
      out.rest = some suffix
    rw [parents, remaining]
    exact levels_tail suffix

/-- Recover the exact input segment. Running with this segment followed by
any suffix leaves that suffix untouched. -/
theorem cut {hash : Bytes → Digest} {words ds roots stream rest}
    (ok : verify hash words ds roots stream = some rest) :
    ∃ used, stream = used ++ rest ∧
      ∀ suffix, verify hash words ds roots (used ++ suffix) = some suffix :=
  levels_cut ok

/-- Stage 6 checks consecutive tags at the projected address of every input
height group and slot. This bundles the four columns of each such check. -/
def Consistent (words : RootQueryRows.Draws) (ds : InputDigests) : Prop :=
  ∀ group : Group, (CompressedQueries.sorted (queryTag words)).IsChain
    (fun a b => projected words (24 - height group) a = projected words (24 - height group) b →
      inputRow ds group a = inputRow ds group b)

/-- An individual authentication uses one sibling per level and injects the
queried row at each of the five lower heights. -/
def pathRoot (hash : Bytes → Digest) (words : RootQueryRows.Draws) (ds : InputDigests)
    (q : Query) (tree : Tree) (depth : ℕ) (leaf : Digest) : List Digest → Digest
  | [] => leaf
  | sibling :: tail =>
    let parent := hash (parentInput (projected words depth q) leaf sibling)
    let next := match injectedGroup (depth+1) with
      | none => parent
      | some group => hash (parent.toList ++ (inputRow ds group q tree).toList)
    pathRoot hash words ds q tree (depth+1) next tail

private theorem levels_authenticates {hash : Bytes → Digest} {ds : InputDigests} {roots : Row 4}
    {n d : ℕ} {entries : List (FrontierEntry words d)} {stream rest}
    (ok : checkLevels hash ds roots n d entries stream = some rest) (bound : d+n ≤ 24)
    (checked : Consistent words ds) {entry : FrontierEntry words d} (mem : entry ∈ entries)
    (q : Query) (addr : entry.address = projected words d q) (tree : Tree) :
    ∃ path, path.length = n ∧ pathRoot hash words ds q tree d (entry.digest tree) path = roots tree := by
  induction n generalizing d entries stream with
  | zero =>
    simp only [checkLevels] at ok
    split at ok
    · rename_i same
      exact ⟨[], rfl, final_root same mem ▸ rfl⟩
    · cases ok
  | succ n ih =>
    obtain ⟨step, _, next⟩ := Option.bind_eq_some_iff.mp ok
    obtain ⟨parent, hp, parent_addr, sibling, h⟩ := scan_parent step.traversal mem tree
    have projected_addr : parent.address = projected words (d+1) q := by
      rw [parent_addr, addr, projected_parent]
    have current : parent.digest tree =
        hash (parentInput (projected words d q) (entry.digest tree) sibling) := addr ▸ h
    cases active : injectedGroup (d+1) with
    | none =>
      have pm : parent ∈ afterCompression hash ds step.parents := by simpa [afterCompression, active] using hp
      obtain ⟨path, len, root⟩ := ih next (by omega) pm projected_addr
      exact ⟨sibling::path, by simp [len], by simpa [pathRoot, active, ← current] using root⟩
    | some group =>
      have ht := (injected_height active).2
      have depth_eq : 24 - height group = d+1 := by omega
      have agreement := checked group
      rw [depth_eq] at agreement
      have pm : inject hash (inputRow ds group) parent ∈ afterCompression hash ds step.parents := by
        simpa [afterCompression, active] using List.mem_map_of_mem (f := inject hash (inputRow ds group)) hp
      have row := injection_inputs hash (inputRow ds group) parent
        (duplicate_rows _ _ _ agreement) q projected_addr.symm tree
      obtain ⟨path, len, root⟩ := ih next (by omega) pm projected_addr
      exact ⟨sibling::path, by simp [len], by
        simpa [pathRoot, active, ← current, ← row] using root⟩

/-- Every input claim row is authenticated, including the lower rows for a
query whose top row was deduplicated or whose lead was dropped on a merge. -/
theorem all_rows {hash : Bytes → Digest} {words ds roots stream rest}
    (ok : verify hash words ds roots stream = some rest) (checked : Consistent words ds)
    (q : Query) (tree : Tree) :
    ∃ path, path.length = 24 ∧
      pathRoot hash words ds q tree 0 (inputRow ds highestGroup q tree) path = roots tree := by
  obtain impossible | ⟨lead, present, address⟩ :=
    CompressedQueries.retainFirst_covers (projected words 0) none
      (CompressedQueries.sorted_mem (queryTag words) q)
  · cases impossible
  let entry : FrontierEntry words 0 := ⟨projected words 0 lead, lead, rfl, inputRow ds highestGroup lead⟩
  have mem : entry ∈ initial words ds := List.mem_map_of_mem present
  have eq := duplicate_rows words 0 (inputRow ds highestGroup) (checked highestGroup) lead q address
  simpa only [entry, eq] using levels_authenticates ok (by decide) checked mem q address tree

end SealStark.RootInputMmcs

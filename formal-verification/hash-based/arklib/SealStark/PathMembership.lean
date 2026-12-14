import SealStark.PathCounters
import SealStark.PoseidonRows

/-!
# From the direct path equations to a snapshot entry

Use the same input rows to reconstruct the path, its two counters, and
the index in the nullifier key. Poseidon constraints remain local to each
of the 32 permutation rows. No pre-assembled Merkle witness is assumed.
-/

namespace SealStark.PathSchedule.Schedule

open SealPool NoteCommitments
open ShareGates (F)
open DirectRootGate (Trace Words)
open NotePath (Step Gates)

variable {n : Nat} {d : Schedule n} {s : Fin n} {t : Trace} {hash : Input → Digest}

def current (d : Schedule n) (s : Fin n) (t : Trace) (i : Nat) : Digest :=
  if i = 0 then leaf (t (d.nf s)) else PermutationRows.digest (t (d.nf s + i))

private def receives (x : Digest) (u : Step) : Prop :=
  ∀ j, left u.input j - x j + u.bit * ((right u.input j - x j) - (left u.input j - x j)) = 0

private theorem selected (ok : d.Correct) (h : d.Checks s t) (i : Fin 32) :
    receives (d.current s t i.val) (step ok h i) := by
  intro k
  change pick (d.current s t i.val) k (t (d.nf s + i.val + 1) d.bit)
    (t (d.nf s + i.val + 1)) = 0
  by_cases zero : i.val = 0
  · have eq := h.first k
    rw [ok.beginStep, periodic, ok.firstOn, Nat.cast_one, one_mul] at eq
    rw [zero]
    exact eq
  · have start : d.nf s < d.nf s + i.val := by omega
    have stop : d.nf s + i.val < d.input.root.row s := by rw [(ok.bounds s).2]; omega
    have trans := transition_ne ok (lt_of_le_of_lt stop (ok.profile.bounds s).2)
    have active := ok.linkOn s ⟨i.val - 1, by omega⟩
    dsimp only at active
    rw [show d.nf s + 1 + (i.val - 1) = d.nf s + i.val by omega] at active
    have eq := h.rest _ start stop k
    rw [ok.nextStep, periodic, active, Nat.cast_one, one_mul] at eq
    rw [current, ite_eq_right zero]
    exact (mul_eq_zero.mp eq).resolve_left trans

private theorem segment (m : Nat) (x : Nat → Digest) (rows : Fin m → Step)
    (h : ∀ i : Fin m, receives (x i.val) (rows i) ∧ hash (rows i).input = x (i.val + 1))
    {xs : List Step} {r : Digest} (tail : Gates hash (x m) xs r) :
    Gates hash (x 0) (List.ofFn rows ++ xs) r := by
  induction m generalizing x with
  | zero => simpa using tail
  | succ m ih =>
    rw [List.ofFn_succ, List.cons_append]
    refine .link (h 0).1 ?_
    rw [(h 0).2]
    exact ih (fun j => x (j + 1)) (fun i => rows i.succ) (fun i => h i.succ) tail

/-- The hash of each path input is the digest on the very same row.
The next selection equation then fixes one side of the following input. -/
def HashRows (d : Schedule n) (s : Fin n) (t : Trace) (hash : Input → Digest) : Prop :=
  ∀ i, d.nf s < i → i ≤ d.input.root.row s →
    PermutationRows.digest (t i) = hash (PermutationRows.inputs (t i))

theorem path (ok : d.Correct) (h : d.Checks s t) (rows : d.HashRows s t hash) :
    Gates hash (leaf (t (d.nf s))) (List.ofFn (lower ok h) ++ List.ofFn (upper ok h))
      (d.input.root.value s t) := by
  have each : ∀ i : Fin 32, receives (d.current s t i.val) (step ok h i) ∧
      hash (step ok h i).input = d.current s t (i.val + 1) := by
    intro i
    refine ⟨selected ok h i, ?_⟩
    rw [current, ite_eq_right (Nat.succ_ne_zero _), ← Nat.add_assoc]
    exact (rows _ (by omega) (by rw [(ok.bounds s).2]; omega)).symm
  have root : d.current s t 32 = d.input.root.value s t := by
    unfold DirectRootGate.Layout.value
    rw [current, ite_eq_right (by decide : (32 : Nat) ≠ 0), (ok.bounds s).2, ok.digest]
    rfl
  refine segment 16 (d.current s t) (lower ok h)
    (fun i => each ⟨i.val, by omega⟩) ?_
  have last : Gates hash (d.current s t 32) [] (d.input.root.value s t) := by
    rw [root]
    exact .done _
  have rest := segment 16 (fun i => d.current s t (16 + i)) (upper ok h)
    (fun i => each ⟨16 + i.val, by omega⟩) last
  rw [List.append_nil] at rest
  exact rest

/-- Reconstruct the input rows used in the existing owner, nullifier and amount
proofs. The two equalities let a caller connect the same rows to its commitment
hash and snapshot without transporting the position through a type cast. -/
def inputRows (ok : d.Correct) (h : d.Checks s t)
    (input : d.input.Checks s t) {r : Words}
    (link : InputCommitment.Link d.input s t r (leaf (t (d.nf s))))
    (rows : d.HashRows s t hash) {v : Words} (roots : d.input.root.checks s t v)
    {cm root : Digest} (commitment : d.input.commitment (t (d.input.cm s)) = cm)
    (snapshot : d.input.root.root v = root) : NotePath.InputRows hash cm r root where
  dummy := d.input.root.flag s t
  boolean := by
    rcases InputCommitment.Profile.binary ok.profile input with flag | flag <;> simp [flag]
  zero := link.zero
  leaf := leaf (t (d.nf s))
  digest := d.input.root.value s t
  forward := by rw [← commitment]; exact link.forward
  low := List.ofFn (lower ok h)
  high := List.ofFn (upper ok h)
  lowLen := List.length_ofFn
  highLen := List.length_ofFn
  lo := t (d.input.key s) 9
  hi := t (d.input.key s) 10
  midLo := t (d.nf s + 16) d.lo
  midHi := t (d.nf s + 16) d.hi
  lowSteps := lowSteps ok h
  highSteps := highSteps ok h
  path := path ok h rows
  publicGate := by
    intro k
    rw [← snapshot, ← d.input.root.lane]
    exact roots k

def position (d : Schedule n) (s : Fin n) (t : Trace) : Nat :=
  (t (d.input.key s) 9).val + 65536 * (t (d.input.key s) 10).val

/-- Both phases come from the trace. In particular the chosen index is
read from lanes 9 and 10 of the NK input, before any bits are consumed. -/
theorem occupied (ok : d.Correct) (h : d.Checks s t)
    (input : d.input.Checks s t) {r : Words}
    (link : InputCommitment.Link d.input s t r (leaf (t (d.nf s))))
    (H : Hash Digest) (notes : List Note)
    (node : ∀ a b, H.out (.node a b) = hash (pair a b)) (zero : H.zero = 0)
    {v : Words} (roots : d.input.root.checks s t v)
    (snapshot : d.input.root.root v = rootOf H (notes.map (commit hash)))
    (real : d.input.root.flag s t ≠ 1) (rows : d.HashRows s t hash) :
    let index := d.position s t
    let cm := d.input.commitment (t (d.input.cm s))
    (∃ note, notes[index]? = some note ∧ cm = commit hash note) ∨
      NoteAuthentication.SnapshotCollision H hash (notes.map (commit hash)) cm index
        ((List.ofFn (lower ok h) ++ List.ofFn (upper ok h)).map NotePath.sibling) :=
  (inputRows ok h input link rows roots rfl snapshot).occupied H notes node zero
    ((InputCommitment.Profile.binary ok.profile input).resolve_right real) _
    (InputCommitment.Profile.gate ok.profile input)

/-- Discharge the row premise with the 28-round Poseidon equations.
The round constants are parameters, as in the permutation proof. -/
theorem hashRows_of_poseidon (rc : PoseidonRows.Constants)
    (gates : ∀ i, d.nf s < i → i ≤ d.input.root.row s →
      PoseidonRows.Satisfies PoseidonRows.mdsColumn (t i) (PoseidonRows.rounds rc) 16
        (PermutationRows.inputs (t i))) :
    d.HashRows s t (fun x => left (PoseidonRows.permute PoseidonRows.mdsColumn rc x)) :=
  fun i lo hi => PoseidonRows.digest_eq_hash _ _ _ (gates i lo hi)

end SealStark.PathSchedule.Schedule

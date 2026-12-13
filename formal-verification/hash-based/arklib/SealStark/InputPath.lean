import SealStark.InputCommitment

/-! The input commitment reaches the first Merkle row through the nullifier row.
Transact takes one step, consolidation uses an intermediate register at NK. -/

namespace SealStark.InputCommitment

open SealPool NoteCommitments
open ShareGates (F)
open DirectRootGate (Trace Words)

variable {n : Nat} {p : Profile n} {s : Fin n} {t : Trace}

/-- The share registers on the CM row are zero on a dummy. The first eight
words on the NF row hold the commitment on a real input. -/
structure Link (p : Profile n) (s : Fin n) (t : Trace) (r : Words) (leaf : Digest) : Prop where
  zero : ∀ k : Fin 8, p.root.flag s t * r k.val = 0
  forward : NotePath.Forward (p.root.flag s t) (p.commitment (t (p.cm s))) leaf

private theorem cm_active (proof : p.Correct) (slot : Fin n) :
    p.periodic (p.cm slot) p.cmSelect.column = 1 := by
  rw [Profile.periodic, proof.cmOn, Nat.cast_one]

open InputCommitmentData.Transact in
theorem transact_link {slot : Fin 2} (h : transact.Checks slot t)
    (zero : ∀ k, dummyShare k (transact.periodic (transact.cm slot)) (t (transact.cm slot)) = 0)
    (forwarded : ∀ k, forward k (transact.periodic (transact.cm slot))
      (t (transact.cm slot)) (t (transact.cm slot + 1)) = 0) :
    Link transact slot t (fun j => t (transact.cm slot) (registerColumn + j))
      (fun k => t (nfRows.get slot) k.val) := by
  have next : ∀ j, nfRows.get j = transact.cm j + 1 := by decide
  have active : transact.periodic (transact.cm slot) cmSelector = 1 := cm_active transact_correct slot
  have held := (Profile.flag_eq transact_correct h).2
  have z : ∀ k a r, dummyShare k a r =
      a cmSelector * (r dummyColumn * r (registerColumn + k.val)) := by
    intro k a r; fin_cases k <;> rfl
  have f : ∀ k a r u, forward k a r u =
      a cmSelector * ((1 - r dummyColumn) * (u k.val - r (digestColumn + k.val))) := by
    intro k a r u; fin_cases k <;> rfl
  refine ⟨?_, .transact ?_⟩
  · intro k
    have eq := zero k
    rw [z, active, one_mul] at eq
    rw [← held]
    exact eq
  · intro k
    have eq := forwarded k
    rw [f, active, one_mul] at eq
    rw [← held, next]
    exact eq

open InputCommitmentData.Consolidate in
theorem consolidate_link {slot : Fin 8} (h : consolidate.Checks slot t)
    (zero : ∀ k, dummyShare k (consolidate.periodic (consolidate.cm slot))
      (t (consolidate.cm slot)) = 0)
    (forwarded : ∀ k, forward k (consolidate.periodic (consolidate.cm slot))
      (t (consolidate.cm slot)) (t (consolidate.cm slot + 1)) = 0)
    (toLeaf : ∀ k, registerToLeaf k (consolidate.periodic (consolidate.key slot))
      (t (consolidate.key slot)) (t (consolidate.key slot + 1)) = 0) :
    Link consolidate slot t (fun j => t (consolidate.cm slot) (registerColumn + j))
      (fun k => t (nfRows.get slot) k.val) := by
  have nk : ∀ j, consolidate.key j = consolidate.cm j + 1 := by decide
  have nf : ∀ j, nfRows.get j = consolidate.key j + 1 := by decide
  have active : consolidate.periodic (consolidate.cm slot) cmSelector = 1 :=
    cm_active consolidate_correct slot
  have keyOn : consolidate.periodic (consolidate.key slot) keySelector = 1 := by
    change consolidate.periodic (consolidate.key slot) consolidate.keySelect.column = 1
    rw [Profile.periodic, consolidate_correct.keyOn, Nat.cast_one]
  have held := (Profile.flag_eq consolidate_correct h).2
  have z : ∀ k a r, dummyShare k a r =
      a cmSelector * (r dummyColumn * r (registerColumn + k.val)) := by
    intro k a r; fin_cases k <;> rfl
  have f : ∀ k a r u, forward k a r u =
      a cmSelector * ((1 - r dummyColumn) *
        (u (registerColumn + k.val) - r (digestColumn + k.val))) := by
    intro k a r u; fin_cases k <;> rfl
  have bridge : ∀ k a r u, registerToLeaf k a r u =
      a keySelector * (u k.val - r (registerColumn + k.val)) := by
    intro k a r u; fin_cases k <;> rfl
  let reg : Digest := fun k => t (consolidate.key slot) (registerColumn + k.val)
  refine ⟨?_, .consolidate reg ?_ ?_⟩
  · intro k
    have eq := zero k
    rw [z, active, one_mul] at eq
    rw [← held]
    exact eq
  · intro k
    have eq := forwarded k
    rw [f, active, one_mul, ← nk] at eq
    rw [← held]
    exact eq
  · intro k
    have eq := toLeaf k
    rw [bridge, keyOn, one_mul] at eq
    rw [nf]
    exact sub_eq_zero.mp eq

/-- The remaining premises are the path hash and counter equations and the link
from public words to a concrete snapshot. The flag, dummy amount, digest forwarding,
nonzero check and public-root constraints come from the emitted gates above. -/
theorem Link.occupied {r : Words} {leaf : Digest} (link : Link p s t r leaf)
    (proof : p.Correct) (h : p.Checks s t)
    (H : Hash Digest) (notes : List Note) {hash : Input → Digest}
    (node : ∀ a b, H.out (.node a b) = hash (pair a b)) (zero : H.zero = 0)
    {v : Words} (roots : p.root.checks s t v)
    (snapshot : p.root.root v = rootOf H (notes.map (commit hash)))
    (real : p.root.flag s t ≠ 1)
    (low high : List NotePath.Step) (nl : low.length = 16) (nh : high.length = 16)
    {lo hi a b : F} (lc : NotePath.Counters 0 lo hi low a b)
    (hc : NotePath.Counters 0 b a high 0 0)
    (path : NotePath.Gates hash leaf (low ++ high) (p.root.value s t)) :
    let index := lo.val + 65536 * hi.val
    let cm := p.commitment (t (p.cm s))
    (∃ note, notes[index]? = some note ∧ cm = commit hash note) ∨
      NoteAuthentication.SnapshotCollision H hash (notes.map (commit hash))
        cm index ((low ++ high).map NotePath.sibling) := by
  have enabled := (Profile.binary proof h).resolve_right real
  let input : NotePath.PathRows hash (p.commitment (t (p.cm s))) r :=
    ⟨p.root.flag s t, by rw [enabled, zero_mul], link.zero, leaf, p.root.value s t, link.forward,
      low, high, nl, nh, lo, hi, a, b, lc, hc, path⟩
  exact Profile.occupied proof h H notes node zero input
    (Profile.flag_eq proof h).2.symm rfl roots snapshot real

end SealStark.InputCommitment

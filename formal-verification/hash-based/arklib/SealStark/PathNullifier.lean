import SealStark.PathMembership
import SealStark.OrdinaryNullifier

/-! Apply the ordinary-nullifier certificate to the leaf recovered from a
direct trace. The remaining owner and amount rows, key header, publication
route, and the creation of the referenced output are explicit hypotheses. -/

namespace SealStark.PathSchedule.Schedule

open SealPool NoteCommitments
open DirectRootGate (Trace Words)
open PermutationRows (inputs)
open ShareGates (F)

variable {n : Nat} {d : Schedule n} {s : Fin n} {t : Trace} {hash : Input → Digest}

/-- The owner and the published nullifier refer to the very same position
used by the reconstructed Merkle path. Neither the path nor its index is a
separate witness supplied by the caller. -/
theorem ordinary (ok : d.Correct) (h : d.Checks s t) (input : d.input.Checks s t)
    (H : Hash Digest) (notes : List Note)
    (node : ∀ a b, H.out (.node a b) = hash (pair a b)) (zero : H.zero = 0)
    {v : Words} (roots : d.input.root.checks s t v)
    (snapshot : d.input.root.root v = rootOf H (notes.map (commit hash)))
    (real : d.input.root.flag s t ≠ 1) (rows : d.HashRows s t hash)
    {r lanes : Trace} {start : Nat} {asset : Asset} {cm1 : Input}
    (amount : ShareGates.AmountGates r lanes (d.input.cm s) start)
    (note : NoteCommitments.Rows hash cm1 (inputs (t (d.input.cm s))) (r (d.input.cm s)) asset)
    (commitment : d.input.commitment (t (d.input.cm s)) = hash (inputs (t (d.input.cm s))))
    (link : InputCommitment.Link d.input s t (r (d.input.cm s)) (leaf (t (d.nf s))))
    {sk published : Digest} {scope : Fin 5 → F} {refund : Bool} {k : F}
    (owner : OwnerRows.Rows hash sk refund cm1 k)
    (tag : t (d.input.key s) 0 = 0x4e463034)
    (secret : preimage (inputs (t (d.input.key s))) = sk)
    (context : ∀ i : Fin 5, t (d.input.key s) (11 + i.val) = scope i)
    (route : OrdinaryNullifier.Route (hash (inputs (t (d.input.key s)))) (inputs (t (d.nf s)))
      (hash (inputs (t (d.nf s)))) published k)
    (recipient : Digest) (blind : OwnerRows.Blind)
    (created : ∀ m, notes[d.position s t]? = some m →
      m.pre = hash (OwnerRows.block hash (.ordinary recipient) blind)) :
    OrdinaryNullifier.Certified hash scope notes (d.position s t) published sk recipient blind ∨
      NoteAuthentication.SnapshotCollision H hash (notes.map (commit hash))
        (hash (inputs (t (d.input.cm s)))) (d.position s t)
        ((List.ofFn (lower ok h) ++ List.ofFn (upper ok h)).map NotePath.sibling) := by
  let decoded := inputRows ok h input link rows roots commitment snapshot
  have enabled : decoded.dummy = 0 :=
    (InputCommitment.Profile.binary ok.profile input).resolve_right real
  have gate := InputCommitment.Profile.gate ok.profile input
  rw [commitment] at gate
  refine OrdinaryNullifier.certified H hash node zero notes amount note decoded enabled _
    gate owner (nk := inputs (t (d.input.key s))) (nf := inputs (t (d.nf s)))
    ⟨?_, secret, rfl, rfl, context, ?_, route⟩ recipient blind created
  · rw [enabled, zero_mul, add_zero]
    exact tag
  · exact decoded.forward

end SealStark.PathSchedule.Schedule

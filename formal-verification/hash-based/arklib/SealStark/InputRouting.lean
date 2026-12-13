import SealStark.InputOpening
import SealStark.RouteData

/-!
# How an ordinary nullifier reaches its public words

A publication profile specifies the constraints, the ordinary or pending
flag, and the public digest for one slot. Both direct layouts must prove
the route for the same trace that supplied the commitment and index.
-/

namespace SealStark.PathSchedule.Schedule

open ShareGates (F)
open DirectRootGate (Trace Words)
open NoteCommitments (Digest)
open PermutationRows (digest inputs)

variable {n : Nat} {d : Schedule n}

structure Publication (d : Schedule n) where
  base : Nat
  pending : Fin n → Trace → F
  checks : Fin n → Trace → Words → Prop

def Publication.value (p : Publication d) (s : Fin n) (v : Words) : Digest :=
  fun i => v (p.base + 8 * s.val + i.val)

def Publication.Correct (p : Publication d) : Prop :=
  ∀ {s t v}, p.checks s t v →
    OrdinaryNullifier.Route (digest (t (d.input.key s))) (inputs (t (d.nf s)))
      (digest (t (d.nf s))) (p.value s v) (p.pending s t)

end SealStark.PathSchedule.Schedule

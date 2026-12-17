module

public import SealStark.KeccakLog

/-!
First exposure of a root transcript prefix, even when the application
which will use it has not appeared yet. The 596-byte first packet is
distinct from every later transition. All later packets, including
32-byte refill requests, start with the entire preceding digest.
-/

@[expose] public section

namespace SealStark.RootPrefix
open SealPool.OpeningBinding RootDictionary KeccakLog

inductive Chain (H : Hash) : Bytes → List Bytes → Prop where
  | start (x : Bytes) (len : x.length = 596) : Chain H x []
  | step {x p : Bytes} {xs : List Bytes} (prev : Chain H p xs)
    (later : x.length ≠ 596) (lead : side false x = H p) : Chain H x (p::xs)

variable {H : Hash} {x : Bytes} {xs : List Bytes}

/-- The previous packets in a valid chain all occur in the earlier
dictionary in their prescribed order. The log stores newest first. -/
theorem ordered (chain : Chain H x xs) (late early : Log) (d : Digest)
    (safe : Clean (late ++ (x,d)::early))
    (real : ∀ e ∈ late ++ (x,d)::early, H e.1 = e.2)
    (record : ∀ p ∈ xs, p ∈ keys (late ++ (x,d)::early)) :
    xs.Sublist (keys early) := by
  induction chain generalizing late early d with
  | start => exact List.nil_sublist _
  | @step x p xs prev later lead ih =>
    have mark : side false x ∈ marks x := Finset.mem_insert_self ..
    have held := (snapshot H late (x,d) early safe real).2 _ mark
    have hp := held p (record _ (by simp)) lead.symm
    obtain ⟨⟨y,c⟩,mem,eq⟩ := List.mem_map.mp hp
    change y = p at eq
    subst y
    obtain ⟨l,r,rfl⟩ := List.append_of_mem mem
    let l' := late ++ (x,d)::l
    have eq : l' ++ (p,c)::r = late ++ (x,d)::(l ++ (p,c)::r) := by
      simp only [l',List.append_assoc,List.cons_append]
    have rest := ih l' r c (eq.symm ▸ safe) (eq.symm ▸ real)
      (by rw [eq]; exact fun z hz => record _ (List.mem_cons_of_mem _ hz))
    change (p::xs).Sublist (List.map Prod.fst (l ++ (p,c)::r))
    rw [List.map_append,List.map_cons]
    exact (rest.cons_cons p).trans (List.sublist_append_right ..)

/-- Only prior dictionary values and the current raw request are read. -/
def unwind (H : Hash) (prior : List Bytes) : ℕ → Bytes → List Bytes
  | 0,_ => []
  | n+1,x => if x.length = 596 then [] else
      let p := read H prior (side false x)
      p :: unwind H prior n p

private theorem unwind_eq {prior full : List Bytes} (g : Good H prior full)
    (chain : Chain H x xs) (seen : ∀ p ∈ xs, p ∈ prior)
    (fuel : ℕ) (time : xs.length ≤ fuel) : unwind H prior fuel x = xs := by
  induction chain generalizing fuel with
  | start x len => cases fuel <;> simp [unwind,len]
  | @step x p xs prev later lead ih =>
    have mem := seen p (by simp)
    have held : Held H prior full (side false x) := by
      intro z hz h
      exact (g.separate _ hz _ (g.subset _ mem) (h.trans lead)).symm ▸ mem
    have h := lookup g (g.subset _ mem) held lead.symm
    cases fuel with
    | zero => simp at time
    | succ n =>
      have e := ih (fun z hz => seen _ (List.mem_cons_of_mem _ hz)) n (by simpa using time)
      simp only [unwind,later,ite_false,h,e]

/-- Applies to each actual transcript prefix on a clean full history.
A repeated raw key with two claimed histories therefore has the same
antecedents. Checking the phase grammar and decoding field values remain
separate from this raw-byte statement. -/
theorem first_use (chain : Chain H x xs) (late early : Log) (d : Digest)
    (safe : Clean (late ++ (x,d)::early))
    (real : ∀ e ∈ late ++ (x,d)::early, H e.1 = e.2)
    (record : ∀ p ∈ xs, p ∈ keys (late ++ (x,d)::early)) :
    unwind H (keys early) early.length x = xs := by
  have sub := ordered chain late early d safe real record
  apply unwind_eq (snapshot H late (x,d) early safe real).1 chain
  · exact fun _ h => sub.subset h
  · simpa [keys] using sub.length_le

end SealStark.RootPrefix

module

public import SealStark.RootDictionary
public import SealStark.AlphaPrefix

/-!
Bound for a chronological transcript of fresh byte-string queries to one
classical Keccak random oracle. Logs are newest first. Replays use the logged
value and are not new trials. Count all evaluations, including the verifier.
-/

@[expose] public section

namespace SealStark.KeccakLog

open SealPool.OpeningBinding RootDictionary
abbrev Entry := Bytes × Digest
abbrev Log := List Entry

/-- First and last blocks, plus the main root of the 596-byte initial
absorption or the second block of other requests. Covers both children
of every 64-byte Merkle preimage. -/
def marks (x : Bytes) : Finset Digest :=
  {side false x,side false (x.drop (if x.length=596 then 468 else 32)),
   side false (x.drop (x.length-32))}

theorem children (a b : Digest) :
    a ∈ marks (a.toList ++ b.toList) ∧ b ∈ marks (a.toList ++ b.toList) := by
  have id (d : Digest) : side false d.toList = d := by
    apply Vector.toList_inj.mp
    simp [side]
  simp [marks,id]

theorem head (p : Digest) (rest : Bytes) : p ∈ marks (p.toList ++ rest) := by
  have h : side false (p.toList ++ rest) = p := by
    apply Vector.toList_inj.mp
    simp [side]
  simp [marks,h]

theorem main (pre : Bytes) (p : Digest) (post : Bytes)
    (hp : pre.length = 468) (hs : post.length = 96) :
    p ∈ marks (pre ++ (p.toList ++ post)) := by
  have h : side false (p.toList ++ post) = p := by
    apply Vector.toList_inj.mp
    simp [side]
  have e : (pre ++ (p.toList ++ post)).drop 468 = p.toList ++ post := by
    rw [← hp,List.drop_left]
  simp [marks,hp,hs,e,h]

theorem second (pre : Digest) (p : Digest) (post : Bytes) (hs : post.length = 120) :
    p ∈ marks (pre.toList ++ (p.toList ++ post)) := by
  have h : side false (p.toList ++ post) = p := by
    apply Vector.toList_inj.mp
    simp [side]
  simp [marks,hs,h]

theorem last (pre : Bytes) (p : Digest) : p ∈ marks (pre ++ p.toList) := by
  have h : side false p.toList = p := by
    apply Vector.toList_inj.mp
    simp [side]
  simp [marks,h]

def blocked : Log → Finset Digest
  | [] => ∅
  | e::l => insert e.2 (marks e.1 ∪ blocked l)

def Clean : Log → Prop
  | [] => True
  | e::l => e.2 ∉ marks e.1 ∪ blocked l ∧ Clean l
noncomputable instance (l : Log) : Decidable (Clean l) := Classical.propDecidable _

private theorem blocked_of_mem {e : Entry} {l : Log} (mem : e ∈ l) :
    e.2 ∈ blocked l ∧ marks e.1 ⊆ blocked l := by
  induction l with
  | nil => simp at mem
  | cons a l ih =>
    rcases List.mem_cons.mp mem with h | h
    · subst a
      exact ⟨Finset.mem_insert_self ..,fun x hx =>
        Finset.mem_insert_of_mem (Finset.mem_union_left _ hx)⟩
    · obtain ⟨a1,a2⟩ := ih h
      exact ⟨Finset.mem_insert_of_mem (Finset.mem_union_right _ a1),
        fun x hx => Finset.mem_insert_of_mem (Finset.mem_union_right _ (a2 hx))⟩

private theorem suffix (late early : Log) (safe : Clean (late ++ early)) :
    Clean early ∧ blocked early ⊆ blocked (late ++ early) ∧
    ∀ e ∈ late, e.2 ∉ blocked early := by
  induction late with
  | nil => exact ⟨safe,Finset.Subset.refl _,by simp⟩
  | cons a l ih =>
    rw [List.cons_append,Clean] at safe
    obtain ⟨cle,sub,fresh⟩ := ih safe.2
    refine ⟨cle,fun x hx => Finset.mem_insert_of_mem (Finset.mem_union_right _ (sub hx)),?_⟩
    intro e he
    rcases List.mem_cons.mp he with eq | mem
    · subst e
      exact fun b => safe.1 (Finset.mem_union_right _ (sub b))
    · exact fresh _ mem

private theorem different {l : Log} (safe : Clean l) :
    ∀ a ∈ l, ∀ b ∈ l, a.2 = b.2 → a.1 = b.1 := by
  induction l with
  | nil => simp
  | cons x l ih =>
    rw [Clean] at safe
    have clash (b) (hb : b ∈ l) (h : x.2 = b.2) : False :=
      safe.1 (Finset.mem_union_right _ (h.symm ▸ (blocked_of_mem hb).1))
    intro a ha b hb eq
    rcases List.mem_cons.mp ha with h | h <;> rcases List.mem_cons.mp hb with u | u
    · rw [h,u]
    · subst a; exact (clash b u eq).elim
    · subst b; exact (clash a h eq.symm).elim
    · exact ih safe.2 a h b u eq

def keys (l : Log) := l.map Prod.fst

/-- A single clean full history gives a usable dictionary at every
commitment exposure, not merely at a cutoff selected in advance. -/
theorem snapshot (H : Hash) (late : Log) (stage : Entry) (early : Log)
    (safe : Clean (late ++ stage::early))
    (real : ∀ e ∈ late ++ stage::early, H e.1 = e.2) :
    Good H (keys early) (keys (late ++ stage::early)) ∧
    ∀ d ∈ marks stage.1, Held H (keys early) (keys (late ++ stage::early)) d := by
  obtain ⟨cl,_,later⟩ := suffix late (stage::early) safe
  rw [Clean] at cl
  have frozen {d} (hd : d ∈ marks stage.1 ∪ blocked early) :
      Held H (keys early) (keys (late ++ stage::early)) d := by
    intro x hx eq
    obtain ⟨e,mem,rfl⟩ := List.mem_map.mp hx
    have he : e.2 = d := (real _ mem).symm.trans eq
    rcases List.mem_append.mp mem with hl | hr
    · exact (later e hl (Finset.mem_insert_of_mem (he.symm ▸ hd))).elim
    · rcases List.mem_cons.mp hr with h | h
      · subst e; exact (cl.1 (he.symm ▸ hd)).elim
      · exact List.mem_map.mpr ⟨e,h,rfl⟩
  refine ⟨⟨?_,?_,?_⟩,fun _ hd => frozen (Finset.mem_union_left _ hd)⟩
  · intro x hx
    obtain ⟨e,mem,rfl⟩ := List.mem_map.mp hx
    exact List.mem_map.mpr ⟨e,List.mem_append_right _ (List.mem_cons_of_mem _ mem),rfl⟩
  · intro x hx y hy e
    obtain ⟨a,ha,rfl⟩ := List.mem_map.mp hx
    obtain ⟨b,hb,rfl⟩ := List.mem_map.mp hy
    exact different safe a ha b hb ((real _ ha).symm.trans (e.trans (real _ hb)))
  · intro a b h
    obtain ⟨e,mem,eq⟩ := List.mem_map.mp h
    have sub := (blocked_of_mem mem).2
    rw [eq] at sub
    exact ⟨frozen (Finset.mem_union_right _ (sub (children a b).1)),
      frozen (Finset.mem_union_right _ (sub (children a b).2))⟩

theorem size (l : Log) : (blocked l).card ≤ 4*l.length := by
  have inc (x : Bytes) (s : Finset Digest) : (marks x ∪ s).card ≤ 3+s.card := by
    have small : (marks x).card ≤ 3 := by
      unfold marks
      apply (Finset.card_insert_le ..).trans
      apply Nat.succ_le_succ
      apply (Finset.card_insert_le ..).trans
      simp
    exact (Finset.card_union_le ..).trans (Nat.add_le_add small (le_refl _))
  induction l with
  | nil => simp [blocked]
  | cons e l ih =>
    rw [blocked,List.length_cons]
    have h := inc e.1 (blocked l)
    exact (Finset.card_insert_le ..).trans (by omega)

end SealStark.KeccakLog

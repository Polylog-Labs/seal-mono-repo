import SealStark.NotePath

/-! Spending-key authorization from the PK, PAIR, PRE and pending-nullifier
rows. The hash takes the sixteen field lanes absorbed by the direct AIR. -/
namespace SealStark.OwnerRows

open ShareGates (F)
open NoteCommitments

abbrev Blind := Fin 7 → F

def tagged (tag : F) (owner : Digest) (blind : Blind) : Input :=
  Fin.cons tag (Fin.append owner blind)

def blind (v : Input) : Blind := fun i => v (Fin.succ (Fin.natAdd 8 i))

private theorem fields (v : Input) :
    tagged (v 0) (preimage v) (blind v) = v := by
  funext j
  fin_cases j <;> rfl

theorem tagged_owner (t : F) (a : Digest) (b : Blind) :
    preimage (tagged t a b) = a := by
  funext j
  fin_cases j <;> rfl

def pk (hash : Input → Digest) (sk : Digest) := hash (tagged 0x504b3034 sk 0)

inductive Owner where
  | ordinary (recipient : Digest)
  | pending (recipient refund : Digest)

def kind : Owner → F
  | .ordinary _ => 0
  | .pending _ _ => 1

def block (hash : Input → Digest) (o : Owner) (b : Blind) : Input :=
  match o with
  | .ordinary p => tagged 0x50524534 p b
  | .pending p q => tagged 0x50454e35 (hash (pair p q)) b

def permits (p : Digest) (refund : Bool) : Owner → Prop
  | .ordinary a => a = p
  | .pending a b => (if refund then b else a) = p

def flag (v : Bool) : F := if v then 1 else 0

structure PublicKeyRow (input : Input) (sk : Digest) : Prop where
  tag : input 0 = 0x504b3034
  secret : preimage input = sk
  pad : blind input = 0

private theorem PublicKeyRow.output {input sk} (h : PublicKeyRow input sk) (hash : Input → Digest) :
    hash input = pk hash sk := by
  exact congrArg hash (by simpa only [h.tag,h.secret,h.pad] using (fields input).symm)

/-- Equations on consecutive active rows. In transact the secret lanes are
those of NK, and the public refund bit selects the pending owner. Consolidation
reads the key register and supports the ordinary precommitment. -/
inductive Rows (hash : Input → Digest) (sk : Digest) (refund : Bool) (cm1 : Input) : F → Prop where
  | transact (key both pre nkp : Input) (k : F) (keyRow : PublicKeyRow key sk)
      (kind : k*(k-1) = 0)
      (recipient : ∀ i, (1-k*flag refund)*(left both i-hash key i) = 0)
      (refundKey : ∀ i, (k*flag refund)*(right both i-hash key i) = 0)
      (select : ∀ i, preimage pre i = left both i+k*(hash both i-left both i))
      (tag : pre 0 = 0x50524534+k*(0x50454e35-0x50524534))
      (toNKP : preimage nkp = hash pre) (toCM1 : preimage cm1 = preimage nkp) : Rows hash sk refund cm1 k
  | consolidate (key pre : Input) (keyRow : PublicKeyRow key sk)
      (chain : preimage pre = hash key) (tag : pre 0 = 0x50524534)
      (toCM1 : preimage cm1 = hash pre) : Rows hash sk refund cm1 0

theorem opens {hash sk refund cm1 k} (rows : Rows hash sk refund cm1 k) :
    ∃ o b, kind o = k ∧ permits (pk hash sk) refund o ∧ preimage cm1 = hash (block hash o b) := by
  cases rows with
  | consolidate key pre keyRow chain tag link =>
    refine ⟨.ordinary (pk hash sk), blind pre, rfl, rfl, link.trans (congrArg hash ?_)⟩
    simpa only [tag,chain,keyRow.output hash,block] using (fields pre).symm
  | transact key both pre nkp k keyRow kind recipient refundKey select tag toNKP toCM1 =>
    have link := toCM1.trans toNKP
    have repr : pair (left both) (right both) = both := pair_ext (read_left ..) (read_right ..)
    rcases mul_eq_zero.mp kind with zero | one
    · subst k
      have owner : left both = hash key := funext fun i => sub_eq_zero.mp (by simpa using recipient i)
      have addr : preimage pre = left both := funext fun i => by simpa using select i
      refine ⟨.ordinary (left both),blind pre, rfl, owner.trans (keyRow.output hash),link.trans (congrArg hash ?_)⟩
      simpa [tag,addr,block] using (fields pre).symm
    · obtain rfl := sub_eq_zero.mp one
      have addr : preimage pre = hash both := funext fun i => by simpa using select i
      refine ⟨.pending (left both) (right both),blind pre,rfl,?_,link.trans (congrArg hash ?_)⟩
      · cases refund with
        | false => exact (funext fun i => sub_eq_zero.mp (by simpa [flag] using recipient i)).trans (keyRow.output hash)
        | true => exact (funext fun i => sub_eq_zero.mp (by simpa [flag] using refundKey i)).trans (keyRow.output hash)
      · simpa [block,repr,tag,addr] using (fields pre).symm

/-- Two different inputs among the creator's and spender's ownership hashes. -/
def calls (hash : Input → Digest) (o : Owner) (b : Blind) : List Input :=
  block hash o b :: match o with
    | .ordinary _ => []
    | .pending p q => [pair p q]

def Conflicting (hash : Input → Digest) (o c : Owner) (b d : Blind) : Prop :=
  ∃ x ∈ calls hash o b, ∃ y ∈ calls hash c d, x ≠ y ∧ hash x = hash y

private theorem binding (hash : Input → Digest) (o c : Owner) (b d : Blind)
    (same : hash (block hash o b) = hash (block hash c d)) :
    o = c ∨ Conflicting hash o c b d := by
  classical
  by_cases eq : block hash o b = block hash c d
  · have tag := congrFun eq 0
    have lane := congrArg preimage eq
    cases o with
    | ordinary a =>
      cases c with
      | ordinary e => exact Or.inl (congrArg Owner.ordinary (by simpa only [block,tagged_owner] using lane))
      | pending e f => exact False.elim ((by decide : (0x50524534:F) ≠ 0x50454e35) tag)
    | pending a b' =>
      cases c with
      | ordinary e => exact False.elim ((by decide : (0x50454e35:F) ≠ 0x50524534) tag)
      | pending e f =>
        by_cases pairs : pair a b' = pair e f
        · exact Or.inl (congrArg₂ Owner.pending (by simpa only [read_left] using congrArg left pairs)
            (by simpa only [read_right] using congrArg right pairs))
        · exact Or.inr ⟨_,by simp [calls],_,by simp [calls],pairs,by simpa only [block,tagged_owner] using lane⟩
  · exact Or.inr ⟨_,List.mem_cons_self ..,_,List.mem_cons_self ..,eq,same⟩

/-- At the same precommitment, the selected recipient/refund key belongs to the
spender, or the ownership calls on the two openings give a concrete collision. -/
theorem authorized {hash sk refund cm1 k} (rows : Rows hash sk refund cm1 k)
    (creator : Owner) (d : Blind) (created : preimage cm1 = hash (block hash creator d)) :
    (kind creator = k ∧ permits (pk hash sk) refund creator) ∨
      ∃ o b, kind o = k ∧ permits (pk hash sk) refund o ∧
        preimage cm1 = hash (block hash o b) ∧ Conflicting hash o creator b d := by
  obtain ⟨o,b,kEq,key,openEq⟩ := opens rows
  rcases binding hash o creator b d (openEq.symm.trans created) with rfl | collision
  · exact Or.inl ⟨kEq,key⟩
  · exact Or.inr ⟨o,b,kEq,key,openEq,collision⟩

/-- Collision witnesses are restricted to hashes compared for the note at the
authenticated index or to the two openings of its ownership precommitment. -/
def Discrepancy (hash : Input → Digest) (m : Note) (creator : Owner) (d : Blind) :=
  (∃ n, commit hash n = commit hash m ∧ Collision hash n m) ∨
    ∃ o b, m.pre = hash (block hash o b) ∧ Conflicting hash o creator b d

def AtLeaf (hash : Input → Digest) (notes : List Note) (pos : Nat) (creator : Owner) (d : Blind)
    (result : Note → Prop) : Prop :=
  ∃ m, notes[pos]? = some m ∧ (result m ∨ Discrepancy hash m creator d)

/-- Compare two certified properties of the same leaf in append-only snapshots. -/
theorem AtLeaf.append {hash notes suffix pos creator d} {P Q : Note → Prop}
    (a : AtLeaf hash notes pos creator d P) (b : AtLeaf hash (notes ++ suffix) pos creator d Q) :
    AtLeaf hash notes pos creator d (fun m => P m ∧ Q m) := by
  obtain ⟨m,hm,left⟩ := a
  obtain ⟨m',hm',right⟩ := b
  have inside : pos < notes.length := by
    by_contra! outside
    simp [List.getElem?_eq_none outside] at hm
  rw [List.getElem?_append_left inside, hm] at hm'
  cases Option.some.inj hm'
  exact ⟨m,hm,left.elim (fun hp => right.imp (And.intro hp) id) Or.inr⟩

theorem AtLeaf.map {hash notes pos creator d} {P Q : Note → Prop}
    (a : AtLeaf hash notes pos creator d P) (f : ∀ m, P m → Q m) :
    AtLeaf hash notes pos creator d Q := by
  obtain ⟨m,hm,h⟩ := a
  exact ⟨m,hm,h.imp (f m) id⟩

/-- An enabled input satisfying the nonzero gate selects the creator's
key at an occupied index, or the compared commitment, ownership or Merkle
path calls exhibit a collision. -/
theorem authorized_at (H : SealPool.Hash Digest) (hash : Input → Digest)
    (node : ∀ a b, H.out (.node a b) = hash (pair a b)) (zero : H.zero = 0)
    (notes : List Note) {sk refund cm1 cm asset k} {r lanes : ShareGates.Trace} {row start : Nat}
    (ownerRows : Rows hash sk refund cm1 k)
    (amountRows : ShareGates.AmountGates r lanes row start)
    (noteRows : NoteCommitments.Rows hash cm1 cm (r row) asset)
    (v : NotePath.InputRows hash (hash cm) (r row) (SealPool.rootOf H (notes.map (commit hash))))
    (enabled : v.dummy = 0) (weights : Digest)
    (gate : NotePath.CommitmentGate (hash cm) weights v.dummy)
    (creator : Owner) (d : Blind)
    (created : ∀ m, notes[v.position]? = some m → m.pre = hash (block hash creator d)) :
    AtLeaf hash notes v.position creator d (fun m => kind creator = k ∧ permits (pk hash sk) refund creator ∧
      commit hash m = hash cm ∧ m.pre = preimage cm1) ∨
      NoteAuthentication.SnapshotCollision H hash (notes.map (commit hash)) (hash cm) v.position v.siblings := by
  rcases v.occupied H notes node zero enabled weights gate with ⟨m, actual, leaf⟩ | collision
  · obtain ⟨n, _, pre, _, _, cmEq⟩ := NoteCommitments.opens amountRows noteRows
    refine Or.inl ⟨m,actual,?_⟩
    rcases commitment_binding hash n m (cmEq.trans leaf) with rfl | col
    · rcases authorized ownerRows creator d (pre.symm.trans (created n actual)) with key | col
      · exact Or.inl ⟨key.1,key.2,cmEq,pre⟩
      · obtain ⟨o,b,_,_,op,c⟩ := col
        exact Or.inr (Or.inr ⟨o,b,pre.trans op,c⟩)
    · exact Or.inr (Or.inl ⟨n,cmEq.trans leaf,col⟩)
  · exact Or.inr collision

end SealStark.OwnerRows

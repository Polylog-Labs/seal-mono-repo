import SealStark.OwnerRows

/-! Ordinary-note nullifiers on the transact and consolidation schedules. -/
namespace SealStark.OrdinaryNullifier

open NoteCommitments
open ShareGates (F)

def keyBlock (sk : Digest) (scope : Fin 5 → F) (lo hi : F) : Input :=
  ![0x4e463034,sk 0,sk 1,sk 2,sk 3,sk 4,sk 5,sk 6,sk 7,lo,hi,
    scope 0,scope 1,scope 2,scope 3,scope 4]

def publicValue (hash : Input → Digest) (n : Note) (sk : Digest) (scope : Fin 5 → F) (pos : Nat) : Digest :=
  hash (pair (commit hash n) (hash (keyBlock sk scope ((pos % 65536 : Nat) : F) ((pos / 65536 : Nat) : F))))

/-- The direct transact NK register is carried across seven transitions to
NF. Consolidation feeds NK directly into NF and selects a public digest using
its eight periodic coefficients. Both layouts use the same secret lanes as PK. -/
inductive Route (nkOut : Digest) (nf : Input) (nfOut published : Digest) (k : F) : Prop where
  | transact (reg : Fin 8 → Digest) (selectKey : ∀ j, (1-k)*(reg 0 j-nkOut j) = 0)
      (carry : ∀ i : Fin 7, reg i.succ = reg i.castSucc)
      (key : right nf = reg 7) (publish : nfOut = published)
  | consolidate (publicWords : Fin 8 → Digest) (i : Fin 8) (alpha : Fin 8 → F)
      (active : ∀ j, alpha j = if j = i then 1 else 0)
      (selectWord : ∀ lane, nfOut lane = ∑ j, alpha j * publicWords j lane)
      (key : right nf = nkOut) (publish : publicWords i = published)

private theorem Route.ordinary {nkOut nf nfOut published} (r : Route nkOut nf nfOut published 0) :
    right nf = nkOut ∧ nfOut = published := by
  cases r with
  | transact reg selected carry key pub =>
    have start : reg 0 = nkOut := funext fun i => sub_eq_zero.mp (by simpa using selected i)
    have all (i : Fin 8) : reg i = reg 0 := Fin.induction rfl (fun i h => (carry i).trans h) i
    exact ⟨key.trans ((all 7).trans start),pub⟩
  | consolidate words i alpha active eq key pub =>
    refine ⟨key,Eq.trans (funext fun lane => ?_) pub⟩
    simpa [active] using eq lane

structure Rows (hash : Input → Digest) (scope : Fin 5 → F) (nk cm nf : Input) (sk : Digest)
    (lo hi k d : F) (published : Digest) : Prop where
  tag : nk 0 = 0x4e463034+d*(0x4e464434-0x4e463034)
  secret : preimage nk = sk
  low : nk 9 = lo
  high : nk 10 = hi
  scopeLane : ∀ i : Fin 5, nk ⟨11+i.val,by omega⟩ = scope i
  cmLink : NotePath.Forward d (hash cm) (left nf)
  route : Route (hash nk) nf (hash nf) published k

private theorem Rows.output {hash scope nk cm nf sk lo hi published} (r : Rows hash scope nk cm nf sk lo hi 0 0 published) :
    published = hash (pair (hash cm) (hash (keyBlock sk scope lo hi))) := by
  obtain ⟨key,pub⟩ := r.route.ordinary
  have enc : nk = keyBlock sk scope lo hi := by
    rw [← r.secret]
    have tag : nk 0 = 0x4e463034 := by simpa using r.tag
    funext i
    fin_cases i <;> first | rfl | exact tag | exact r.low | exact r.high | exact r.scopeLane 0 |
      exact r.scopeLane 1 | exact r.scopeLane 2 | exact r.scopeLane 3 | exact r.scopeLane 4
  apply pub.symm.trans (congrArg hash ?_)
  exact pair_ext (r.cmLink.enabled.trans (read_left ..).symm)
    ((key.trans (congrArg hash enc)).trans (read_right ..).symm)

def Certified (hash : Input → Digest) (scope : Fin 5 → F) (notes : List Note) (pos : Nat)
    (published sk recipient : Digest) (d : OwnerRows.Blind) : Prop :=
  OwnerRows.AtLeaf hash notes pos (.ordinary recipient) d (fun m =>
    recipient = OwnerRows.pk hash sk ∧ published = publicValue hash m sk scope pos)

theorem certified (H : SealPool.Hash Digest) (hash : Input → Digest)
    (node : ∀ a b, H.out (.node a b) = hash (pair a b)) (zero : H.zero = 0)
    (notes : List Note) {scope nk cm1 cm nf asset published sk refund k} {r lanes : ShareGates.Trace} {row start : Nat}
    (amountRows : ShareGates.AmountGates r lanes row start)
    (noteRows : NoteCommitments.Rows hash cm1 cm (r row) asset)
    (v : NotePath.InputRows hash (hash cm) (r row) (SealPool.rootOf H (notes.map (commit hash))))
    (enabled : v.dummy = 0) (weights : Digest)
    (gate : NotePath.CommitmentGate (hash cm) weights v.dummy)
    (ownerRows : OwnerRows.Rows hash sk refund cm1 k)
    (nfRows : Rows hash scope nk cm nf sk v.lo v.hi k v.dummy published)
    (recipient : Digest) (d : OwnerRows.Blind)
    (created : ∀ m, notes[v.position]? = some m → m.pre = hash (OwnerRows.block hash (.ordinary recipient) d)) :
    Certified hash scope notes v.position published sk recipient d ∨
      NoteAuthentication.SnapshotCollision H hash (notes.map (commit hash)) (hash cm) v.position v.siblings := by
  have auth := OwnerRows.authorized_at H hash node zero notes ownerRows amountRows noteRows v enabled weights gate
    _ d created
  apply auth.imp (fun evidence => evidence.map ?_) id
  rintro m ⟨kind,key,cmEq,_⟩
  change (0 : F) = k at kind
  rw [← kind,enabled] at nfRows
  refine ⟨key,nfRows.output.trans ?_⟩
  exact congrArg hash (congrArg₂ pair cmEq.symm (congrArg hash (by rw [v.index_words.1,v.index_words.2])))

/-- Equality of ordinary owner keys binds the secret absorbed by NK, or the
actual two PK blocks give a collision. This also covers crossing from one
direct circuit to the other between snapshots. -/
theorem same_leaf {hash scope notes suffix pos p q sk sk' recipient d}
    (a : Certified hash scope notes pos p sk recipient d)
    (b : Certified hash scope (notes ++ suffix) pos q sk' recipient d) :
    p = q ∨
      (OwnerRows.tagged 0x504b3034 sk 0 ≠ OwnerRows.tagged 0x504b3034 sk' 0 ∧
        OwnerRows.pk hash sk = OwnerRows.pk hash sk') ∨
      ∃ m, notes[pos]? = some m ∧ OwnerRows.Discrepancy hash m (.ordinary recipient) d := by
  obtain ⟨m,hm,⟨⟨key,first⟩,⟨other,second⟩⟩ | bad⟩ := OwnerRows.AtLeaf.append a b
  · by_cases eq : sk = sk'
    · subst sk'; exact Or.inl (first.trans second.symm)
    · refine Or.inr (Or.inl ⟨fun blocks => eq ?_,key.symm.trans other⟩)
      exact (OwnerRows.tagged_owner ..).symm.trans ((congrArg preimage blocks).trans (OwnerRows.tagged_owner ..))
  · exact Or.inr (Or.inr ⟨m,hm,bad⟩)

end SealStark.OrdinaryNullifier

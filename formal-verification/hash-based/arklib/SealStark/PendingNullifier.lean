import SealStark.OwnerRows

/-! Public nullifiers of enabled pending inputs in the transact AIR. -/
namespace SealStark.PendingNullifier

open NoteCommitments
open ShareGates (F)

abbrev Scope := Fin 5 → F

def keyBlock (pre : Digest) (scope : Scope) (lo hi : F) : Input :=
  ![0x4e465035,pre 0,pre 1,pre 2,pre 3,pre 4,pre 5,pre 6,pre 7,
    scope 0,scope 1,scope 2,scope 3,scope 4,lo,hi]

def publicValue (hash : Input → Digest) (n : Note) (scope : Scope) (pos : Nat) : Digest :=
  hash (pair (commit hash n) (hash (keyBlock n.pre scope ((pos % 65536 : Nat) : F) ((pos / 65536 : Nat) : F))))

/-- The four C registers correspond to NKP, CM1, CM and NF in that order. -/
structure Rows (hash : Input → Digest) (scope : Scope) (nk cm1 cm nf : Input)
    (lo hi k d : F) (published : Digest) where
  tag : nk 0 = 0x4e465035
  scopeLane : ∀ i : Fin 5, nk ⟨9+i.val,by omega⟩ = scope i
  low : nk 14 = lo
  high : nk 15 = hi
  pre : preimage cm1 = preimage nk
  reg : Fin 4 → Digest
  pendingKey : ∀ j, k*(reg 0 j - hash nk j) = 0
  keep : ∀ i : Fin 3, reg i.succ = reg i.castSucc
  key : right nf = reg 3
  leaf : ∀ j, (1-d)*(left nf j-hash cm j) = 0
  publicGate : hash nf = published

private theorem Rows.encoding {hash scope nk cm1 cm nf lo hi k d published}
    (g : Rows hash scope nk cm1 cm nf lo hi k d published) :
    nk = keyBlock (preimage cm1) scope lo hi := by
  rw [g.pre]
  funext i
  fin_cases i <;> first | rfl | exact g.tag | exact g.low | exact g.high | exact g.scopeLane 0 | exact g.scopeLane 1 | exact g.scopeLane 2 | exact g.scopeLane 3 | exact g.scopeLane 4

private theorem Rows.output {hash scope nk cm1 cm nf lo hi published}
    (g : Rows hash scope nk cm1 cm nf lo hi 1 0 published) :
    published = hash (pair (hash cm) (hash (keyBlock (preimage cm1) scope lo hi))) := by
  have reg : g.reg 0 = hash nk := funext fun j => sub_eq_zero.mp (by simpa using g.pendingKey j)
  have leftEq : left nf = hash cm := funext fun j => sub_eq_zero.mp (by simpa using g.leaf j)
  have rightEq := g.key.trans ((g.keep 2).trans ((g.keep 1).trans ((g.keep 0).trans reg)))
  have lanes := pair_ext (leftEq.trans (read_left ..).symm) (rightEq.trans (read_right ..).symm)
  exact g.publicGate.symm.trans (congrArg hash (lanes.trans (congrArg (pair (hash cm)) (congrArg hash g.encoding))))

def Certified (hash : Input → Digest) (scope : Scope) (notes : List Note) (pos : Nat)
    (published spender : Digest) (refund : Bool) (creator : OwnerRows.Owner) (d : OwnerRows.Blind) : Prop :=
  OwnerRows.AtLeaf hash notes pos creator d (fun m =>
    OwnerRows.permits spender refund creator ∧ published = publicValue hash m scope pos)

/-- For a creator's pending note, the ownership rows force the pending flag.
The enabled NF row then publishes the digest of the note and its scoped,
indexed key. The spender is selected by the public refund bit. -/
theorem certified (H : SealPool.Hash Digest) (hash : Input → Digest)
    (node : ∀ a b, H.out (.node a b) = hash (pair a b)) (zero : H.zero = 0)
    (notes : List Note) {scope nk cm1 cm nf asset published sk refund k} {r lanes : ShareGates.Trace} {row start : Nat}
    (amountRows : ShareGates.AmountGates r lanes row start)
    (noteRows : NoteCommitments.Rows hash cm1 cm (r row) asset)
    (v : NotePath.InputRows hash (hash cm) (r row) (SealPool.rootOf H (notes.map (commit hash))))
    (enabled : v.dummy = 0) (weights : Digest)
    (gate : NotePath.CommitmentGate (hash cm) weights v.dummy)
    (ownerRows : OwnerRows.Rows hash sk refund cm1 k)
    (nfRows : Rows hash scope nk cm1 cm nf v.lo v.hi k v.dummy published)
    (recipient refundKey : Digest) (d : OwnerRows.Blind)
    (created : ∀ m, notes[v.position]? = some m → m.pre = hash (OwnerRows.block hash (.pending recipient refundKey) d)) :
    Certified hash scope notes v.position published (OwnerRows.pk hash sk) refund (.pending recipient refundKey) d ∨
      NoteAuthentication.SnapshotCollision H hash (notes.map (commit hash)) (hash cm) v.position v.siblings := by
  have auth := OwnerRows.authorized_at H hash node zero notes ownerRows amountRows noteRows v enabled weights gate
    _ d created
  apply auth.imp (fun evidence => evidence.map ?_) id
  rintro m ⟨kind,key,cmEq,pre⟩
  change (1 : F) = k at kind
  rw [← kind,enabled] at nfRows
  refine ⟨key,nfRows.output.trans ?_⟩
  exact congrArg hash (congrArg₂ pair cmEq.symm (congrArg hash (by rw [pre,v.index_words.1,v.index_words.2])))

/-- An appended suffix preserves the public nullifier for the same pending
leaf. The claim and refund may use different spending secrets. -/
theorem claim_refund {hash scope notes suffix pos claim refund claimant refunder recipient refundKey d}
    (a : Certified hash scope notes pos claim claimant false (.pending recipient refundKey) d)
    (b : Certified hash scope (notes ++ suffix) pos refund refunder true (.pending recipient refundKey) d) :
    (claim = refund ∧ recipient = claimant ∧ refundKey = refunder) ∨
      ∃ m, notes[pos]? = some m ∧ OwnerRows.Discrepancy hash m (.pending recipient refundKey) d := by
  obtain ⟨m,hm,⟨⟨key,same⟩,⟨other,also⟩⟩ | bad⟩ := OwnerRows.AtLeaf.append a b
  · exact Or.inl ⟨same.trans also.symm,key,other⟩
  · exact Or.inr ⟨m,hm,bad⟩

end SealStark.PendingNullifier

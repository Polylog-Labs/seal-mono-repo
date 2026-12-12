import SealStark.NoteAuthentication

/-! The membership and index-carry gates active on each enabled input's
32 path rows. Extract the semantic membership path and the two index words
from those same rows. -/

namespace SealStark.NotePath

open SealPool NoteCommitments
open ShareGates (F)

structure Step where
  input : Input
  bit : F
  boolean : bit * (bit-1) = 0

def direction (s : Step) : Nat := if s.bit = 1 then 1 else 0

private theorem cases_bit (s : Step) : s.bit = 0 ∨ s.bit = 1 :=
  (mul_eq_zero.mp s.boolean).imp_right sub_eq_zero.mp

private theorem cast_direction (s : Step) : (direction s : F) = s.bit := by
  rcases cases_bit s with e | e <;> simp [direction,e]

def index : List Step → Nat
  | [] => 0
  | s::ss => direction s + 2 * index ss

private theorem index_bound (ss : List Step) : index ss < 2^ss.length := by
  induction ss with
  | nil => decide
  | cons s ss ih =>
    have hb : direction s < 2 := by unfold direction; split <;> decide
    simp only [index,List.length_cons,pow_succ]; omega

private theorem index_append (a b : List Step) : index (a ++ b) = index a + 2^a.length*index b := by
  induction a with
  | nil => simp [index]
  | cons s ss ih =>
    simp only [List.cons_append,index,ih,List.length_cons,pow_succ]
    ring

def sibling (s : Step) : Digest := if s.bit = 1 then left s.input else right s.input

/-- Direction selection is the AIR equation evaluated independently on the
eight lanes. The first row takes its current node from NF. Each subsequent
row takes it from the preceding permutation result. -/
inductive Gates (hash : Input → Digest) : Digest → List Step → Digest → Prop where
  | done (x) : Gates hash x [] x
  | link {x s xs root} (pick : ∀ j,
      (left s.input j - x j) + s.bit * ((right s.input j - x j) - (left s.input j - x j)) = 0)
      (tail : Gates hash (hash s.input) xs root) : Gates hash x (s::xs) root

/-- One 16-level counter phase. The other register is kept while the
active register subtracts one weighted bit per transition. The high
phase swaps the two registers and restarts the weight at one. -/
inductive Counters : Nat → F → F → List Step → F → F → Prop where
  | done (n x y) : Counters n x y [] x y
  | step {n x y u v s xs a b} (takeBit : u - x + (2:F)^n*s.bit = 0)
      (keep : v - y = 0) (tail : Counters (n+1) u v xs a b) : Counters n x y (s::xs) a b

theorem Counters.words {n x y xs a b} (g : Counters n x y xs a b) :
    x = a+(2:F)^n*(index xs : F) ∧ y = b := by
  induction g with
  | done => simp [index]
  | @step n x y u v s xs a b takeBit keep tail ih =>
    obtain ⟨hu,hv⟩ := ih
    constructor
    · simp only [index,Nat.cast_add,Nat.cast_mul,Nat.cast_ofNat,cast_direction]
      rw [pow_succ] at hu
      linear_combination hu - takeBit
    · exact (sub_eq_zero.mp keep).symm.trans hv

private theorem path_climbs (H : Hash Digest) (hash : Input → Digest)
    (node : ∀ a b, H.out (.node a b) = hash (pair a b)) {x xs root} (g : Gates hash x xs root) :
    climb H x (index xs) (xs.map sibling) = root := by
  induction g with
  | done => rfl
  | @link x s xs root pick tail ih =>
    have nx : (index (s::xs))/2 = index xs := by
      have hb : direction s < 2 := by unfold direction; split <;> decide
      simp [index,Nat.add_mul_div_left,Nat.div_eq_of_lt hb]
    have order : H.out (pathBlock x (sibling s) (index (s::xs))) = hash s.input := by
      rcases cases_bit s with e | e
      · have l : left s.input = x := funext fun j => sub_eq_zero.mp (by simpa [e] using pick j)
        simp [pathBlock,index,direction,e,sibling,node]
        apply congrArg hash
        apply NoteCommitments.pair_ext ((read_left ..).trans l.symm) (read_right ..)
      · have r : right s.input = x := funext fun j => sub_eq_zero.mp (by
          have := pick j
          rw [e,one_mul] at this
          linear_combination this)
        have odd : index (s::xs)%2 ≠ 0 := by simp [index,direction,e,Nat.add_mod]
        simp [pathBlock,odd,sibling,e,node]
        exact congrArg hash (NoteCommitments.pair_ext (read_left ..) ((read_right ..).trans r.symm))
    simpa only [List.map_cons,climb,nx,order] using ih

private theorem counter_values (low high : List Step) (nl : low.length = 16) (nh : high.length = 16)
    {lo hi midLo midHi : F} (lc : Counters 0 lo hi low midLo midHi)
    (hc : Counters 0 midHi midLo high 0 0) : lo.val = index low ∧ hi.val = index high := by
  obtain ⟨l,lh⟩ := lc.words
  obtain ⟨h,hl⟩ := hc.words
  simp only [pow_zero,one_mul,zero_add] at *
  rw [hl,zero_add] at l
  have small (xs : List Step) (len : xs.length = 16) : index xs < KoalaBear.fieldSize := by
    have bound := index_bound xs
    rw [len] at bound
    exact bound.trans (by decide)
  have lv : lo.val = index low := by rw [l,ZMod.val_natCast,Nat.mod_eq_of_lt (small low nl)]
  have hv : hi.val = index high := by rw [lh,h,ZMod.val_natCast,Nat.mod_eq_of_lt (small high nh)]
  exact ⟨lv,hv⟩

theorem membership (H : Hash Digest) {hash : Input → Digest}
    (node : ∀ a b, H.out (.node a b) = hash (pair a b))
    (low high : List Step) (nl : low.length = 16) (nh : high.length = 16)
    {lo hi midLo midHi : F} (lc : Counters 0 lo hi low midLo midHi)
    (hc : Counters 0 midHi midLo high 0 0) {x root : Digest} (g : Gates hash x (low++high) root) :
    MemberPath H root x (lo.val + 65536*hi.val) ((low++high).map sibling) := by
  obtain ⟨lv,hv⟩ := counter_values low high nl nh lc hc
  have idx : lo.val+65536*hi.val = index (low++high) := by rw [index_append,nl,lv,hv]; rfl
  rw [idx]
  refine ⟨by simp [nl,nh,TREE_DEPTH],?_,path_climbs H hash node g⟩
  simpa only [List.length_append,nl,nh,TREE_DEPTH] using index_bound (low++high)

/-- Transact forwards CM directly to NF. Consolidation forwards it into
the next row's R register, then from that register to the first half of NF. -/
inductive Forward (d : F) (cm nf : Digest) : Prop where
  | transact (link : ∀ j, (1-d)*(nf j-cm j) = 0) : Forward d cm nf
  | consolidate (reg : Digest) (link : ∀ j, (1-d)*(reg j-cm j) = 0)
      (next : ∀ j, nf j = reg j) : Forward d cm nf

theorem Forward.enabled {cm nf : Digest} (g : Forward 0 cm nf) : nf = cm := by
  funext j
  cases g with
  | transact h => exact sub_eq_zero.mp (by simpa using h j)
  | consolidate reg h next => exact (next j).trans (sub_eq_zero.mp (by simpa using h j))

/-- From an enabled note's two actual commitment rows to a depth-32
membership path under the public root, at the index represented by the
two field registers. A dummy contributes exactly zero to the balance. -/
theorem input (H : Hash Digest) {hash : Input → Digest}
    (node : ∀ a b, H.out (.node a b) = hash (pair a b)) {r lanes : ShareGates.Trace}
    {row start : Nat} {cm1 cm : Input} {asset : Asset}
    (range : ShareGates.AmountGates r lanes row start)
    (rows : Rows hash cm1 cm (r row) asset) (d : F) (boolean : d*(d-1) = 0)
    (zero : ∀ k : Fin 8, d*r row k.val = 0)
    {leaf actualRoot publicRoot : Digest} (forward : Forward d (hash cm) leaf)
    (publicGate : ∀ k, (1-d)*(actualRoot k-publicRoot k) = 0)
    (low high : List Step) (nl : low.length = 16) (nh : high.length = 16)
    {lo hi midLo midHi : F} (lc : Counters 0 lo hi low midLo midHi)
    (hc : Counters 0 midHi midLo high 0 0) (path : Gates hash leaf (low++high) actualRoot) :
    (d = 1 ∧ amount (r row) = 0) ∨
    (d = 0 ∧ ∃ n : Note, n.asset = asset ∧ n.pre = preimage cm1 ∧ n.shares.val = amount (r row) ∧
      commit hash n = hash cm ∧
      MemberPath H publicRoot (commit hash n) (lo.val+65536*hi.val) ((low++high).map sibling)) := by
  rcases mul_eq_zero.mp boolean with zd | one
  · right; subst d
    obtain ⟨n,assetEq,preEq,sh,_,output⟩ := opens range rows
    have pub : actualRoot = publicRoot := funext fun k => sub_eq_zero.mp (by simpa using publicGate k)
    refine ⟨rfl,n,assetEq,preEq,?_,output,?_⟩
    · rw [netValue_eq] at sh; exact_mod_cast sh
    · rw [output,← forward.enabled,← pub]
      exact membership H node low high nl nh lc hc path
  · have d1 := sub_eq_zero.mp one
    have r0 (j : Fin 8) : r row j.val = 0 := by simpa [d1] using zero j
    have r8 (k : Nat) (lt : k < 8) := r0 ⟨k,lt⟩
    exact Or.inl ⟨d1,by simp [amount,pack,r8]⟩

/-- Bind a path extracted from the AIR to an actual creator's opening at its
index. An enabled commitment opening the empty leaf is an explicit third case.
The tree premise only covers the compared snapshot and path blocks. -/
theorem snapshot (H : Hash Digest) (h : Input → Digest) (notes : List Note)
    (S : Block Digest → Prop) (treeBinding : CollisionFreeOn H S)
    (tree : ∀ b, TreeBlock H (notes.map (commit h)) b → S b)
    {n : Note} {i : Nat} {p : List Digest}
    (member : MemberPath H (rootOf H (notes.map (commit h))) (commit h n) i p)
    (seen : ∀ b ∈ pathBlocks H (commit h n) i p, S b) :
    notes[i]? = some n ∨ (∃ m, notes[i]? = some m ∧ Collision h n m) ∨
      (notes[i]? = none ∧ commit h n = H.zero) := by
  have eq := member_binding H _ S treeBinding tree member seen
  rw [List.getD_eq_getElem?_getD,List.getElem?_map] at eq
  cases hm : notes[i]? with
  | none => exact Or.inr (Or.inr ⟨rfl,by simpa [hm] using eq⟩)
  | some m =>
    rcases commitment_binding h n m (by simpa [hm] using eq) with rfl | coll
    · exact Or.inl rfl
    · exact Or.inr (Or.inl ⟨m,rfl,coll⟩)

/-- Evidence read from the path and commitment-forwarding rows of an input.
The initial counters are the two carried words before the first path bit. -/
structure PathRows (hash : Input → Digest) (cm : Digest) (r : Nat → F) where
  dummy : F
  boolean : dummy*(dummy-1) = 0
  zero : ∀ k : Fin 8, dummy*r k.val = 0
  leaf : Digest
  digest : Digest
  forward : Forward dummy cm leaf
  low : List Step
  high : List Step
  lowLen : low.length = 16
  highLen : high.length = 16
  lo : F
  hi : F
  midLo : F
  midHi : F
  lowSteps : Counters 0 lo hi low midLo midHi
  highSteps : Counters 0 midHi midLo high 0 0
  path : Gates hash leaf (low++high) digest

/-- A path whose final digest is constrained against a particular public root.
The direct AIR exporter supplies this last gate separately from the path data. -/
structure InputRows (hash : Input → Digest) (cm : Digest) (r : Nat → F) (root : Digest)
    extends PathRows hash cm r where
  publicGate : ∀ k, (1-dummy)*(digest k-root k) = 0

def InputRows.position {hash cm r root} (v : InputRows hash cm r root) :=
  v.lo.val + 65536*v.hi.val

/-- The low and high field registers are the canonical 16-bit limbs of the
authenticated leaf position. Both values are already below the field modulus. -/
theorem InputRows.index_words {hash cm r root} (v : InputRows hash cm r root) :
    v.lo = ((v.position % 65536 : Nat) : F) ∧ v.hi = ((v.position / 65536 : Nat) : F) := by
  obtain ⟨lo,_⟩ := counter_values v.low v.high v.lowLen v.highLen v.lowSteps v.highSteps
  have bound := index_bound v.low
  rw [v.lowLen,← lo] at bound
  have small : v.lo.val < 65536 := bound
  have high : v.position / 65536 = v.hi.val := by unfold position; omega
  constructor
  · simp [InputRows.position,Nat.mod_eq_of_lt small]
  · rw [high,ZMod.natCast_zmod_val]

def InputRows.siblings {hash cm r root} (v : InputRows hash cm r root) :=
  (v.low ++ v.high).map sibling

theorem InputRows.member {hash cm r root} (v : InputRows hash cm r root)
    (H : Hash Digest) (node : ∀ a b, H.out (.node a b) = hash (pair a b))
    (enabled : v.dummy ≠ 1) : MemberPath H root cm v.position v.siblings := by
  have d : v.dummy = 0 := (mul_eq_zero.mp v.boolean).resolve_right
    (fun e => enabled (sub_eq_zero.mp e))
  have forwarded := v.forward
  rw [d] at forwarded
  have eq : v.digest = root := funext fun k => sub_eq_zero.mp (by simpa [d] using v.publicGate k)
  have mem := membership H node v.low v.high v.lowLen v.highLen v.lowSteps v.highSteps v.path
  exact (congrArg₂ (fun root leaf => MemberPath H root leaf v.position v.siblings) eq forwarded.enabled).mp mem

/-- The CM row in both deployed AIRs constrains the dot product of the
commitment and its witness weights, plus the dummy flag, to one. -/
def CommitmentGate (cm weights : Digest) (dummy : F) : Prop :=
  (∑ k, cm k * weights k) + dummy = 1

theorem CommitmentGate.nonzero {cm weights : Digest} {dummy : F}
    (gate : CommitmentGate cm weights dummy) (enabled : dummy = 0) : cm ≠ 0 := by
  intro empty
  simp [CommitmentGate, empty, enabled] at gate

/-- The enabled commitment authenticates a populated snapshot position or
the opened path and the canonical snapshot path contain a hash collision.
The nonzero commitment gate excludes the all-zero sentinel at missing leaves. -/
theorem InputRows.occupied {hash cm r} (H : Hash Digest) (notes : List Note)
    (node : ∀ a b, H.out (.node a b) = hash (pair a b)) (zero : H.zero = 0)
    (v : InputRows hash cm r (rootOf H (notes.map (commit hash))))
    (enabled : v.dummy = 0) (weights : Digest) (gate : CommitmentGate cm weights v.dummy) :
    (∃ note, notes[v.position]? = some note ∧ cm = commit hash note) ∨
      NoteAuthentication.SnapshotCollision H hash (notes.map (commit hash))
        cm v.position v.siblings := by
  have neq : v.dummy ≠ 1 := by simp [enabled]
  rcases NoteAuthentication.snapshot H hash node _ (v.member H node neq) with bound | collision
  · rw [List.getD_eq_getElem?_getD, List.getElem?_map] at bound
    cases found : notes[v.position]? with
    | none =>
      rw [found, zero] at bound
      exact False.elim (gate.nonzero enabled bound)
    | some note =>
      exact .inl ⟨note, rfl, by simpa [found] using bound⟩
  · exact .inr collision

open ShareRows

/-- The actual amounts used for the ledger total. Real inputs look up their
creator's note at the path index. Dummy inputs have no corresponding note. -/
def records (layout : AmountLayout) (ledger : List Note) (outputs : Nat → Note)
    (enabled : Nat → Bool) (idx : Nat → Nat) (row : Nat) : Option Note :=
  match layout.role row with
  | .input => if enabled row then ledger[idx row]? else none
  | .output => some (outputs row)
  | .idle => none

/-- The two actual row inputs encode the range-checked note on this asset. -/
def EncodesNote (hash : Input → Digest) (asset : Asset) (cm1 cm : Input) (n : Note) : Prop :=
  n.asset = asset ∧ first n.pre n.asset = cm1 ∧ second hash n = cm

def EmptyOpening (hash : Input → Digest) (empty : Digest) (asset : Asset) (cm1 cm : Input) : Prop :=
  ∃ n, EncodesNote hash asset cm1 cm n ∧ hash cm = empty

/-- The ledger balances or the compared note or path inputs exhibit a hash
collision. The enabled-input gate authenticates occupied ledger indices. -/
theorem ledger_conservation (layout : AmountLayout)
    (profile : layout = transact ∨ layout = consolidate)
    (H : Hash Digest) (hash : Input → Digest)
    (node : ∀ a b, H.out (.node a b) = hash (pair a b)) (zero : H.zero = 0)
    (ledger : List Note) (outputs : Nat → Note) (r acc lanes : ShareGates.Trace) (paid : Nat → F)
    (cm1 cm : Nat → Input) (asset : Asset)
    (checked : ∀ row start, (row,start) ∈ layout.inputs ++ layout.outputs →
      ShareGates.AmountGates r lanes row start)
    (rows : ∀ row, layout.role row ≠ .idle → Rows hash (cm1 row) (cm row) (r row) asset)
    (v : ∀ row, layout.role row = .input →
      InputRows hash (hash (cm row)) (r row) (rootOf H (ledger.map (commit hash))))
    (weights : Nat → Digest)
    (gate : ∀ row hr, CommitmentGate (hash (cm row)) (weights row) (v row hr).dummy)
    (idx : Nat → Nat) (enabled : Nat → Bool)
    (address : ∀ row hr, idx row = (v row hr).position)
    (real : ∀ row hr, enabled row = true ↔ (v row hr).dummy ≠ 1)
    (output : ∀ row, layout.role row = .output → hash (cm row) = commit hash (outputs row))
    (payout : ∀ k, k < 8 → paid k = if layout.publicRange.isSome then r layout.carryRow k else 0)
    (payoutRange : ∀ start, layout.publicRange = some start →
      ShareGates.AmountGates r lanes layout.carryRow start)
    (accInitial : ∀ k, k < 8 → acc 0 k = 0)
    (step : ∀ i, i < layout.carryRow → ∀ k, k < 8 →
      acc (i+1) k = acc i k + ShareGates.signed (layout.role i) (r i k))
    (carryBits : ∀ i, i < 7 → ∀ j, j < 3 →
      ShareGates.carryLane layout lanes i j * (ShareGates.carryLane layout lanes i j - 1) = 0)
    (carryGate : ∀ k, k < 8 → acc layout.carryRow k - paid k + ShareGates.carry layout lanes k =
      65536 * ShareGates.carry layout lanes (k+1)) :
    let book := records layout ledger outputs enabled idx
    totalShares .input book 0 layout.rows = totalShares .output book 0 layout.rows + (amount paid : Int) ∨
      (∃ row n m, book row = some m ∧ second hash n = cm row ∧ first n.pre n.asset = cm1 row ∧ Collision hash n m) ∨
      ∃ i hr, enabled i = true ∧ NoteAuthentication.SnapshotCollision H hash (ledger.map (commit hash))
        (hash (cm i)) (idx i) (v i hr).siblings := by
  classical
  by_cases badPath : ∃ i hr, enabled i = true ∧ NoteAuthentication.SnapshotCollision H hash
      (ledger.map (commit hash)) (hash (cm i)) (idx i) (v i hr).siblings
  · exact Or.inr (Or.inr badPath)
  have leaf (i : Nat) (hr : layout.role i = .input) (on : enabled i = true) :
      ∃ m, ledger[idx i]? = some m ∧ hash (cm i) = commit hash m := by
    have d : (v i hr).dummy = 0 := (mul_eq_zero.mp (v i hr).boolean).resolve_right
      (fun e => (real i hr).mp on (sub_eq_zero.mp e))
    have opened := (v i hr).occupied H ledger node zero d (weights i) (gate i hr)
    rw [← address i hr] at opened
    exact opened.resolve_right (fun col => badPath ⟨i,hr,on,col⟩)
  have balanced := ShareGates.conservation layout profile r acc lanes paid checked payout payoutRange
    accInitial step carryBits carryGate
  apply Or.imp_right Or.inl
  apply conserved layout r lanes paid _ hash cm1 cm asset checked rows _ _ balanced
  · intro i active m hm
    cases hr : layout.role i with
    | idle => exact (active hr).elim
    | output =>
      have eq : outputs i = m := by simpa [records,hr] using hm
      exact eq ▸ output i hr
    | input =>
      cases on : enabled i with
      | false => simp [records,hr,on] at hm
      | true =>
        obtain ⟨n, hn, eq⟩ := leaf i hr on
        have found : ledger[idx i]? = some m := by simpa [records,hr,on] using hm
        rw [hn] at found
        cases Option.some.inj found
        exact eq
  · intro i active hm k hk
    cases hr : layout.role i with
    | idle => exact (active hr).elim
    | output => simp [records,hr] at hm
    | input =>
      cases on : enabled i with
      | true =>
        obtain ⟨m, found, _⟩ := leaf i hr on
        simp [records, hr, on, found] at hm
      | false =>
        have d : (v i hr).dummy = 1 := by
          by_contra ne
          have := (real i hr).mpr ne
          simp [on] at this
        simpa [d] using (v i hr).zero ⟨k,hk⟩

end SealStark.NotePath

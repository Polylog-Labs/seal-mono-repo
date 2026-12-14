import SealStark.ShareGates
import SealPool.Merkle

/-! Bind the eight conserved share limbs to the two Poseidon inputs used by
the direct AIRs. All hash equalities below concern the sixteen field lanes
actually absorbed. The truncated permutation is a parameter. -/

namespace SealStark.NoteCommitments

open SealPool ShareRows ShareGates

abbrev Digest := Fin 8 → F
abbrev Input := Fin 16 → F
abbrev Asset := Fin 6 → F
abbrev Shares := Fin (2^128)

private abbrev B := 65536

/-- Integer denoted by consecutive little-endian limbs. -/
def pack (d : Nat → Nat) (start : Nat) : Nat → Nat
  | 0 => 0
  | n+1 => d start + B * pack d (start+1) n

private theorem pack_lt (d : Nat → Nat) (s n : Nat)
    (bound : ∀ i, i < n → d (s+i) < B) : pack d s n < B^n := by
  induction n generalizing s with
  | zero => simp [pack]
  | succ n ih =>
    have lo := bound 0 (by omega)
    have hi := ih (s+1) (fun i h => by simpa [Nat.add_assoc,Nat.add_comm 1] using bound (1+i) (by omega))
    simp only [pack,pow_succ',Nat.add_zero,B] at *
    omega

private theorem digit_pack (d : Nat → Nat) (s n k : Nat) (hk : k < n)
    (bound : ∀ i, i < n → d (s+i) < B) :
    pack d s n / B^k % B = d (s+k) := by
  induction k generalizing s n with
  | zero =>
    cases n with
    | zero => omega
    | succ n => simp [pack,Nat.mod_eq_of_lt (show d s < B by simpa using bound 0 (by omega))]
  | succ k ih =>
    cases n with
    | zero => omega
    | succ n =>
      have lo : d s < B := by simpa using bound 0 (by omega)
      rw [pack,pow_succ',← Nat.div_div_eq_div_mul,Nat.add_mul_div_left _ _ (by decide : 0 < B),
        Nat.div_eq_of_lt lo,Nat.zero_add,ih (s+1) n (by omega)]
      · congr 1; omega
      · intro i h
        simpa [Nat.add_assoc,Nat.add_comm 1] using bound (1+i) (by omega)

def limbs (n : Shares) : Digest := fun k => ((n.val / B^k.val % B : Nat) : F)

private theorem digits_val (n : Shares) (k : Fin 8) :
    (limbs n k).val = n.val / B^k.val % B := by
  rw [limbs,ZMod.val_natCast,Nat.mod_eq_of_lt]
  exact (Nat.mod_lt _ (by decide : 0 < B)).trans (by decide : B < KoalaBear.fieldSize)

private theorem pack_digits (v n : Nat) : pack (fun k => v / B^k % B) 0 n = v % B^n := by
  have aux (s t : Nat) : pack (fun k => v / B^k % B) s t = (v/B^s) % B^t := by
    induction t generalizing s with
    | zero => simp only [pack,pow_zero,Nat.mod_one]
    | succ t ih =>
      rw [pack,ih,pow_succ B s, ← Nat.div_div_eq_div_mul,pow_succ' B t,Nat.mod_mul]
  simpa using aux 0 n

theorem limbs_injective : Function.Injective limbs := by
  intro x y eq
  have h : ∀ k : Fin 8, x.val / B^k.val % B = y.val / B^k.val % B := by
    intro k; simpa only [digits_val] using congrArg (fun f : Digest => (f k).val) eq
  have same (s t : Nat) (bound : s+t ≤ 8) :
      pack (fun k => x.val / B^k % B) s t = pack (fun k => y.val / B^k % B) s t := by
    induction t generalizing s with
    | zero => rfl
    | succ t ih => rw [pack,pack,h ⟨s,by omega⟩,ih (s+1) (by omega)]
  apply Fin.ext
  have bound (v : Shares) : v.val < B^8 := v.isLt
  simpa only [pack_digits,Nat.mod_eq_of_lt (bound x),Nat.mod_eq_of_lt (bound y)] using same 0 8 (by decide)

def amount (r : Nat → F) : Nat := pack (fun k => (r k).val) 0 8

theorem amount_lt (r : Nat → F) (range : ∀ k < 8, (r k).val < 2^16) :
    amount r < 2^128 := by
  apply pack_lt (fun k => (r k).val) 0 8
  intro i hi
  rw [Nat.zero_add]
  exact range i hi

theorem netValue_eq (r : Nat → F) :
    ShareCarries.netValue (fun k => rep (r k)) 0 8 = (amount r : Int) := by
  have aux (s n : Nat) : ShareCarries.netValue (fun k => rep (r k)) s n =
      (pack (fun k => (r k).val) s n : Int) := by
    induction n generalizing s with
    | zero => rfl
    | succ n ih => simp only [ShareCarries.netValue,pack,Int.natCast_add,Int.natCast_mul,ih]; rfl
  exact aux 0 8

theorem range_encoding {r lanes : Trace} {row start : Nat} (g : AmountGates r lanes row start) :
    ∃ n : Shares, n.val = amount (r row) ∧ limbs n = fun k => r row k.val := by
  have bound (k : Nat) (h : k < 8) : (r row k).val < B := by
    have lim := (g.toRows.limbBound k h).2
    change ((r row k).val : Int) ≤ 65535 at lim
    change _ < 65536; omega
  let n : Shares := ⟨amount (r row), amount_lt _ bound⟩
  refine ⟨n,rfl,?_⟩
  funext k
  have hk := digit_pack (fun k => (r row k).val) 0 8 k.val k.isLt (by simpa only [Nat.zero_add] using bound)
  change ((amount (r row) / B^k.val % B : Nat) : F) = r row k.val
  rw [show amount (r row) / B^k.val % B = (r row k.val).val from by simpa only [amount,Nat.zero_add] using hk, ZMod.natCast_zmod_val]


structure Note where
  pre : Digest
  asset : Asset
  shares : Shares

def first (pre : Digest) (asset : Asset) : Input :=
  ![0x4e4f5434,pre 0,pre 1,pre 2,pre 3,pre 4,pre 5,pre 6,pre 7,
    asset 0,asset 1,asset 2,asset 3,asset 4,asset 5,0]

def pair (left right : Digest) : Input := Fin.append left right

def left (v : Input) (i : Fin 8) := v (Fin.castAdd 8 i)
def right (v : Input) (i : Fin 8) := v (Fin.natAdd 8 i)
def preimage (v : Input) (i : Fin 8) := v ⟨1+i.val,by omega⟩

def second (hash : Input → Digest) (n : Note) : Input :=
  pair (hash (first n.pre n.asset)) (limbs n.shares)

def commit (hash : Input → Digest) (n : Note) : Digest := hash (second hash n)

theorem read_left (a b : Digest) : left (pair a b) = a := by funext i; exact Fin.append_left ..
theorem read_right (a b : Digest) : right (pair a b) = b := by funext i; exact Fin.append_right ..

theorem pair_ext {a b : Input} (l : left a = left b) (r : right a = right b) : a = b := by
  funext i
  exact Fin.addCases (m := 8) (n := 8) (motive := fun j : Fin (8+8) => a j = b j) (fun j => congrFun l j) (fun j => congrFun r j) i

private theorem first_eq {v : Input} {a : Asset} (tag : v 0 = 0x4e4f5434)
    (asset : ∀ j : Fin 6, v ⟨9+j.val,by omega⟩ = a j) (pad : v 15 = 0) :
    v = first (preimage v) a := by
  funext j
  fin_cases j <;> first | exact tag | exact pad | exact asset 0 | exact asset 1 | exact asset 2 | exact asset 3 | exact asset 4 | exact asset 5 | rfl

/-- Equations from CM1 and CM. The asset is the trace's asset register, and
the two permutation results use its first eight output columns. -/
structure Rows (hash : Input → Digest) (cm1 cm : Input) (r : Nat → F) (asset : Asset) : Prop where
  tag : cm1 0 = 0x4e4f5434
  assetLane : ∀ j : Fin 6, cm1 ⟨9+j.val,by omega⟩ = asset j
  pad : cm1 15 = 0
  chain : left cm = hash cm1
  amountLane : right cm = fun j => r j.val

theorem Rows.first_input {hash cm1 cm r asset} (g : Rows hash cm1 cm r asset) :
    first (preimage cm1) asset = cm1 := (first_eq g.tag g.assetLane g.pad).symm

theorem opens {r lanes : Trace} {row start : Nat} {cm1 cm : Input} {asset : Asset}
    {hash : Input → Digest} (g : AmountGates r lanes row start) (rows : Rows hash cm1 cm (r row) asset) :
    ∃ n : Note, n.asset = asset ∧ n.pre = preimage cm1 ∧
      (n.shares.val : Int) = ShareCarries.netValue (fun k => rep (r row k)) 0 8 ∧
      second hash n = cm ∧ commit hash n = hash cm := by
  obtain ⟨v,hv,encoding⟩ := range_encoding g
  let n : Note := ⟨preimage cm1,asset,v⟩
  have hcm1 := first_eq rows.tag rows.assetLane rows.pad
  have hcm : second hash n = cm := pair_ext
    ((read_left ..).trans (by change hash (first (preimage cm1) asset) = left cm; rw [← hcm1,rows.chain]))
    ((read_right ..).trans (encoding.trans rows.amountLane.symm))
  exact ⟨n,rfl,rfl,by rw [netValue_eq,← hv],hcm,congrArg hash hcm⟩

/-- Two distinct inputs among the two calls of each compared commitment. -/
def Collision (h : Input → Digest) (n m : Note) : Prop :=
  ∃ x ∈ [first n.pre n.asset,second h n], ∃ y ∈ [first m.pre m.asset,second h m],
    x ≠ y ∧ h x = h y

theorem commitment_binding (h : Input → Digest) (n m : Note) (eq : commit h n = commit h m) :
    n = m ∨ Collision h n m := by
  classical
  by_cases outer : second h n = second h m
  · have inner : h (first n.pre n.asset) = h (first m.pre m.asset) := by
      simpa only [second,read_left] using congrArg left outer
    have shares := limbs_injective (by simpa only [second,read_right] using congrArg right outer)
    by_cases same : first n.pre n.asset = first m.pre m.asset
    · left
      have pre : n.pre = m.pre := by
        funext j
        have e := congrArg preimage same
        have readPre (v : Note) : preimage (first v.pre v.asset) j = v.pre j := by fin_cases j <;> rfl
        simpa only [readPre] using congrFun e j
      have asset : n.asset = m.asset := by
        funext j
        have readAsset (v : Note) : first v.pre v.asset ⟨9+j.val,by omega⟩ = v.asset j := by fin_cases j <;> rfl
        simpa only [readAsset] using congrFun same ⟨9+j.val,by omega⟩
      cases n; cases m; congr
    · exact Or.inr ⟨_,by simp,_,by simp,same,inner⟩
  · exact Or.inr ⟨_,by simp,_,by simp,outer,eq⟩

/-- An externally opened note with this commitment has the share count
used in the carry equations, or the two honest-domain hash calls collide. -/
theorem bound_amount {r lanes : Trace} {row start : Nat} {cm1 cm : Input} {asset : Asset}
    {h : Input → Digest} (g : AmountGates r lanes row start) (rows : Rows h cm1 cm (r row) asset)
    (m : Note) (claimed : h cm = commit h m) :
    (m.asset = asset ∧ m.pre = preimage cm1 ∧
      (m.shares.val : Int) = ShareCarries.netValue (fun k => rep (r row k)) 0 8) ∨
    ∃ n, second h n = cm ∧ first n.pre n.asset = cm1 ∧ Collision h n m := by
  obtain ⟨n,assetEq,preEq,sh,outer,digest⟩ := opens g rows
  rcases commitment_binding h n m (digest.trans claimed) with rfl | coll
  · exact Or.inl ⟨assetEq,preEq,sh⟩
  · exact Or.inr ⟨n,outer,by rw [assetEq,preEq,← first_eq rows.tag rows.assetLane rows.pad],coll⟩

/-- The carry equations aggregate the amounts from externally opened notes.
Absent slots use the dummy gate, which forces all eight limbs to zero. -/
def totalShares (side : Role) (notes : Nat → Option Note) (start : Nat) : List Role → Int
  | [] => 0
  | role::xs => (if role = side then (notes start).elim 0 (fun n => (n.shares.val : Int)) else 0) +
    totalShares side notes (start+1) xs

private theorem total_eq (side : Role) (notes : Nat → Option Note) (r : Trace) (start : Nat)
    (rs : List Role) (row : ∀ i, rs[i]? = some side →
      (notes (start+i)).elim 0 (fun n => (n.shares.val : Int)) =
        ShareCarries.netValue (fun k => rep (r (start+i) k)) 0 8) :
    totalShares side notes start rs = sideValue side (fun i k => rep (r i k)) start rs := by
  induction rs generalizing start with
  | nil => rfl
  | cons role xs ih =>
    simp only [totalShares,sideValue]
    rw [ih (start+1) (fun i hi => by simpa [Nat.add_assoc,Nat.add_comm 1] using row (i+1) (by simpa using hi))]
    by_cases e : role = side
    · simpa [e] using congrArg (· + sideValue side (fun i k => rep (r i k)) (start+1) xs)
        (row 0 (by simp [e]))
    · simp [e]

theorem active_schedule (layout : AmountLayout) (i : Nat) (on : layout.role i ≠ .idle) :
    ∃ s, (i,s) ∈ layout.inputs ++ layout.outputs := by
  unfold AmountLayout.role at on
  split at on
  · rename_i mem; obtain ⟨⟨_,s⟩,hp,rfl⟩ := List.mem_map.mp mem
    exact ⟨s,List.mem_append_left _ hp⟩
  · split at on
    · rename_i mem; obtain ⟨⟨_,s⟩,hp,rfl⟩ := List.mem_map.mp mem
      exact ⟨s,List.mem_append_right _ hp⟩
    · exact (on rfl).elim

theorem conserved (layout : AmountLayout) (r lanes : Trace) (paid : Nat → F)
    (notes : Nat → Option Note) (h : Input → Digest) (cm1 cm : Nat → Input) (asset : Asset)
    (checked : ∀ row start, (row,start) ∈ layout.inputs ++ layout.outputs → AmountGates r lanes row start)
    (rows : ∀ row, layout.role row ≠ .idle → Rows h (cm1 row) (cm row) (r row) asset)
    (booked : ∀ row, layout.role row ≠ .idle → ∀ n, notes row = some n → h (cm row) = commit h n)
    (dummy : ∀ row, layout.role row ≠ .idle → notes row = none → ∀ k, k < 8 → r row k = 0)
    (balanced : sideValue .input (fun i k => rep (r i k)) 0 layout.rows =
      sideValue .output (fun i k => rep (r i k)) 0 layout.rows +
        ShareCarries.netValue (fun k => rep (paid k)) 0 8) :
    totalShares .input notes 0 layout.rows =
      totalShares .output notes 0 layout.rows + (amount paid : Int) ∨
    ∃ row n m, notes row = some m ∧ second h n = cm row ∧ first n.pre n.asset = cm1 row ∧
      Collision h n m := by
  classical
  by_cases bad : ∃ row n m, notes row = some m ∧ second h n = cm row ∧
      first n.pre n.asset = cm1 row ∧ Collision h n m
  · exact Or.inr bad
  left
  have values (role : Role) (active : role ≠ .idle) (i : Nat) (hi : layout.rows[i]? = some role) :
      (notes (0+i)).elim 0 (fun n => (n.shares.val : Int)) =
        ShareCarries.netValue (fun k => rep (r (0+i) k)) 0 8 := by
    simp only [Nat.zero_add]
    have actual : layout.role i = role := by
      by_cases inside : i < layout.carryRow
      · simpa [AmountLayout.rows,inside] using hi
      · simp [AmountLayout.rows,getElem?_neg,inside] at hi
    have on : layout.role i ≠ .idle := by rwa [actual]
    have source := active_schedule layout i on
    obtain ⟨s,hs⟩ := source
    cases hm : notes i with
    | none =>
      have zero := dummy i on hm
      rw [netValue_eq]
      change (0 : Int) = ((pack (fun k => (r i k).val) 0 8 : Nat) : Int)
      simp [pack,zero]
    | some m =>
      rcases bound_amount (checked _ _ hs) (rows i on) m (booked i on m hm) with ok | coll
      · exact ok.2.2
      · obtain ⟨n,hs,hf,hc⟩ := coll
        exact (bad ⟨i,n,m,hm,hs,hf,hc⟩).elim
  rw [total_eq .input notes r 0 layout.rows (values .input (by decide)),total_eq .output notes r 0 layout.rows (values .output (by decide)),
    ← netValue_eq]
  exact balanced

end SealStark.NoteCommitments

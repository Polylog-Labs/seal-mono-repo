module

public import SealStark.SaltQueries
public import SealPool.RecursiveStatements

/-! The settlement root exports sixteen little-endian limbs of a Keccak digest.
Its preimage is the ordered sequence of 76-word client statements, serialized
as four little-endian Montgomery bytes per word. -/

@[expose] public section

namespace SealStark.BatchStatement

open KoalaBear CalldataField SaltQueries

abbrev Value := Fin fieldSize
abbrev Slot := Fin 76 → Value
abbrev Hash := List Byte → (Fin 32 → Byte)

/-- The four radix-256 digits of the canonical Montgomery representative. -/
def word (x : Value) : Fin 4 → Byte := finFunctionFinEquiv.symm (montgomery x)

theorem word_injective : Function.Injective word := by
  intro a b eq
  have h := finFunctionFinEquiv.symm.injective eq
  exact (convert_back a).symm.trans ((congrArg (fun w : Fin (256^4) => fromMonty w.val) h).trans
    (convert_back b))

/-- K scales the field element, constrains a canonical bit decomposition, and
groups its bits into two little-endian 16-bit limbs before hashing. The
canonicality premise makes those limbs unique for the input field value. -/
theorem canonical_split (x : Value) (lo hi : Fin (2^16))
    (canon : lo.val + 65536*hi.val < fieldSize)
    (reconstruct : (lo.val + 65536*hi.val) % fieldSize = (montgomery x).val) :
    lo.val = (montgomery x).val % 65536 ∧ hi.val = (montgomery x).val / 65536 := by
  rw [Nat.mod_eq_of_lt canon] at reconstruct
  have low : lo.val < 65536 := lo.isLt
  omega

/-- Four bytes per word and 304 per slot, in the order consumed by K. -/
def encode {n : ℕ} (rows : Fin n → Slot) : List Byte := List.ofFn fun i : Fin (304*n) =>
  word (rows ⟨i.val/304,by have := i.isLt; omega⟩ ⟨i.val/4%76,Nat.mod_lt _ (by decide)⟩)
    ⟨i.val%4,Nat.mod_lt _ (by decide)⟩

theorem byte_at {n : ℕ} (rows : Fin n → Slot) (s : Fin n) (j : Fin 76) (b : Fin 4)
    (tail : List Byte) :
    (encode rows ++ tail)[304*s.val+4*j.val+b.val]? = some (word (rows s j) b) := by
  have pos : 304*s.val+4*j.val+b.val < 304*n := by
    have := s.isLt; have := j.isLt; have := b.isLt; omega
  rw [List.getElem?_append_left (by simpa [encode] using pos)]
  simp only [encode,List.getElem?_ofFn,dite_eq_left pos]
  have := j.isLt
  have := b.isLt
  have slot : (⟨(304*s.val+4*j.val+b.val)/304,by omega⟩ : Fin n) = s := Fin.ext (by dsimp; omega)
  have lane : (⟨(304*s.val+4*j.val+b.val)/4%76,by omega⟩ : Fin 76) = j := Fin.ext (by dsimp; omega)
  have byte : (⟨(304*s.val+4*j.val+b.val)%4,by omega⟩ : Fin 4) = b := Fin.ext (by dsimp; omega)
  rw [slot,lane,byte]

/-- The packed settlement route loads four little-endian bytes for each value. -/
def readWord {n : ℕ} (raw : Fin (304*n) → Byte) (s : Fin n) (j : Fin 76) : Fin (256^4) :=
  finFunctionFinEquiv fun b : Fin 4 =>
    raw ⟨304*s.val+4*j.val+b.val,by have := s.isLt; have := j.isLt; have := b.isLt; omega⟩

def decode {n : ℕ} (raw : Fin (304*n) → Byte) (s : Fin n) (j : Fin 76) : Value :=
  fromMonty (readWord raw s j).val

private theorem encode_decode_word (x : Fin (256^4)) (canon : x.val < fieldSize) :
    montgomery (fromMonty x.val) = x := by
  apply Fin.ext
  change ((x.val*1057030144 % fieldSize)*2^32) % fieldSize = x.val
  rw [Nat.mod_mul_mod,Nat.mul_assoc,← Nat.mul_mod_mod,
    show 1057030144*2^32 % fieldSize = 1 by decide,Nat.mul_one,Nat.mod_eq_of_lt canon]

/-- Canonicality of each packed u32, checked by the settlement decoder, means
the decoded fields reserialize to exactly the supplied prefix bytes. -/
theorem encode_decode {n : ℕ} (raw : Fin (304*n) → Byte)
    (canon : ∀ s j, (readWord raw s j).val < fieldSize) :
    encode (decode raw) = List.ofFn raw := by
  apply congrArg List.ofFn
  funext k
  let s : Fin n := ⟨k.val/304,by have := k.isLt; omega⟩
  let j : Fin 76 := ⟨k.val/4%76,Nat.mod_lt _ (by decide)⟩
  let b : Fin 4 := ⟨k.val%4,Nat.mod_lt _ (by decide)⟩
  change finFunctionFinEquiv.symm (montgomery (fromMonty (readWord raw s j).val)) b = raw k
  rw [encode_decode_word _ (canon s j)]
  simp only [readWord,Equiv.symm_apply_apply]
  apply congrArg raw
  apply Fin.ext
  dsimp [s,j,b]
  omega

/-- The EVM returns limbs b[2i] + 256*b[2i+1] in their original pair order. -/
def limbs (d : Fin 32 → Byte) (i : Fin 16) : ℕ :=
  (d ⟨2*i.val,by omega⟩).val + 256 * (d ⟨2*i.val+1,by omega⟩).val

theorem limbs_injective : Function.Injective limbs := by
  intro a b eq
  funext k
  let i : Fin 16 := ⟨k.val/2,by have := k.isLt; omega⟩
  have ab := congrFun eq i
  unfold limbs at ab
  let lo : Fin 32 := ⟨2*i.val,by omega⟩
  let hi : Fin 32 := ⟨2*i.val+1,by omega⟩
  change (a lo).val + 256*(a hi).val = (b lo).val + 256*(b hi).val at ab
  have al := (a lo).isLt
  have bl := (b lo).isLt
  by_cases parity : k.val%2 = 0
  · have ix : k = lo := Fin.ext (by dsimp [lo,i]; omega)
    rw [ix]; apply Fin.ext; omega
  · have ix : k = hi := Fin.ext (by dsimp [hi,i]; omega)
    rw [ix]; apply Fin.ext; omega

/-- A root authenticating a complete extracted statement binds each submitted
prefix slot, even if additional packed padding bytes are supplied separately.
If the two equal-length limb arrays agree while a prefix value differs, the
two concrete Keccak preimages are a collision. -/
theorem prefix_binding {n m : ℕ} (hn : n ≤ m) (rows : Fin n → Slot) (full : Fin m → Slot)
    (padding : List Byte) (H : Hash)
    (accepted : limbs (H (encode rows ++ padding)) = limbs (H (encode full))) :
    (∀ s j, rows s j = full (Fin.castLE hn s) j) ∨
      (encode rows ++ padding ≠ encode full ∧ H (encode rows ++ padding) = H (encode full)) := by
  by_cases same : encode rows ++ padding = encode full
  · left
    intro s j
    apply word_injective
    funext b
    have eq := congrArg (fun bytes : List Byte => bytes[304*s.val+4*j.val+b.val]?) same
    rw [byte_at] at eq
    have rhs := byte_at full (Fin.castLE hn s) j b []
    simp only [List.append_nil, Fin.val_castLE] at rhs
    exact Option.some.inj (eq.trans rhs)
  · exact Or.inr ⟨same,limbs_injective accepted⟩

/-- Bind each decoded prefix value of a packed settlement to the same slot
and column of the extracted root statement. Padding may have arbitrary bytes. -/
theorem packed_binding {n m : ℕ} (hn : n ≤ m) (raw : Fin (304*n) → Byte)
    (canon : ∀ s j, (readWord raw s j).val < fieldSize) (full : Fin m → Slot)
    (padding : List Byte) (H : Hash)
    (accepted : limbs (H (List.ofFn raw ++ padding)) = limbs (H (encode full))) :
    (∀ s j, decode raw s j = full (Fin.castLE hn s) j) ∨
      (List.ofFn raw ++ padding ≠ encode full ∧ H (List.ofFn raw ++ padding) = H (encode full)) := by
  have eq := encode_decode raw canon
  simpa only [eq] using prefix_binding hn (decode raw) full padding H (eq ▸ accepted)

open SealPool.RecursiveStatements (Slots Sponge Verified All atSlot all_at digest digest_layer preimages)

/-- Compose the proposed K digest-tree check with the packed settlement
binding. Every decoded active row satisfies the extracted client predicate,
unless either the K sponge tree or the settlement statement hash collides. -/
theorem recursive_packed_binding {n depth : ℕ} (hn : n ≤ 2^depth)
    (raw : Fin (304*n) → Byte) (canon : ∀ s j, (readWord raw s j).val < fieldSize)
    (padding : List Byte) (H : Hash) (sponge : Sponge Value)
    (valid : SealPool.RecursiveStatements.Slot Value → Prop)
    (values : Slots Value depth) (child : Verified sponge valid depth (digest sponge values))
    (accepted : limbs (H (List.ofFn raw ++ padding)) =
      limbs (H (encode fun s => (atSlot values s).get))) :
    (∀ s : Fin n, valid (Vector.ofFn (decode raw s))) ∨
    (List.ofFn raw ++ padding ≠ encode (fun s => (atSlot values s).get) ∧
      H (List.ofFn raw ++ padding) = H (encode fun s => (atSlot values s).get)) ∨
    (∃ verified : Slots Value depth, All valid verified ∧
      ∃ x ∈ preimages sponge values, ∃ y ∈ preimages sponge verified,
        x ≠ y ∧ sponge x = sponge y) := by
  rcases packed_binding hn raw canon (fun s => (atSlot values s).get) padding H accepted with rows | col
  · rcases digest_layer child values rfl with verified | col
    · left
      intro s
      have eq : Vector.ofFn (decode raw s) = atSlot values (Fin.castLE hn s) := by
        apply Vector.ext
        intro j hj
        rw [Vector.getElem_ofFn]
        exact rows s ⟨j,hj⟩
      exact eq ▸ all_at verified (Fin.castLE hn s)
    · exact Or.inr (Or.inr col)
  · exact Or.inr (Or.inl col)

end SealStark.BatchStatement

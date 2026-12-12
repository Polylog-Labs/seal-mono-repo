import SealPool.ShareCarries
import SealPool.ShareLayouts

/-! The amount register, range rows, signed accumulation and final carry gate of
the deployed transact and consolidation AIRs. Field gates are written as congruences
of integer representatives. Bit lanes are the Booleans obtained from the AIR's
field booleanity checks. -/

namespace SealPool.ShareRows

open ShareCarries

private abbrev modulus : Int := Soundness.p

/-- Little-endian bits from one range or carry row. -/
def bitsValue (bit : Nat → Bool) : Nat → Int
  | 0 => 0
  | k+1 => bitsValue (fun i => bit (i+1)) k * 2 + (if bit 0 then 1 else 0)

theorem bitsValue_bound (bit : Nat → Bool) (n : Nat) :
    0 ≤ bitsValue bit n ∧ bitsValue bit n < (2 : Int)^n := by
  induction n generalizing bit with
  | zero => simp [bitsValue]
  | succ n ih =>
    have := ih (fun i => bit (i+1))
    simp only [bitsValue, Int.pow_succ]
    split <;> omega

abbrev Register := Nat → Nat → Int

/-- Canonical register representatives. Each of eight range rows checks its first
limb against 16 bits and rotates the register left for the following row. -/
structure RangeBlock (r : Register) (start : Nat) where
  bits : Nat → Nat → Bool
  canonical : ∀ t, t < 8 → 0 ≤ r (start+t) 0 ∧ r (start+t) 0 < modulus
  first : ∀ t, t < 8 → r (start+t) 0 % modulus = bitsValue (bits t) 16 % modulus
  rotate : ∀ t, t < 8 → ∀ k, k < 8 →
    r (start+t+1) k = r (start+t) ((k+1)%8)

theorem RangeBlock.atRow {r start} (b : RangeBlock r start) (t : Nat) (ht : t ≤ 8)
    (k : Nat) (hk : k < 8) : r (start+t) k = r start ((k+t)%8) := by
  induction t generalizing k with
  | zero => simp [Nat.mod_eq_of_lt hk]
  | succ t ih =>
    rw [← Nat.add_assoc, b.rotate t (by omega) k hk, ih (by omega) _ (by omega)]
    congr 1
    omega

theorem RangeBlock.limbBound {r start} (b : RangeBlock r start) (k : Nat) (hk : k < 8) :
    0 ≤ r start k ∧ r start k ≤ 65535 := by
  have h := b.atRow k (by omega) 0 (by decide)
  simp [Nat.mod_eq_of_lt hk] at h
  rw [← h]
  have hr := b.canonical k hk
  have hb := bitsValue_bound (b.bits k) 16
  have eq := b.first k hk
  change 0 ≤ _ ∧ _ < 2130706433 at hr
  change 0 ≤ _ ∧ _ < 65536 at hb
  change _ % (2130706433 : Int) = _ % 2130706433 at eq
  rw [Int.emod_eq_of_lt hr.1 hr.2, Int.emod_eq_of_lt hb.1 (show _ < (2130706433 : Int) by omega)] at eq
  omega

/-- Holds the share register across every intervening row. -/
def Keep (r : Register) (start stop : Nat) : Prop :=
  ∀ t, start ≤ t → t < stop → ∀ k, k < 8 → r (t+1) k = r t k

theorem Keep.eqAt {r start stop} (h : Keep r start stop) (hs : start ≤ stop)
    (k : Nat) (hk : k < 8) : r stop k = r start k := by
  induction stop with
  | zero => simp [show start = 0 by omega]
  | succ n ih =>
    by_cases e : start = n+1
    · rw [e]
    · exact (h n (by omega) (by omega) k hk).trans
        (ih (fun t lo hi => h t lo (by omega)) (by omega))

/-- In transact, the commitment row precedes the range block. In consolidation,
the eight range rows precede the commitment, with keep gates after the rotations.
The public payout is read just after its final rotation. -/
structure AmountRows (r : Register) (row start : Nat) where
  block : RangeBlock r start
  transport : (row ≤ start ∧ Keep r row start) ∨ (start+8 ≤ row ∧ Keep r (start+8) row)

theorem AmountRows.limbBound {r row start} (g : AmountRows r row start) (k : Nat) (hk : k < 8) :
    0 ≤ r row k ∧ r row k ≤ 65535 := by
  obtain ⟨le, keep⟩ | ⟨le, keep⟩ := g.transport
  · rw [← keep.eqAt le k hk]; exact g.block.limbBound k hk
  · rw [keep.eqAt le k hk, g.block.atRow 8 (by decide) k hk]
    simpa [Nat.add_mod, Nat.mod_eq_of_lt hk] using g.block.limbBound k hk

inductive Role where | input | output | idle
deriving DecidableEq

def AmountLayout.role (layout : AmountLayout) (row : Nat) : Role :=
  if row ∈ layout.inputs.map Prod.fst then .input
  else if row ∈ layout.outputs.map Prod.fst then .output else .idle

def AmountLayout.rows (layout : AmountLayout) : List Role :=
  (List.range layout.carryRow).map layout.role

def total (side : Role) (r : Register) (k start : Nat) : List Role → Int
  | [] => 0
  | s :: rest => (if s = side then r start k else 0) + total side r k (start+1) rest

private theorem total_bound (side : Role) (r : Register) (k : Nat)
    (rows : List Role) (start : Nat)
    (checked : ∀ i, rows[i]? = some side → 0 ≤ r (start+i) k ∧ r (start+i) k ≤ 65535) :
    0 ≤ total side r k start rows ∧
      total side r k start rows ≤ (rows.count side : Int) * 65535 := by
  induction rows generalizing start with
  | nil => simp [total]
  | cons s rest ih =>
    have tail := ih (start+1) fun i hi => by
      have h := checked (i+1) (by simpa using hi)
      simpa [Nat.add_assoc, Nat.add_comm 1 i] using h
    by_cases eq : s = side
    · subst s
      have bound := checked 0 (by simp)
      simp only [Nat.add_zero] at bound
      simp [total, Int.add_mul]
      omega
    · simpa [total, List.count_cons, eq, Ne.symm eq] using tail

/-- On idle rows the selector is zero. The accumulator always steps through the
field, including transitions where an integer representative crosses zero. -/
def change (role : Role) (v : Int) : Int :=
  match role with | .input => v | .output => -v | .idle => 0

private theorem run (r s : Register) (rows : List Role) (k start : Nat)
    (step : ∀ i role, rows[i]? = some role →
      s (start+i+1) k % modulus = (s (start+i) k + change role (r (start+i) k)) % modulus) :
    s (start+rows.length) k % modulus =
      (s start k + total .input r k start rows - total .output r k start rows) % modulus := by
  induction rows generalizing start with
  | nil => simp [total]
  | cons role rest ih =>
    have head := step 0 role (by simp)
    simp only [Nat.add_zero] at head
    have tail := ih (start+1) fun i tag h => by
      simpa [Nat.add_assoc, Nat.add_comm 1 i] using step (i+1) tag (by simpa using h)
    rw [List.length_cons, show start + (rest.length+1) = start+1+rest.length by omega, tail]
    rw [← Int.emod_sub_emod, ← Int.emod_add_emod, head, Int.emod_add_emod, Int.emod_sub_emod]
    congr 1
    cases role <;> simp [change, total] <;> omega

/-- One integer amount per side. -/
def sideValue (side : Role) (r : Register) (start : Nat) : List Role → Int
  | [] => 0
  | s :: rest => (if s = side then netValue (r start) 0 8 else 0) +
      sideValue side r (start+1) rest

private theorem netValue_add (a b : Nat → Int) (start n : Nat) :
    netValue (fun k => a k + b k) start n = netValue a start n + netValue b start n := by
  induction n generalizing start with
  | zero => rfl
  | succ n ih => simp only [netValue, ih]; omega

private theorem netValue_sub (a b : Nat → Int) (start n : Nat) :
    netValue (fun k => a k - b k) start n = netValue a start n - netValue b start n := by
  induction n generalizing start with
  | zero => rfl
  | succ n ih => simp only [netValue, ih]; omega

private theorem netValue_total (side : Role) (r : Register) (start : Nat) (rows : List Role) :
    netValue (fun k => total side r k start rows) 0 8 = sideValue side r start rows := by
  induction rows generalizing start with
  | nil => rfl
  | cons s rest ih =>
    by_cases e : s = side
    · simp [total, sideValue, e, netValue_add, ih]
    · simp [total, sideValue, e, ih]

/-- The carry bit encoding in value.rs uses three Boolean lanes per interior
carry and fixes both endpoints to zero. -/
def decodedCarry (bits : Nat → Nat → Bool) (offset k : Nat) : Int :=
  if k = 0 ∨ k = 8 then 0 else bitsValue (bits (k-1)) 3 - offset

set_option maxRecDepth 4096 in
theorem scheduledConservation (layout : AmountLayout) (profile : layout = transact ∨ layout = consolidate)
    (r s : Register) (paid : Nat → Int) (bits : Nat → Nat → Bool)
    (checked : ∀ row start, (row, start) ∈ layout.inputs ++ layout.outputs →
      AmountRows r row start)
    (payout : ∀ k, k < 8 → paid k = if layout.publicRange.isSome then r layout.carryRow k else 0)
    (payoutRange : ∀ start, layout.publicRange = some start → AmountRows r layout.carryRow start)
    (first : ∀ k, k < 8 → s 0 k = 0)
    (step : ∀ i, i < layout.carryRow → ∀ k, k < 8 →
      s (i+1) k % modulus = (s i k + change (layout.role i) (r i k)) % modulus)
    (gate : ∀ k, k < 8 →
      (s layout.carryRow k - paid k + decodedCarry bits layout.carryOffset k -
       65536 * decodedCarry bits layout.carryOffset (k+1)) % modulus = 0) :
    sideValue .input r 0 layout.rows = sideValue .output r 0 layout.rows + netValue paid 0 8 := by
  let rows := layout.rows
  let ins := fun k => total .input r k 0 rows
  let outs := fun k => total .output r k 0 rows
  have countIn : rows.count .input ≤ 8 := by
    rcases profile with rfl | rfl <;> decide
  have countOut : rows.count .output ≤ 3 := by
    rcases profile with rfl | rfl <;> decide
  have off : layout.carryOffset ≤ 3 := by rcases profile with rfl | rfl <;> decide
  have entry {i role} (h : rows[i]? = some role) : i < layout.carryRow ∧ layout.role i = role := by
    by_cases hi : i < layout.carryRow
    · simpa [rows, AmountLayout.rows, getElem?_pos, hi] using h
    · simp [rows, AmountLayout.rows, getElem?_neg, hi] at h
  have link {i role} (h : rows[i]? = some role) (active : role ≠ .idle)
      (k : Nat) (hk : k < 8) : 0 ≤ r i k ∧ r i k ≤ 65535 := by
    have hr := (entry h).2
    unfold AmountLayout.role at hr
    split at hr
    · rename_i hin
      obtain ⟨⟨_, start⟩, hmem, rfl⟩ := List.mem_map.mp hin
      exact (checked _ start (List.mem_append_left _ hmem)).limbBound k hk
    · split at hr
      · rename_i hout
        obtain ⟨⟨_, start⟩, hmem, rfl⟩ := List.mem_map.mp hout
        exact (checked _ start (List.mem_append_right _ hmem)).limbBound k hk
      · exact (active hr.symm).elim
  have net := sharesConserved (fun k => ins k - outs k - paid k) (decodedCarry bits layout.carryOffset)
    (by simp [decodedCarry]) (by simp [decodedCarry]) (by
      intro k hk
      have hi := total_bound .input r k rows 0 fun i h => by
        simpa using link h (by decide) k hk
      have ho := total_bound .output r k rows 0 fun i h => by
        simpa using link h (by decide) k hk
      have hp : 0 ≤ paid k ∧ paid k ≤ 65535 := by
        rw [payout k hk]
        cases e : layout.publicRange with
        | none => simp
        | some start => exact (payoutRange start e).limbBound k hk
      dsimp [ins, outs]
      omega) (by
      intro k _
      unfold decodedCarry
      split
      · decide
      · have := bitsValue_bound (bits (k-1)) 3; omega) (by
      intro k hk
      have h := run r s rows k 0 fun i role h => by
        obtain ⟨hi, rfl⟩ := entry h
        simpa using step i hi k hk
      simp [first k hk, rows, AmountLayout.rows] at h
      have hPaid := Int.add_emod_eq_add_emod_right (-paid k) h.symm
      have hCarry := Int.add_emod_eq_add_emod_right (decodedCarry bits layout.carryOffset k) hPaid
      have hNext := Int.add_emod_eq_add_emod_right (-(65536 * decodedCarry bits layout.carryOffset (k+1))) hCarry
      simpa only [Int.sub_eq_add_neg, ins, outs, rows, AmountLayout.rows] using
        hNext.trans (by simpa only [Int.sub_eq_add_neg] using gate k hk))

  rw [netValue_sub, netValue_sub, netValue_total, netValue_total] at net
  change sideValue .input r 0 rows = sideValue .output r 0 rows + netValue paid 0 8
  omega

end SealPool.ShareRows

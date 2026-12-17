import SealStark.EmptyLeaf

/-!
Adaptive ideal-permutation bound for collisions between two valid mixed
outer note blocks, allowing *both* forward and inverse observations. This
extends the single sentinel rectangle in EmptyLeaf. The earlier hit-set
count is adapted to a varying target determined by the previous replies.
-/
namespace SealStark.NoteBinding
open NoteCommitments PermutationSampling
open scoped Classical
noncomputable section
abbrev digestCount := KoalaBear.fieldSize^8
abbrev replyLimit := digestCount*65536^8
abbrev Entry := Input × Input
/-- Label the unexposed input/output pairs in the current orientation. -/
abbrev Wire (n) := Fin n × Fin n → Entry
def eligible : Set Input := Set.range EmptyLeaf.packOuter

theorem counted {α : Type} [Fintype α] {n} {s : Finset (Fin n)} (e : s → α)
    (inj : Function.Injective e) (size : Fintype.card α ≤ replyLimit) : s.card ≤ replyLimit := by
  rw [← Fintype.card_coe]
  exact (Fintype.card_le_of_injective e inj).trans size

theorem digest_size : Fintype.card Digest = digestCount := by
  simp [Digest,ShareGates.F,ZMod.card,digestCount]

/-- An adaptive step may turn the table around, but it cannot identify
two different remaining labels on either side of the permutation. -/
def Valid {n} (f : Wire n) : Prop :=
  ∃ a b : Fin n ↪ Input, (∀ x y, f (x,y) = (a x,b y)) ∨ (∀ x y, f (x,y) = (a y,b x))
def turn {n} (f : Wire n) (rev : Bool) : Wire n := if rev then f ∘ Prod.swap else f
def trim {n} (f : Wire (n+1)) (i j : Fin (n+1)) : Wire n :=
  f ∘ Prod.map (remaining i) (remaining j)

theorem turned {n} {f : Wire n} (ok : Valid f) (rev : Bool) : Valid (turn f rev) := by
  obtain ⟨a,b,e⟩ := ok
  refine ⟨a,b,?_⟩
  cases rev
  · exact e
  · rcases e with e|e
    · exact Or.inr (fun x y => e y x)
    · exact Or.inl (fun x y => e y x)

theorem trimmed {n} {f : Wire (n+1)} (ok : Valid f) (i j : Fin (n+1)) :
    Valid (trim f i j) := by
  obtain ⟨a,b,e|e⟩ := ok
  · exact ⟨(remaining i).trans a,(remaining j).trans b,Or.inl (fun x y => e _ _)⟩
  · exact ⟨(remaining j).trans a,(remaining i).trans b,Or.inr (fun x y => e _ _)⟩

def Conflict (s : Finset Digest) (p : Entry) := p.1 ∈ eligible ∧ left p.2 ∈ s
def replies {n} (f : Wire n) (s : Finset Digest) (i : Fin n) : Finset (Fin n) :=
  Finset.univ.filter (fun j => Conflict s (f (i,j)))

/-- In the forward direction, bound replies by a previously seen digest
and a free right half. In the inverse direction, count all possible outer
inputs, independently of the digest requested. -/
theorem small {n} {f : Wire n} (ok : Valid f) (s : Finset Digest) (size : s.card ≤ 65536^8)
    (i : Fin n) : (replies f s i).card ≤ replyLimit := by
  obtain ⟨a,b,e|e⟩ := ok
  · have h (j : replies f s i) : left (b j) ∈ s := by
      have r : Conflict s (f (i,j)) := (Finset.mem_filter.mp j.property).2
      rw [e] at r
      exact r.2
    let enc : replies f s i → s × Digest :=
      fun j => (⟨left (b j),h j⟩,right (b j))
    apply counted enc
    · intro x y eq
      apply Subtype.ext
      apply b.injective
      exact pair_ext (congrArg (fun z => z.1.val) eq) (congrArg Prod.snd eq)
    · rw [Fintype.card_prod,Fintype.card_coe,digest_size,mul_comm]
      exact Nat.mul_le_mul_left _ size
  · have h (j : replies f s i) : ∃ z, EmptyLeaf.packOuter z = a j := by
      have r : Conflict s (f (i,j)) := (Finset.mem_filter.mp j.property).2
      rw [e] at r
      exact r.1
    choose enc he using h
    apply counted enc
    · intro x y eq
      apply Subtype.ext
      apply a.injective
      rw [← he x,eq,he]
    · have hd : Fintype.card EmptyLeaf.Digits = 65536^8 := by simp [EmptyLeaf.Digits]
      rw [Fintype.card_prod,digest_size,hd]

/-- Include every reply digest in the target set, even for inputs outside
the mixed domain. This overcounts collisions and also handles shared use. -/
def Safe : Finset Digest → List Entry → Prop
  | _,[] => True
  | s,p::ps => ¬ Conflict s p ∧ Safe (insert (left p.2) s) ps

theorem avoids {s : Finset Digest} {ps : List Entry} (safe : Safe s ps) :
    ∀ p ∈ ps, ¬ Conflict s p := by
  induction ps generalizing s with
  | nil => simp
  | cons a l ih =>
    rw [Safe] at safe
    intro p hp h
    rcases List.mem_cons.mp hp with rfl|mem
    · exact safe.1 h
    · exact ih safe.2 p mem ⟨h.1,Finset.mem_insert_of_mem h.2⟩

theorem binding {s : Finset Digest} {ps : List Entry} (safe : Safe s ps) :
    ∀ p ∈ ps, ∀ q ∈ ps, p.1 ∈ eligible → q.1 ∈ eligible → left p.2 = left q.2 → p.1=q.1 := by
  induction ps generalizing s with
  | nil => simp
  | cons a l ih =>
    rw [Safe] at safe
    intro p hp q hq pIn qIn eq
    rcases List.mem_cons.mp hp with h|h <;> rcases List.mem_cons.mp hq with z|z
    · rw [h,z]
    · subst p
      exact (avoids safe.2 q z ⟨qIn,eq ▸ Finset.mem_insert_self ..⟩).elim
    · subst q
      exact (avoids safe.2 p h ⟨pIn,eq.symm ▸ Finset.mem_insert_self ..⟩).elim
    · exact ih safe.2 _ h _ z pIn qIn eq

def bad {q n} (plan : Strategy q n) (f : Wire n) (s : Finset Digest) : Finset (World n) :=
  Finset.univ.filter fun e => ¬ Safe s ((observations plan e).map f)

theorem clean_of_not_bad {q n} (plan : Strategy q n) (e : World n) (f : Wire n)
    (s : Finset Digest) (ok : e ∉ bad plan f s) : Safe s ((observations plan e).map f) := by
  unfold bad at ok
  simpa using ok

private theorem unfold_obs {q n} (rev : Bool) (i : Fin (n+1))
    (next : Fin (n+1) → Strategy q n) (f : Wire (n+1)) (e : World (n+1)) :
    let g := turn f rev
    let j := (expose rev i e).1
    (observations (.ask rev i next) e).map f =
      g (i,j) :: (observations (next j) (expose rev i e).2).map (trim g i j) := by
  cases rev <;> simp [observations,turn,trim,Function.comp_def]

/-- Split on the first fresh disclosure. Each possible answer leaves a
uniform permutation on one fewer point. The continuation may depend on
that answer, including its choice of direction. -/
theorem budget {q n} (plan : Strategy q n) (f : Wire n) (ok : Valid f) (s : Finset Digest)
    (cap : s.card + q ≤ 65536^8) (space : replyLimit*2^119+q ≤ n+1) :
    (bad plan f s).card * 2^119 ≤ q*Fintype.card (World n) := by
  induction plan generalizing s with
  | done => simp [bad,Safe,observations]
  | @ask q n rev i next ih =>
    let g := turn f rev
    have good := turned ok rev
    let u := replies g s i
    let new (j) := insert (left (g (i,j)).2) s
    let parts := fun j => bad (next j) (trim g i j) (new j)
    let seen := u ×ˢ (Finset.univ : Finset (World n))
    let rest := (Finset.univ.sigma parts).map (Equiv.sigmaEquivProd _ _).toEmbedding
    have inj : (bad (.ask rev i next) f s).card ≤ (seen ∪ rest).card := by
      refine Finset.card_le_card_of_injOn (expose rev i) ?_ (expose rev i).injective.injOn
      intro e he
      have fail := (Finset.mem_filter.mp he).2
      rw [unfold_obs,Safe] at fail
      let j := (expose rev i e).1
      by_cases clash : Conflict s (g (i,j))
      · exact Finset.mem_union_left _ (Finset.mem_product.mpr
          ⟨Finset.mem_filter.mpr ⟨Finset.mem_univ _,clash⟩,Finset.mem_univ _⟩)
      · apply Finset.mem_union_right
        exact Finset.mem_map.mpr ⟨⟨j,(expose rev i e).2⟩,
          Finset.mem_sigma.mpr ⟨Finset.mem_univ _,Finset.mem_filter.mpr
            ⟨Finset.mem_univ _,fun later => fail ⟨clash,later⟩⟩⟩,rfl⟩
    have count := inj.trans (Finset.card_union_le seen rest)
    simp only [seen,rest,Finset.card_product,Finset.card_univ,Finset.card_map,Finset.card_sigma] at count
    have each (j) : (parts j).card * 2^119 ≤ q*Fintype.card (World n) := by
      refine ih j (trim g i j) (trimmed good i j) (new j) ?_ ?_
      · have h : (new j).card ≤ s.card+1 := Finset.card_insert_le ..
        omega
      · omega
    apply (Nat.mul_le_mul_right (2^119) count).trans
    rw [Nat.add_mul,Finset.sum_mul]
    have many := Finset.sum_le_sum fun j (_ : j ∈ (Finset.univ : Finset (Fin (n+1)))) => each j
    simp only [Finset.sum_const,Finset.card_univ,Fintype.card_fin,nsmul_eq_mul] at many
    have room : u.card * 2^119 ≤ n+1 :=
      (Nat.mul_le_mul_right _ (small good s (by omega) i)).trans (by omega)
    have size : Fintype.card (World (n+1)) = (n+1)*Fintype.card (World n) := by
      simp [World,Fintype.card_perm,Nat.factorial_succ]
    rw [size]
    calc
      _ ≤ (n+1)*Fintype.card (World n) + (n+1)*(q*Fintype.card (World n)) :=
        add_le_add (by simpa [Nat.mul_right_comm] using Nat.mul_le_mul_right (Fintype.card (World n)) room) many
      _ = _ := by ring

def original : Wire EmptyLeaf.N := Prod.map EmptyLeaf.label.symm EmptyLeaf.label.symm

/-- Count bad worlds under uniform sampling. The zero digest is a target
before the first observation. Include all fresh claimed blocks in q. -/
theorem mixed {q} (plan : Strategy q EmptyLeaf.N) (cap : q ≤ 2^100) :
    (bad plan original {0}).card * 2^119 ≤ q*Fintype.card (World EmptyLeaf.N) := by
  apply budget plan original ⟨EmptyLeaf.label.symm.toEmbedding,EmptyLeaf.label.symm.toEmbedding,
      Or.inl (fun _ _ => rfl)⟩
  · rw [Finset.card_singleton]
    exact (Nat.add_le_add_left cap _).trans (by decide)
  · exact (Nat.add_le_add_left cap _).trans (by decide)

theorem outer (d : Digest) (n : Shares) : pair d (limbs n) ∈ eligible :=
  ⟨(d,fun i => ⟨(n.val / 65536^i.val)%65536,Nat.mod_lt _ (by decide)⟩),
    rfl⟩

/-- All observed final blocks with arbitrary first digest and eight
16-bit share limbs are nonzero and bind both inputs simultaneously. -/
theorem protected_blocks {q} (plan : Strategy q EmptyLeaf.N) (e : World EmptyLeaf.N)
    (clean : e ∉ bad plan original {0})
    {a b : Digest} {x y : Shares} {u v : Input}
    (ha : (pair a (limbs x),u) ∈ (observations plan e).map original)
    (hb : (pair b (limbs y),v) ∈ (observations plan e).map original) :
    left u ≠ 0 ∧ (left u = left v → a = b ∧ x = y) := by
  have safe := clean_of_not_bad plan e original {0} clean
  constructor
  · intro h
    exact avoids safe _ ha ⟨outer a x,Finset.mem_singleton.mpr h⟩
  · intro h
    have eq : pair a (limbs x) = pair b (limbs y) :=
      binding safe _ ha _ hb (outer a x) (outer b y) h
    exact ⟨by simpa only [read_left] using congrArg left eq,
      limbs_injective (by simpa only [read_right] using congrArg right eq)⟩

/-- View a concrete permutation through the same labels as the experiment.
The two *final* calls must have been disclosed. Equal commitments then bind
the shares and the first digest. Equality of the preimages and assets still
requires a separate argument about the first compression. -/
theorem observed_notes {q} (plan : Strategy q EmptyLeaf.N) (perm : Equiv.Perm Input)
    (clean : EmptyLeaf.label.permCongr perm ∉ bad plan original {0})
    (x y : Note)
    (seen : ∀ n ∈ [x,y], let b := second (fun i => left (perm i)) n
      (EmptyLeaf.label b,EmptyLeaf.label (perm b)) ∈
        observations plan (EmptyLeaf.label.permCongr perm)) :
    let hash := fun i => left (perm i)
    commit hash x ≠ 0 ∧ (commit hash x = commit hash y →
      hash (first x.pre x.asset) = hash (first y.pre y.asset) ∧ x.shares = y.shares) := by
  let hash := fun i => left (perm i)
  have present (n) (hn : n ∈ [x,y]) :
      (second hash n,perm (second hash n)) ∈
        (observations plan (EmptyLeaf.label.permCongr perm)).map original := by
    have mem := List.mem_map_of_mem (f := original) (seen n hn)
    simpa only [original,Prod.map_apply,Equiv.symm_apply_apply] using mem
  exact protected_blocks plan _ clean (present x (by simp)) (present y (by simp))

end
end SealStark.NoteBinding

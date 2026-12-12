module

public import SealStark.LeafDisclosure

/-! Merkle privacy when an oracle computation selects all openings before the
leaf bytes are disclosed, as in the two direct clients. -/

@[expose] public section

namespace SealStark.SelectedOpenings

open LeafOracle SaltQueries SealPool.OpeningBinding KoalaBear

/-- Queries on a given oracle path, counting a repeated input only once. -/
def reads {S : Type} (ask : S → Option Wire) (update : S → Wire → Digest → S)
    (h : Wire → Digest) : ℕ → S → Finset Wire
  | 0, _ => ∅
  | t+1, s => match ask s with
    | none => ∅
    | some q => insert q (reads ask update h t (update s q (h q)))

private theorem reads_card {S : Type} (ask : S → Option Wire) (update : S → Wire → Digest → S)
    (h : Wire → Digest) (t : ℕ) (s : S) : (reads ask update h t s).card ≤ t := by
  induction t generalizing s with
  | zero => simp [reads]
  | succ t ih =>
    cases eq : ask s with
    | none => simp [reads,eq]
    | some q => simpa only [reads,eq] using
        (Finset.card_insert_le q _).trans (Nat.succ_le_succ (ih (update s q (h q))))

private theorem same_run {S : Type} (ask : S → Option Wire) (update : S → Wire → Digest → S)
    (alt ref : Wire → Digest) (t : ℕ) (s : S)
    (agree : ∀ q ∈ reads ask update ref t s, alt q = ref q) :
    oracleRun ask update alt t s = oracleRun ask update ref t s := by
  induction t generalizing s with
  | zero => rfl
  | succ t ih =>
    cases eq : ask s with
    | none => simp [oracleRun,eq]
    | some q =>
      rw [oracleRun,oracleRun,eq]
      change oracleRun _ _ _ t (update s q (alt q)) = oracleRun _ _ _ t (update s q (ref q))
      rw [agree q (by simp [reads,eq])]
      exact ih _ (fun a ha => agree a (by simp [reads,eq,ha]))

private def candidate (q : Wire) : Salt := (directSuffix q).getD (fun _ => 0)

private theorem candidate_leaf (r : Wire) (salt : Salt) :
    candidate (r ++ saltBytes salt) = salt := by simp [candidate,directSuffix_append]

/-- For each target, guesses may depend on every other salt. The selected
salt's independent uniform coordinate still costs at most t/p^5. -/
theorem other_salts_count (n t : ℕ)
    (G : Fin (n+1) → (Fin n → Salt) → Finset Salt) (bound : ∀ i z, (G i z).card ≤ t) :
    (Finset.univ.filter (fun x : Fin (n+1) → Salt => ∃ i, x i ∈ G i (i.removeNth x))).card ≤
      (n+1)*t*(fieldSize^5)^n := by
  classical
  let target := fun i : Fin (n+1) => Finset.univ.filter (fun x : Fin (n+1) → Salt =>
    x i ∈ G i (i.removeNth x))
  have one (i : Fin (n+1)) : (target i).card ≤ t*(fieldSize^5)^n := by
    let E := fun z : Fin n → Salt => ↥(G i z)
    let enc (x : ↥(target i)) : Σ z, E z :=
      ⟨i.removeNth x.val, ⟨x.val i,(Finset.mem_filter.mp x.property).2⟩⟩
    have inj : Function.Injective enc := by
      intro x y eq
      apply Subtype.ext
      apply (Fin.insertNthEquiv (fun _ : Fin (n+1) => Salt) i).symm.injective
      change (x.val i,i.removeNth x.val) = (y.val i,i.removeNth y.val)
      exact Prod.ext (congrArg (fun z : Σ z, E z => z.2.val) eq) (congrArg Sigma.fst eq)
    have h := Fintype.card_le_of_injective enc inj
    rw [Fintype.card_coe, Fintype.card_sigma] at h
    apply h.trans
    calc
      _ ≤ ∑ _z : Fin n → Salt, t := Finset.sum_le_sum (fun z _ => by simpa [E] using bound i z)
      _ = _ := by simp [Salt,Nat.mul_comm]
  apply (Finset.card_le_card (t := Finset.univ.biUnion target) _).trans
  · simpa only [Finset.card_univ,Fintype.card_fin,Nat.mul_assoc] using
      Finset.card_biUnion_le_card_mul Finset.univ target _ (fun i _ => one i)
  · intro x hx
    obtain ⟨i,hi⟩ := (Finset.mem_filter.mp hx).2
    exact Finset.mem_biUnion.mpr ⟨i,Finset.mem_univ _,Finset.mem_filter.mpr ⟨Finset.mem_univ _,hi⟩⟩

/-- The selection computation may query the shared oracle before it names the
positions to disclose. Subsequent queries see those leaf bytes. Both phases
may adapt each new query to the entire preceding state. -/
structure Observer (I S : Type) where
  ask : S → Option Wire
  update : S → Wire → Digest → S
  initial : (LeafOracle.Tree I → Digest) → S
  select : S → Finset I
  disclose : (s : S) → (↥(select s) → Wire) → S

/-- The reference answers the selection phase with the
base oracle. It subsequently installs the entries it discloses. -/
noncomputable def reference {I S : Type} (obs : Observer I S) (labels : I → Digest)
    (base : Wire → Digest) (u t : ℕ) (key : I → Wire) : S :=
  let s := oracleRun obs.ask obs.update base u (obs.initial (root base labels))
  let entry := fun i : ↥(obs.select s) => key i.val
  let visible := program entry (fun i => labels i.val) base
  oracleRun obs.ask obs.update visible t (obs.disclose s entry)

/-- Fully programmed comparison game with roots, selection and disclosure
all evaluated using the same oracle. -/
noncomputable def fullView {I S : Type} (obs : Observer I S) (labels : I → Digest)
    (base : Wire → Digest) (u t : ℕ) (key : I → Wire) : S :=
  let full := program key labels base
  let s := oracleRun obs.ask obs.update full u (obs.initial (root full (full ∘ key)))
  oracleRun obs.ask obs.update full t (obs.disclose s fun i => key i.val)

private theorem visible_agrees {I : Type} (A : Finset I) (key : I → Wire) (inj : Function.Injective key)
    (labels : I → Digest) (base : Wire → Digest) (q : Wire)
    (away : ∀ i, i ∉ A → key i ≠ q) :
    program key labels base q = program (fun i : ↥A => key i.val) (fun i => labels i.val) base q := by
  classical
  by_cases h : ∃ i, key i = q
  · obtain ⟨i,rfl⟩ := h
    have mem : i ∈ A := by_contra (fun miss => away i miss rfl)
    rw [program_at key inj]
    exact (program_at (fun j : ↥A => key j.val) (inj.comp Subtype.val_injective)
      (fun j => labels j.val) base ⟨i,mem⟩).symm
  · rw [program_away key _ _ _ (not_exists.mp h), program_away (fun i : ↥A => key i.val) (fun i => labels i.val) base q (fun i => not_exists.mp h i.val)]

/-- For k=n+1 salted leaves, selection using up to u hash queries followed by
disclosure and up to t further hash queries costs at most
(choose(k,2)+k*(u+t))/p^5. Here the root labels, independent base oracle,
observer coins and row data as functions of the respective leaf's final salt
are fixed. The oracle selects the whole set before any opening bytes are read. -/
theorem selected_count {S : Type} [DecidableEq S] (c : Bool) (n u t : ℕ)
    (obs : Observer (Fin (n+1)) S) (labels : Fin (n+1) → Digest) (base : Wire → Digest)
    (row : Fin (n+1) → Salt → Wire)
    (lengths : ∀ i salt, (row i salt ++ saltBytes salt).length ∈ sizes c) :
    let k := n+1
    let key := fun (x : Fin k → Salt) i => row i (x i) ++ saltBytes (x i)
    (Finset.univ.filter (fun x => fullView obs labels base u t (key x) ≠
      reference obs labels base u t (key x))).card * fieldSize^5 ≤
        (k.choose 2+k*(u+t))*(fieldSize^5)^k := by
  classical
  intro k key
  let start := obs.initial (root base labels)
  let s := oracleRun obs.ask obs.update base u start
  let A := obs.select s
  let before := reads obs.ask obs.update base u start
  let entry := fun (x : Fin k → Salt) (j : ↥A) => key x j.val
  let visible := fun x => program (entry x) (fun j => labels j.val) base
  let after := fun x => reads obs.ask obs.update (visible x) t (obs.disclose s (entry x))
  let G := fun (i : Fin k) (z : Fin n → Salt) =>
    (before ∪ after (i.insertNth (fun _ => 0) z)).image candidate
  have budget (i z) : (G i z).card ≤ u+t :=
    Finset.card_image_le.trans ((Finset.card_union_le _ _).trans
      (Nat.add_le_add (reads_card _ _ _ u _) (reads_card _ _ _ t _)))
  let dup := Finset.univ.filter (fun x : Fin k → Salt => ¬ Function.Injective x)
  let hit := Finset.univ.filter (fun x : Fin k → Salt => ∃ i, x i ∈ G i (i.removeNth x))
  have same (x : Fin k → Salt) (unique : Function.Injective x)
      (miss : ∀ i, x i ∉ G i (i.removeNth x)) :
      fullView obs labels base u t (key x) = reference obs labels base u t (key x) := by
    let full := program (key x) labels base
    have inj := distinct_keys (fun i => row i (x i)) x unique
    have original : obs.initial (root full (full ∘ key x)) = start := by
      apply congrArg obs.initial
      funext tree
      exact programmed_root (key x) inj (fun i e => sizes_separate c (e ▸ lengths i (x i))) labels base tree
    have first : oracleRun obs.ask obs.update full u start = s := by
      apply same_run
      intro q hq
      apply program_away
      intro i eq
      apply miss i
      exact Finset.mem_image.mpr ⟨q, Finset.mem_union_left _ hq, eq ▸ candidate_leaf _ _⟩
    have last : oracleRun obs.ask obs.update full t (obs.disclose s (entry x)) =
        oracleRun obs.ask obs.update (visible x) t (obs.disclose s (entry x)) := by
      apply same_run
      intro q hq
      apply visible_agrees A (key x) inj labels base
      intro i hidden eq
      have unchanged : entry (i.insertNth (fun _ => 0) (i.removeNth x)) = entry x := by
        funext j
        have ne : j.val ≠ i := fun e => hidden (e ▸ j.property)
        simp only [entry,key,Fin.insertNth_removeNth,Function.update_of_ne ne]
      have sameAfter : after (i.insertNth (fun _ => 0) (i.removeNth x)) = after x := by
        simp only [after,visible,unchanged]
      apply miss i
      refine Finset.mem_image.mpr ⟨q, Finset.mem_union_right _ ?_, eq ▸ candidate_leaf _ _⟩
      rw [sameAfter]
      exact hq
    unfold fullView reference
    dsimp only
    rw [original,first]
    exact last
  let diff := Finset.univ.filter (fun x => fullView obs labels base u t (key x) ≠ reference obs labels base u t (key x))
  have cover : diff.card ≤ (dup ∪ hit).card := Finset.card_le_card (s := diff) (by
    intro x hx
    by_cases unique : Function.Injective x
    · apply Finset.mem_union_right _ (Finset.mem_filter.mpr ⟨Finset.mem_univ _,?_⟩)
      by_contra nohit
      exact (Finset.mem_filter.mp hx).2 (same x unique (not_exists.mp nohit))
    · exact Finset.mem_union_left _ (Finset.mem_filter.mpr ⟨Finset.mem_univ _,unique⟩))
  have guesses : hit.card*fieldSize^5 ≤ k*(u+t)*(fieldSize^5)^k := by
    simpa only [k,pow_succ (fieldSize^5) n,Nat.mul_assoc] using
      Nat.mul_le_mul_right (fieldSize^5) (other_salts_count n (u+t) G budget)
  calc
    _ ≤ (dup.card+hit.card)*fieldSize^5 := Nat.mul_le_mul_right _ (cover.trans (Finset.card_union_le _ _))
    _ = dup.card*fieldSize^5 + hit.card*fieldSize^5 := Nat.add_mul _ _ _
    _ ≤ _ := by rw [Nat.add_mul]; exact Nat.add_le_add (repeated_salts k) guesses

/-- Only the entries requested by the reference selector can influence its
subsequent view. Two different sets of private rows can use the same
reference whenever their serialized disclosures agree. -/
theorem reference_congr {I S : Type} (obs : Observer I S) (labels : I → Digest)
    (base : Wire → Digest) (u t : ℕ) (a b : I → Wire)
    (equal : ∀ i ∈ obs.select (oracleRun obs.ask obs.update base u (obs.initial (root base labels))),
      a i = b i) :
    reference obs labels base u t a = reference obs labels base u t b := by
  let s := oracleRun obs.ask obs.update base u (obs.initial (root base labels))
  have rows : (fun i : ↥(obs.select s) => a i.val) = fun i : ↥(obs.select s) => b i.val :=
    funext (fun i => equal i i.property)
  unfold reference
  dsimp only
  rw [rows]

/-- For two private row tables whose selected rows agree, bound the chance of
distinguishing them through the completely programmed Merkle forest, even if
the honest roots and both selector executions would otherwise diverge. -/
theorem hidden_rows {S : Type} [DecidableEq S] (c : Bool) (n u t : ℕ)
    (obs : Observer (Fin (n+1)) S) (labels : Fin (n+1) → Digest) (base : Wire → Digest)
    (a b : Fin (n+1) → Salt → Wire)
    (alen : ∀ i salt, (a i salt ++ saltBytes salt).length ∈ sizes c)
    (blen : ∀ i salt, (b i salt ++ saltBytes salt).length ∈ sizes c)
    (equal : ∀ i ∈ obs.select (oracleRun obs.ask obs.update base u (obs.initial (root base labels))),
      ∀ salt, a i salt = b i salt) :
    let k := n+1
    let keys := fun (table : Fin k → Salt → Wire) (x : Fin k → Salt) i => table i (x i) ++ saltBytes (x i)
    (Finset.univ.filter (fun x => fullView obs labels base u t (keys a x) ≠
      fullView obs labels base u t (keys b x))).card * fieldSize^5 ≤
        2*((k.choose 2+k*(u+t))*(fieldSize^5)^k) := by
  classical
  intro k keys
  let bad := fun table => Finset.univ.filter (fun x =>
    fullView obs labels base u t (keys table x) ≠ reference obs labels base u t (keys table x))
  let diff := Finset.univ.filter (fun x => fullView obs labels base u t (keys a x) ≠
    fullView obs labels base u t (keys b x))
  have cover : diff.card ≤ (bad a ∪ bad b).card := Finset.card_le_card (s := diff) (by
    intro x hx
    by_contra outside
    have good (table) (ok : x ∉ bad table) : fullView obs labels base u t (keys table x) =
        reference obs labels base u t (keys table x) :=
      by_contra fun ne => ok (Finset.mem_filter.mpr ⟨Finset.mem_univ _,ne⟩)
    have ref := reference_congr obs labels base u t (keys a x) (keys b x)
      (fun i h => congrArg (· ++ saltBytes (x i)) (equal i h (x i)))
    exact (Finset.mem_filter.mp hx).2 ((good a (fun h => outside (Finset.mem_union_left _ h))).trans
      (ref.trans (good b (fun h => outside (Finset.mem_union_right _ h))).symm)))
  calc
    _ ≤ ((bad a).card+(bad b).card)*fieldSize^5 := Nat.mul_le_mul_right _
      (cover.trans (Finset.card_union_le _ _))
    _ = (bad a).card*fieldSize^5+(bad b).card*fieldSize^5 := Nat.add_mul _ _ _
    _ ≤ _ := by rw [two_mul]; exact Nat.add_le_add
                  (selected_count c n u t obs labels base a alen) (selected_count c n u t obs labels base b blen)

end SealStark.SelectedOpenings

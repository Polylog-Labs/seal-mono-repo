import SealStark.RecursiveExtraction

/-!
The traversal takes one algorithm per proof family and returns ordered
client traces for the 16-slot instance. Each call sees the journal extended
by all preceding calls. The caller supplies the algorithms and justifies
their cost annotations. RecursiveExtraction.Good alone gives existence.
-/
namespace SealStark.ExtractionTraversal

open SealPool KoalaBear StatementSponge StatementReexport BatchSettlementSoundness
open RecursiveExtraction

variable {E P A B TVal : Type} {b c n : ℕ}

/-- Charge each new journal entry once. The algorithm also declares a
cost for other work, including retries without a new journal entry. -/
structure Attempt (E A : Type) (budget : ℕ) where
  events : List E
  cost : ℕ
  within : cost + events.length ≤ budget
  value : Option A

/-- Every call, including the final unsuccessful call, is recorded in
preorder. A complete run consumes the entire schedule. -/
structure Record (E A : Type) (budget : ℕ) (plan : List Site) where
  events : List E
  cost : ℕ
  within : cost + events.length ≤ budget
  sites : List Site
  answer : Except Site A
  limited : sites <+: plan
  success : ∀ a, answer = .ok a → sites = plan
  failed : ∀ s, answer = .error s → ∃ before, sites = before ++ [s]

abbrev Program (E A : Type) (budget : ℕ) (plan : List Site) :=
  List E → Record E A budget plan

def single (s : Site) (f : List E → Attempt E A b) : Program E A b [s] :=
  fun h => by
    let d := f h
    exact {
      events := d.events
      cost := d.cost
      within := d.within
      sites := [s]
      answer := match d.value with | some a => .ok a | none => .error s
      limited := List.prefix_rfl
      success := fun _ _ => rfl
      failed := by
        intro i e
        cases hd : d.value <;> rw [hd] at e
        · cases e
          exact ⟨[],rfl⟩
        · cases e
    }

def done (x : A) : Program E A 0 [] := fun _ => {
  events := []
  cost := 0
  within := le_rfl
  sites := []
  answer := .ok x
  limited := List.prefix_rfl
  success := fun _ _ => rfl
  failed := by simp
}

/-- A failure short-circuits. There is no fork or history reset. -/
def followed {firstPlan nextPlan : List Site}
    (x : Program E A b firstPlan) (f : A → Program E B c nextPlan) :
    Program E B (b+c) (firstPlan ++ nextPlan) := fun history => by
  let d := x history
  cases h : d.answer with
  | error s =>
    exact {
      events := d.events
      cost := d.cost
      within := d.within.trans (Nat.le_add_right _ _)
      sites := d.sites
      answer := .error s
      limited := d.limited.trans (List.prefix_append ..)
      success := by simp
      failed := by
        intro i he
        cases he
        exact d.failed s h
    }
  | ok a =>
    let y := f a (history ++ d.events)
    exact {
      events := d.events ++ y.events
      cost := d.cost + y.cost
      within := by
        rw [List.length_append]
        have := d.within
        have := y.within
        omega
      sites := d.sites ++ y.sites
      answer := y.answer
      limited := by
        obtain ⟨tail,eq⟩ := y.limited
        exact ⟨tail,by rw [d.success a h,List.append_assoc,eq]⟩
      success := by
        intro z hz
        rw [d.success a h,y.success z hz]
      failed := by
        intro i he
        obtain ⟨pre,eq⟩ := y.failed i he
        exact ⟨d.sites ++ pre,by rw [eq,List.append_assoc]⟩
    }

structure Request (rel : P → TVal → Prop) where
  packet : P
  statement : TVal
  checked : rel packet statement

/-- The packet type can include the local key and statement binding.
The predicates may close over one fixed experiment. -/
abbrev View (P : Type) := P → Accepted
abbrev ClientQ (v : View P) (i : Fin 16) := Request (fun p => (v p).client i)
abbrev Lower (P : Type) (n : ℕ) := P → Fin n → Digest8 → Prop
abbrev At (rel : Lower P n) (i : Fin n) := Request (fun p => rel p i)

structure RawTrace (s : Row76) where
  t : DirectRootGate.Trace
  words : DirectRootGate.Words
  gates : PathSchedule.Schedule.SettlementInputs.Checks t words
  loaded : ∀ i : Fin 76, words i.val = s.get i

structure ClientData (v : View P) where
  index : Fin 16
  request : ClientQ v index
  data : RawTrace request.statement

abbrev ids {v : View P} (xs : List (ClientData v)) := xs.map (fun x => x.index.val)

def presents {v : View P} (xs : List (ClientData v)) (s : Row76) : Prop :=
  ∃ x ∈ xs, x.request.statement = s

theorem leaf {v : View P} {xs : List (ClientData v)} {s : Row76}
    (w : presents xs s) : Leaf s := by
  obtain ⟨x,_,rfl⟩ := w
  exact ⟨x.data.t,x.data.words,x.data.gates,x.data.loaded⟩

structure Opened (v : View P) (h pos : ℕ) (out : Digest8) where
  leaves : List (ClientData v)
  order : ids leaves = List.range' (pos * 2^h) (2^h)
  tree : PublishedTree reference (presents leaves) h out

structure FirstStep (v : View P) (i : Fin 8) (out : Digest8) where
  l : ClientQ v (left i)
  r : ClientQ v (right i)
  digest : Digest8
  layer : Layer Field 8
  run : TreeRun 0 reference (.pair (.leaf l.statement) (.leaf r.statement)) digest
  sink : Checks layer digest.get out.get

structure PairStep (child : Lower P (2*n)) (i : Fin n) (out : Digest8) where
  l : At child (left i)
  r : At child (right i)
  rows : List (Row Field)
  layer : Layer Field 8
  run : Run 0 reference true (fun _ => 0) (blocks (l.statement.toList ++ r.statement.toList)) rows
  sink : Checks layer (digestOfRows 0 rows).get out.get

variable {v : View P} {i : Fin n} {h : ℕ} {out : Digest8}

def first {j : Fin 8} (x : FirstStep v j out)
    (a : RawTrace x.l.statement) (d : RawTrace x.r.statement) : Opened v 1 j.val out :=
  let l : ClientData v := ⟨left j,x.l,a⟩
  let r : ClientData v := ⟨right j,x.r,d⟩
  {
    leaves := [l,r]
    order := by
      change [2*j.val,2*j.val+1] = List.range' (j.val * 2) 2
      rw [Nat.mul_comm j.val]
      rfl
    tree := .l1 ⟨l,by simp,rfl⟩ ⟨r,by simp,rfl⟩ x.run x.sink
  }

def join {child : Lower P (2*n)} (x : PairStep child i out)
    (l : Opened v h (left i).val x.l.statement)
    (r : Opened v h (right i).val x.r.statement) : Opened v (h+1) i.val out where
  leaves := l.leaves ++ r.leaves
  order := by
    rw [ids,List.map_append,← ids,← ids,l.order,r.order]
    simp only [left,right,Nat.add_mul,one_mul,List.range'_append_1]
    congr 1 <;> ring
  tree := by
    apply PublishedTree.pair (l.tree.imp _) (r.tree.imp _) x.run x.sink
    · rintro s ⟨y,hy,e⟩
      exact ⟨y,List.mem_append_left _ hy,e⟩
    · rintro s ⟨y,hy,e⟩
      exact ⟨y,List.mem_append_right _ hy,e⟩

structure RelayStep (child : P → Limbs → Prop) (claim : Limbs) where
  input : Request child
  layer : Layer Field 16
  checked : Checks layer input.statement claim

structure KStep (v : View P) (claim : Limbs) where
  packet : P
  rows : KRows (v packet) claim

abbrev reqR (v : View P) := Request (fun p => (v p).r)
abbrev reqW (v : View P) := Request (fun p => (v p).w)
abbrev reqK (v : View P) := Request (fun p => (v p).k)
abbrev rel1 (v : View P) : Lower P 8 := fun p => (v p).l1
abbrev rel2 (v : View P) : Lower P 4 := fun p => (v p).l2
abbrev rel3 (v : View P) : Lower P 2 := fun p => (v p).l3
abbrev rel4 (v : View P) : Lower P 1 := fun p => (v p).l4

/-- Separate resource budgets per family, including journal extensions. -/
structure Budget where
  root : ℕ
  wrap : ℕ
  keccak : ℕ
  four : ℕ
  three : ℕ
  two : ℕ
  one : ℕ
  client : ℕ

def chain (node children : ℕ) := node + (children + children)
def Budget.d1 (b : Budget) := chain b.one b.client
def Budget.d2 (b : Budget) := chain b.two b.d1
def Budget.d3 (b : Budget) := chain b.three b.d2
def Budget.d4 (b : Budget) := chain b.four b.d3
def Budget.total (b : Budget) := b.root + (b.wrap + (b.keccak + b.d4))

theorem total_cost (b : Budget) : b.total =
    b.root + b.wrap + b.keccak + b.four + 2*b.three + 4*b.two + 8*b.one + 16*b.client := by
  unfold Budget.total Budget.d4 Budget.d3 Budget.d2 Budget.d1 chain
  omega

abbrev Local (E A : Type) (bound : ℕ) := List E → Attempt E A bound

/-- These eight algorithms are inputs, parameterized by the current packet
and its checked statement. Soundness of each packet interface is external. -/
structure Extractors (v : View P) (E : Type) (cost : Budget) where
  root (x : reqR v) : Local E (RelayStep (fun p => (v p).w) x.statement) cost.root
  wrap (x : reqW v) : Local E (RelayStep (fun p => (v p).k) x.statement) cost.wrap
  k (x : reqK v) : Local E (KStep v x.statement) cost.keccak
  l4 (x : At (rel4 v) 0) : Local E (PairStep (n := 1) (rel3 v) 0 x.statement) cost.four
  l3 (i : Fin 2) (x : At (rel3 v) i) : Local E (PairStep (n := 2) (rel2 v) i x.statement) cost.three
  l2 (i : Fin 4) (x : At (rel2 v) i) : Local E (PairStep (n := 4) (rel1 v) i x.statement) cost.two
  l1 (i : Fin 8) (x : At (rel1 v) i) : Local E (FirstStep v i x.statement) cost.one
  client (i : Fin 16) (x : ClientQ v i) : Local E (RawTrace x.statement) cost.client

variable {cost : Budget} (e : Extractors v E cost)

def calls1 (i : Fin 8) : List Site := [.l1 i,.client (left i),.client (right i)]
def calls2 (i : Fin 4) : List Site := .l2 i :: (calls1 (left i) ++ calls1 (right i))
def calls3 (i : Fin 2) : List Site := .l3 i :: (calls2 (left i) ++ calls2 (right i))

/-- All proof occurrences count, even when two leaves carry identical padding. -/
def schedule : List Site :=
  .r :: .w :: .k :: .l4 :: (calls3 0 ++ calls3 1)

theorem unique_sites : schedule.Nodup := by decide

theorem all_sites (s : Site) : s ∈ schedule := by
  have full : schedule.toFinset = Finset.univ := by
    apply Finset.eq_univ_of_card
    rw [List.toFinset_card_of_nodup unique_sites,occurrences]
    rfl
  exact List.mem_toFinset.mp (full.symm ▸ Finset.mem_univ s)

def level1 (i : Fin 8) (x : At (rel1 v) i) :
    Program E (Opened v 1 i.val x.statement) cost.d1 (calls1 i) :=
  followed (single (.l1 i) (e.l1 i x)) fun branch =>
  followed (single (.client (left i)) (e.client (left i) branch.l)) fun l =>
  followed (single (.client (right i)) (e.client (right i) branch.r)) fun r =>
  done (first branch l r)

def level2 (i : Fin 4) (x : At (rel2 v) i) :
    Program E (Opened v 2 i.val x.statement) cost.d2 (calls2 i) :=
  followed (single (.l2 i) (e.l2 i x)) fun branch =>
  followed (level1 e (left i) branch.l) fun l =>
  followed (level1 e (right i) branch.r) fun r =>
  done (join branch l r)

def level3 (i : Fin 2) (x : At (rel3 v) i) :
    Program E (Opened v 3 i.val x.statement) cost.d3 (calls3 i) :=
  followed (single (.l3 i) (e.l3 i x)) fun branch =>
  followed (level2 e (left i) branch.l) fun l =>
  followed (level2 e (right i) branch.r) fun r =>
  done (join branch l r)

def level4 (x : At (rel4 v) 0) :
    Program E (Opened v 4 0 x.statement) cost.d4 (.l4 :: (calls3 0 ++ calls3 1)) :=
  followed (single .l4 (e.l4 x)) fun branch =>
  followed (level3 e (left (0 : Fin 1)) branch.l) fun l =>
  followed (level3 e (right (0 : Fin 1)) branch.r) fun r =>
  done (join branch l r)

/-- A successful execution returns trace data for each occurrence. The
published-tree premise speaks only about rows in this exact output list. -/
structure Output (v : View P) (claim : Limbs) where
  clients : List (ClientData v)
  order : ids clients = List.range' 0 16
  batch : BatchRows (presents clients) reference .sixteen claim

def Output.rows {claim : Limbs} (o : Output v claim) : BatchRows Leaf reference .sixteen claim :=
  { o.batch with children := o.batch.children.imp (fun _ w => leaf w) }

def finish {claim : Limbs} (r : RelayStep (fun p => (v p).w) claim)
    (w : RelayStep (fun p => (v p).k) r.input.statement)
    (k : KStep v w.input.statement) (t : Opened v 4 0 k.rows.digest) :
    Output v claim where
  clients := t.leaves
  order := t.order
  batch := {
    slots := k.rows.slots
    childDigest := k.rows.digest
    children := t.tree
    kTree := k.rows.tree
    wires := k.rows.wires
    bits := k.rows.bits
    words := k.rows.words
    states := k.rows.states
    absorb := k.rows.absorb
    wrapLayer := w.layer
    rootLayer := r.layer
    wrapped := r.input.statement
    wrap := by
      have good := w.checked
      rw [← k.rows.exported] at good
      exact good
    root := r.checked
  }

def extract (x : reqR v) : Program E (Output v x.statement) cost.total schedule := by
  let run := followed (single .r (e.root x)) fun r =>
    followed (single .w (e.wrap r.input)) fun w =>
    followed (single .k (e.k w.input)) fun k =>
    followed (level4 e ⟨k.packet,k.rows.digest,k.rows.accepted⟩) fun t =>
    done (finish r w k t)
  exact run

/-- Count fresh journal entries only. A longer prior history cannot
consume the budget a second time. -/
theorem resources (x : reqR v) (history : List E) :
    (extract e x history).cost + (history ++ (extract e x history).events).length ≤
      history.length + cost.total := by
  rw [List.length_append]
  have := (extract e x history).within
  omega

theorem success (x : reqR v) (history : List E) (o : Output v x.statement)
    (ok : (extract e x history).answer = .ok o) :
    (extract e x history).sites = schedule ∧
    (extract e x history).cost + (extract e x history).events.length ≤ cost.total ∧
    ids o.clients = List.range' 0 16 ∧ o.clients.length = 16 ∧
    Nonempty (BatchRows Leaf reference .sixteen x.statement) := by
  refine ⟨(extract e x history).success _ ok, (extract e x history).within,
    o.order, ?_, ⟨o.rows⟩⟩
  have len := congrArg List.length o.order
  simpa [ids] using len

theorem failure (x : reqR v) (history : List E) (s : Site)
    (bad : (extract e x history).answer = .error s) :
    s ∈ (extract e x history).sites ∧ (extract e x history).sites <+: schedule ∧
    (extract e x history).sites.Nodup ∧ (extract e x history).sites.length ≤ 34 ∧
    (extract e x history).cost + (extract e x history).events.length ≤ cost.total := by
  obtain ⟨pre,last⟩ := (extract e x history).failed s bad
  have initial := (extract e x history).limited
  exact ⟨by rw [last]; simp, initial, unique_sites.sublist initial.sublist,
    initial.length_le, (extract e x history).within⟩

/-- The residual event singles out a site the traversal actually reached. -/
def stopped (x : reqR v) (history : List E) : Prop :=
  ∃ i, (extract e x history).answer = .error i ∧ i ∈ (extract e x history).sites

open NoteCommitments PathSchedule.Schedule

/-- Feed the data returned by the traversal to the packed settlement result.
Even a perfect traversal does not resolve the three collision alternatives. -/
theorem settlement {H : Hash Digest} {hash : RootSplit.Hash}
    {preprocessed : OpeningBinding.Digest} {heads : RootSplit.Heads} {words} {n : ℕ}
    {D : Type} [DecidableEq D] (dep : SealPool.Deployment D) (env : SealPool.Env)
    (pool : Fin n → SealPool.Slot D) (before : Fin n → SealPool.State D)
    (evaluated : RootSplit.EvaluatedClaims heads words)
    (route : Route hash preprocessed heads .sixteen) (bound : n ≤ 16)
    (raw : Fin (304*n) → Byte) (pad : Fin 304 → Byte)
    (checked : ∀ (s : Fin n) g i,
      (PackedSettlementDecode.read (packedPayload raw pad) s g i).toNat < fieldSize)
    (packet : P) (history : List E)
    (auth : RootSplit.AuthenticatedRows hash preprocessed heads words →
      (v packet).r (digestValues (keccak (List.ofFn raw ++ packedPadding n pad))))
    (ledger : Fin n → List Note)
    (registered : ∀ i, Settles dep env pool before i →
      TransactStatement.root (BatchStatement.decode raw i) =
        rootOf H ((ledger i).map (commit directHash)))
    (node : ∀ a b, H.out (.node a b) = directHash (pair a b)) (zero : H.zero = 0) :
    ((PerSlot H reference (BatchStatement.decode raw) ledger (Settles dep env pool before) ∨
      PoseidonCollision reference ∨ KeccakCollision) ∨ CacheCollision hash preprocessed heads) ∨
      ∃ a : RootSplit.AuthenticatedRows hash preprocessed heads words,
        stopped e ⟨packet,_,auth a⟩ history := by
  apply or_iff_not_imp_right.mpr
  intro noStop
  apply sixteen_from_traces dep env pool before evaluated route bound raw pad
    checked _ ledger registered node zero
  intro a
  let x : reqR v := ⟨packet,_,auth a⟩
  cases h : (extract e x history).answer with
  | ok o => exact ⟨o.rows⟩
  | error i => exact False.elim (noStop ⟨a,i,h,(failure e x history i h).1⟩)

open MeasureTheory
open scoped ENNReal

/-- An experiment may reject before a checked root packet exists. In that
case there is no call and no extractor charge. -/
def visited (x : Option (reqR v)) (history : List E) (i : Site) : Prop :=
  ∃ a, x = some a ∧ i ∈ (extract e a history).sites

def failedAt (x : Option (reqR v)) (history : List E) (i : Site) : Prop :=
  ∃ a, x = some a ∧ (extract e a history).answer = .error i

/-- An accepted input for which the traversal returns no checked output. -/
def unanswered (x : Option (reqR v)) (history : List E) : Prop :=
  ∃ a, x = some a ∧ ¬ ∃ o, (extract e a history).answer = .ok o

theorem failure_site (x : Option (reqR v)) (history : List E)
    (bad : unanswered e x history) :
    ∃ i, visited e x history i ∧ failedAt e x history i := by
  obtain ⟨a,started,missing⟩ := bad
  cases h : (extract e a history).answer with
  | ok o => exact (missing ⟨o,h⟩).elim
  | error i => exact ⟨i,⟨a,started,(failure e a history i h).1⟩,⟨a,started,h⟩⟩

/-- One sampled world fixes the oracles, packets, extractor coins and prior
history. The local hypothesis must hold *on the histories that actually
reach i*, after excluding the shared exception. It requires no division by
the probability of reaching a site and no independence assumption. -/
theorem reached_bound {Ω : Type} [MeasurableSpace Ω] (μ : Measure Ω)
    (world : Ω → View P) (machine : ∀ w, Extractors (world w) E cost)
    (start : ∀ w, Option (reqR (world w))) (prior : Ω → List E)
    (shared : Set Ω) (ε : Site → ℝ≥0∞)
    (charge : ∀ i, μ {w | w ∉ shared ∧ visited (machine w) (start w) (prior w) i ∧
        failedAt (machine w) (start w) (prior w) i} ≤
      ε i * μ {w | w ∉ shared ∧ visited (machine w) (start w) (prior w) i}) :
    μ {w | unanswered (machine w) (start w) (prior w)} ≤
      μ shared + ∑ i, ε i * μ {w | w ∉ shared ∧ visited (machine w) (start w) (prior w) i} := by
  let bad (i : Site) := {w | w ∉ shared ∧ visited (machine w) (start w) (prior w) i ∧
    failedAt (machine w) (start w) (prior w) i}
  refine le_trans (measure_mono (t := shared ∪ ⋃ i, bad i) ?_) ?_
  · intro w hw
    by_cases outside : w ∈ shared
    · exact Or.inl outside
    obtain ⟨i,called,failed⟩ := failure_site (machine w) (start w) (prior w) hw
    exact Or.inr (Set.mem_iUnion.mpr ⟨i,outside,called,failed⟩)
  · exact (measure_union_le _ _).trans (add_le_add le_rfl
      ((measure_iUnion_fintype_le μ bad).trans (Finset.sum_le_sum fun i _ => charge i)))

end SealStark.ExtractionTraversal

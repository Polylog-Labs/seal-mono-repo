module

public import SealStark.FirstAlphaBridge

/-! Programming the first withdrawal challenge in either request order. -/

@[expose] public section

namespace SealStark.FirstAlphaBridge.Online

open OracleComp OracleSpec
open scoped Classical ProbabilityTheory

noncomputable section

/-- The sampled quintic is a record of a query already made to the ideal
oracle. A typed call still obtains its answer from that oracle. -/
structure Entry where
  value : Quintic
  first : Digest
  tail : Digest × Fin 9

structure Tables where
  keys : AlphaKey → Option Entry
  refills : RefillTrace.Cache

def empty : Tables := ⟨fun _ => none, fun _ => none⟩

def record (k : AlphaKey) (z : Quintic) (s : Tables) (v : RefillTrace.View) : Entry × Tables :=
  let a : Entry := ⟨z, v.first, v.tail.getD (0,0)⟩
  (a, ⟨Function.update s.keys k (some a), v.cache⟩)

/-- Both the raw prefix and the typed request go through this table.
Only the first request draws coins for the conditional sampler. -/
def lookup (seed : TraceAlpha.Seed) (extra : ℕ) (k : AlphaKey) (z : Quintic) (s : Tables) :
    IdealComp (Entry × Tables) :=
  match s.keys k with
  | some a => pure (a,s)
  | none => record k z s <$> liftComp
      (RefillTrace.program (AlphaPrefix.initial seed (alphaKeyEquiv.symm k)) extra s.refills z) IdealAPI

def finish (seed : TraceAlpha.Seed) (extra : ℕ) (k : AlphaKey) (z : Quintic) :
    StateT Tables IdealComp (Digest × Fin 9) :=
  fun s => Prod.map Entry.tail id <$> lookup seed extra k z s

def forward (bs : List UInt8) : IdealComp Digest :=
  liftM (IdealAPI.query (.inr (.inl bs)))

/-- Previously exposed refills take priority. A new raw 32-byte
answer is reserved before any later conditional sampling. -/
def raw (seed : TraceAlpha.Seed) (extra : ℕ) (bs : List UInt8) : StateT Tables IdealComp Digest :=
  fun s => match prefixKey seed bs with
    | some k => do
      let z ← liftM (IdealAPI.query (.inr (.inr k)))
      Prod.map Entry.first id <$> lookup seed extra k z s
    | none =>
      if bs.length = 32 then
        let d := RefillTrace.index (LeafOracle.wire bs)
        match s.refills d with
        | some y => pure (y,s)
        | none => (fun y => (y, {s with refills := Function.update s.refills d (some y)}))
            <$> forward bs
      else (fun y => (y,s)) <$> forward bs

abbrev simulator (seed : TraceAlpha.Seed) (extra : ℕ) : Simulator where
  State := Tables
  start := empty
  raw := raw seed extra
  finish := finish seed extra

private theorem coins_free {α : Type} (p : ProbComp α) :
    IsQueryBoundP (liftComp p IdealAPI) (fun q => isAlpha q = true) 0 := by
  rw [liftComp_add_left_eq_mapLens, isQueryBoundP_mapLens_iff _ (fun _ _ => ⟨_,rfl⟩)]
  induction p using OracleComp.inductionOn with
  | pure x => simp
  | query_bind t next ih =>
    rw [isQueryBoundP_query_bind_iff]
    exact ⟨Or.inl (by simp [isAlpha]), fun x => ih x⟩

theorem lookup_free (seed : TraceAlpha.Seed) (extra : ℕ) (k : AlphaKey) (z : Quintic)
    (s : Tables) :
    IsQueryBoundP (lookup seed extra k z s) (fun q => isAlpha q = true) 0 := by
  unfold lookup
  split
  · simp
  · rw [isQueryBoundP_map_iff]
    exact coins_free _

theorem raw_cost (seed : TraceAlpha.Seed) (extra : ℕ) (bs : List UInt8) (s : Tables) :
    IsQueryBoundP ((raw seed extra bs).run s) (fun q => isAlpha q = true) 1 := by
  simp only [raw, StateT.run]
  split
  · rw [isQueryBoundP_query_bind_iff]
    exact ⟨Or.inr (by decide), fun z => by
      rw [isQueryBoundP_map_iff]
      exact lookup_free _ _ _ _ _⟩
  · split
    · split
      · exact isQueryBoundP_pure _ _ _
      · rw [isQueryBoundP_map_iff]
        exact (isQueryBoundP_query_iff _ _ _).mpr (fun _ => Nat.zero_lt_succ _)
    · rw [isQueryBoundP_map_iff]
      exact (isQueryBoundP_query_iff _ _ _).mpr (fun _ => Nat.zero_lt_succ _)

theorem step_cost (seed : TraceAlpha.Seed) (extra : ℕ) (s : Tables) (t : RealAPI.Domain) :
    IsQueryBoundP (((simulator seed extra).step t).run s) (fun q => isAlpha q = true)
      (if isPublic t then 1 else 0) := by
  rcases t with (i | bs | k)
  · change IsQueryBoundP ((fun x => (x,s)) <$> (liftM (IdealAPI.query (.inl i)) : IdealComp _))
        (fun q => isAlpha q = true) 0
    rw [isQueryBoundP_map_iff, isQueryBoundP_query_iff]
    simp [isAlpha]
  · exact raw_cost seed extra bs s
  · rw [typed_step, isQueryBoundP_query_bind_iff]
    refine ⟨Or.inr (by simp [isPublic]), fun z => ?_⟩
    apply isQueryBoundP_bind_zero
    · simp only [simulator, finish, StateT.run, isQueryBoundP_map_iff]
      exact lookup_free seed extra k z s
    · intro x
      simp

/-- The bound holds from any intermediate table. The continuation can
branch on the entire answer, including a repeated raw digest. -/
theorem budget_from (seed : TraceAlpha.Seed) (extra : ℕ) {α : Type}
    (client : OracleComp RealAPI α) (s : Tables) (Q : ℕ)
    (h : IsQueryBoundP client (fun q => isPublic q = true) Q) :
    IsQueryBoundP ((simulateQ (simulator seed extra).step client).run s)
      (fun q => isAlpha q = true) Q := by
  induction client using OracleComp.inductionOn generalizing s Q with
  | pure a => exact isQueryBoundP_pure _ _ _
  | query_bind t next ih =>
    rw [isQueryBoundP_query_bind_iff] at h
    simp only [simulateQ_bind, simulateQ_query, OracleQuery.input_query, OracleQuery.cont_query,
      id_map, StateT.run_bind]
    have b := isQueryBoundP_bind (step_cost seed extra s t)
      (fun out _ => ih out.1 out.2 _ (h.2 out.1))
    apply b.mono
    by_cases pub : isPublic t = true
    · have pos := h.1.resolve_left (not_not.mpr pub)
      simp only [ite_eq_left pub]
      omega
    · simp [pub]

theorem budget (seed : TraceAlpha.Seed) (extra Q : ℕ) {α : Type}
    (client : OracleComp RealAPI α) (h : IsQueryBoundP client (fun q => isPublic q = true) Q) :
    IsQueryBoundP ((simulator seed extra).apply client) (fun q => isAlpha q = true) Q := by
  rw [Simulator.apply, StateT.run'_eq, isQueryBoundP_map_iff]
  exact budget_from seed extra client empty Q h

/-- This exact statement includes the final digest and the number of
unused words. Future requests may fill any of the remaining positions. -/
def Replays (seed : TraceAlpha.Seed) (extra : ℕ) (k : AlphaKey) (a : Entry)
    (cache : RefillTrace.Cache) : Prop :=
  ∀ later : RefillTrace.Cache, RefillTrace.Extends cache later → ∀ free : Digest → Digest,
    SamplerReply.report (SamplerReply.run (SamplerReply.fixed later (a.first, free))
      (3 + extra) (AlphaPrefix.encode seed (alphaKeyEquiv.symm k)) []) =
      some (a.value, a.tail)

structure Good (seed : TraceAlpha.Seed) (extra : ℕ) (s : Tables) (n : ℕ) : Prop where
  replay : ∀ k a, s.keys k = some a → Replays seed extra k a s.refills
  bounded : ∃ seen : Finset Digest, seen.card ≤ n ∧ ∀ d ∉ seen, s.refills d = none

structure Extends (s t : Tables) : Prop where
  keys : ∀ k a, s.keys k = some a → t.keys k = some a
  refills : RefillTrace.Extends s.refills t.refills

theorem Extends.refl (s : Tables) : Extends s s :=
  ⟨fun _ _ h => h, fun _ _ h => h⟩

theorem Extends.trans {s t u : Tables} (h : Extends s t) (g : Extends t u) : Extends s u :=
  ⟨fun k a e => g.keys k a (h.keys k a e), fun d y e => g.refills d y (h.refills d y e)⟩

variable {seed : TraceAlpha.Seed} {extra n m : ℕ} {s t : Tables}

theorem initial (seed : TraceAlpha.Seed) (extra : ℕ) : Good seed extra empty 0 := by
  refine ⟨?_, ∅, by simp, fun _ _ => rfl⟩
  simp [empty]

theorem Good.mono (h : Good seed extra s n) (le : n ≤ m) : Good seed extra s m := by
  obtain ⟨seen,hs,fresh⟩ := h.bounded
  exact ⟨h.replay, seen, hs.trans le, fresh⟩

theorem Replays.mono {k : AlphaKey} {a : Entry} {f g : RefillTrace.Cache}
    (h : Replays seed extra k a f) (le : RefillTrace.Extends f g) :
    Replays seed extra k a g :=
  fun later grow free => h later (fun d y e => grow d y (le d y e)) free

/-- The fallback in `record` is unreachable. This also says precisely
what the first request fixes when the key is still fresh. -/
theorem fresh_lookup (h : Good seed extra s n) (k : AlphaKey) (z : Quintic)
    (new : s.keys k = none) (a : Entry)
    (out : (a,t) ∈ support (lookup seed extra k z s)) :
    Extends s t ∧ Good seed extra t (n + (2 + extra)) ∧ t.keys k = some a ∧ a.value = z := by
  rw [lookup, new, support_map] at out
  obtain ⟨v,hv,e⟩ := out
  rw [mem_support_liftComp_iff] at hv
  obtain ⟨seen,hs,fresh⟩ := h.bounded
  obtain ⟨grows,⟨next,size,bound⟩,d,left,hit,exactly⟩ :=
    RefillTrace.consistent (AlphaPrefix.initial seed (alphaKeyEquiv.symm k)) extra s.refills seen fresh z v hv
  simp only [record,hit,Option.getD_some,Prod.mk.injEq] at e
  obtain ⟨rfl,rfl⟩ := e
  refine ⟨⟨?_,grows⟩, ⟨?_, next, size.trans (Nat.add_le_add_right hs _), bound⟩,
    Function.update_self _ _ _, rfl⟩
  · intro key b old
    have ne : key ≠ k := by rintro rfl; simp [new] at old
    exact (Function.update_of_ne ne _ _).trans old
  · intro key b eq
    by_cases same : key = k
    · subst key
      simp only [Function.update_self,Option.some.injEq] at eq
      subst b
      exact exactly
    · simp only [Function.update_of_ne same] at eq
      exact (h.replay key b eq).mono grows

theorem lookup_ok (h : Good seed extra s n) (k : AlphaKey) (z : Quintic) (a : Entry)
    (out : (a,t) ∈ support (lookup seed extra k z s)) :
    Extends s t ∧ Good seed extra t (n + (2 + extra)) ∧ t.keys k = some a := by
  cases prior : s.keys k with
  | none =>
    have e := fresh_lookup h k z prior a out
    exact ⟨e.1,e.2.1,e.2.2.1⟩
  | some b =>
    simp [lookup,prior] at out
    obtain ⟨rfl,rfl⟩ := out
    exact ⟨.refl _,h.mono (by omega),prior⟩

theorem reserve (h : Good seed extra s n) (d y : Digest) (new : s.refills d = none) :
    let next : Tables := {s with refills := Function.update s.refills d (some y)}
    Extends s next ∧ Good seed extra next (n+1) := by
  have g : RefillTrace.Extends s.refills (Function.update s.refills d (some y)) := by
    intro x a old
    have ne : x ≠ d := by rintro rfl; simp [new] at old
    exact (Function.update_of_ne ne _ _).trans old
  obtain ⟨seen,hs,fresh⟩ := h.bounded
  refine ⟨⟨fun _ _ same => same,g⟩, ⟨fun k a old => (h.replay k a old).mono g, insert d seen,
    (Finset.card_insert_le _ _).trans (by omega), ?_⟩⟩
  intro x outside
  simp only [Finset.mem_insert,not_or] at outside
  exact (Function.update_of_ne outside.1 _ _).trans (fresh x outside.2)

theorem raw_ok (h : Good seed extra s n) (bs : List UInt8) (y : Digest)
    (out : (y,t) ∈ support ((raw seed extra bs).run s)) :
    Extends s t ∧ Good seed extra t (n + (2 + extra)) := by
  simp only [raw,StateT.run] at out
  split at out
  · rename_i k eq
    rw [mem_support_bind_iff] at out
    obtain ⟨z,_,hit⟩ := out
    rw [support_map] at hit
    obtain ⟨⟨a,u⟩,mem,eq'⟩ := hit
    simp only [Prod.map, id, Prod.mk.injEq] at eq'
    obtain ⟨rfl,rfl⟩ := eq'
    exact (lookup_ok h k z a mem).imp_right And.left
  · split at out
    · split at out
      · simp at out
        obtain ⟨rfl,rfl⟩ := out
        exact ⟨.refl _,h.mono (by omega)⟩
      · rename_i new
        rw [support_map] at out
        obtain ⟨w,_,e⟩ := out
        simp only [Prod.mk.injEq] at e
        obtain ⟨rfl,rfl⟩ := e
        have ok := reserve h _ w new
        exact ⟨ok.1,ok.2.mono (by omega)⟩
    · rw [support_map] at out
      obtain ⟨w,_,e⟩ := out
      simp only [Prod.mk.injEq] at e
      obtain ⟨rfl,rfl⟩ := e
      exact ⟨.refl _,h.mono (by omega)⟩

theorem step_ok (h : Good seed extra s n) (q : RealAPI.Domain) (y : RealAPI q)
    (out : (y,t) ∈ support (((simulator seed extra).step q).run s)) :
    Extends s t ∧ Good seed extra t (if isPublic q then n + (2 + extra) else n) := by
  rcases q with (i | bs | k)
  · change (y,t) ∈ support ((fun x => (x,s)) <$>
      (liftM (IdealAPI.query (.inl i)) : IdealComp _)) at out
    rw [support_map] at out
    obtain ⟨w,_,e⟩ := out
    simp only [Prod.mk.injEq] at e
    obtain ⟨rfl,rfl⟩ := e
    exact ⟨.refl _,h⟩
  · exact raw_ok h bs y out
  · rw [typed_step,mem_support_bind_iff] at out
    obtain ⟨z,_,hit⟩ := out
    rw [mem_support_bind_iff] at hit
    obtain ⟨⟨tail,u⟩,mem,eq⟩ := hit
    simp only [mem_support_pure_iff,Prod.mk.injEq] at eq
    obtain ⟨rfl,rfl⟩ := eq
    simp only [simulator, finish,StateT.run,support_map] at mem
    obtain ⟨⟨a,v⟩,seen,e⟩ := mem
    simp only [Prod.map,id,Prod.mk.injEq] at e
    obtain ⟨rfl,rfl⟩ := e
    exact (lookup_ok h k z a seen).imp_right And.left

/-- Every execution extends both tables and keeps all prior replays
valid, including executions which interleave private coin tosses. -/
theorem adaptive (h : Good seed extra s n) {α : Type} (client : OracleComp RealAPI α)
    (Q : ℕ) (cost : IsQueryBoundP client (fun q => isPublic q = true) Q) (x : α)
    (out : (x,t) ∈ support ((simulateQ (simulator seed extra).step client).run s)) :
    Extends s t ∧ Good seed extra t (n + Q * (2 + extra)) := by
  induction client using OracleComp.inductionOn generalizing s n Q with
  | pure a =>
    simp only [simulateQ_pure,StateT.run_pure,mem_support_pure_iff,Prod.mk.injEq] at out
    obtain ⟨rfl,rfl⟩ := out
    exact ⟨.refl _,h.mono (by omega)⟩
  | query_bind q next ih =>
    rw [isQueryBoundP_query_bind_iff] at cost
    simp only [simulateQ_bind,simulateQ_query,OracleQuery.input_query,OracleQuery.cont_query,
      id_map,StateT.run_bind,mem_support_bind_iff] at out
    obtain ⟨⟨a,u⟩,first,rest⟩ := out
    have f := step_ok h q a first
    have r := ih a f.2 _ (cost.2 a) rest
    refine ⟨f.1.trans r.1, r.2.mono ?_⟩
    by_cases pub : isPublic q = true
    · have pos := cost.1.resolve_left (not_not.mpr pub)
      simp only [ite_eq_left pub]
      rw [Nat.sub_mul,one_mul]
      have enough : 2 + extra ≤ Q * (2 + extra) := by
        simpa using Nat.mul_le_mul_right (2 + extra) pos
      omega
    · simp [pub]

theorem reachable {α : Type} (client : OracleComp RealAPI α)
    (Q : ℕ) (cost : IsQueryBoundP client (fun q => isPublic q = true) Q) (x : α)
    (out : (x,t) ∈ support ((simulateQ (simulator seed extra).step client).run empty)) :
    Good seed extra t (Q * (2 + extra)) := by
  simpa using (adaptive (initial seed extra) client Q cost x out).2

/-- A raw request for an already programmed prefix exposes its
actual first digest and leaves both tables intact. -/
theorem raw_hit (seed : TraceAlpha.Seed) (extra : ℕ) (k : AlphaKey) (a : Entry)
    (cached : s.keys k = some a) :
    (raw seed extra (prefixBytes seed k)).run s =
      (do
        let _ ← liftM (IdealAPI.query (.inr (.inr k)))
        pure (a.first,s)) := by
  simp [StateT.run,raw,(recognizes seed _ k).2 rfl,lookup,cached]

theorem finish_hit (seed : TraceAlpha.Seed) (extra : ℕ) (k : AlphaKey) (z : Quintic)
    (a : Entry) (cached : s.keys k = some a) :
    (finish seed extra k z).run s = pure (a.tail,s) := by
  simp [StateT.run,finish,lookup,cached]

theorem prefix_saved (h : Good seed extra s n) (k : AlphaKey) (y : Digest)
    (out : (y,t) ∈ support ((raw seed extra (prefixBytes seed k)).run s)) :
    ∃ a, t.keys k = some a ∧ a.first = y := by
  simp only [StateT.run,raw,(recognizes seed _ k).2 rfl,mem_support_bind_iff] at out
  obtain ⟨z,_,hit⟩ := out
  rw [support_map] at hit
  obtain ⟨⟨a,u⟩,mem,e⟩ := hit
  simp only [Prod.map,id,Prod.mk.injEq] at e
  obtain ⟨rfl,rfl⟩ := e
  exact ⟨a,(lookup_ok h k z a mem).2.2,rfl⟩

theorem finish_saved (h : Good seed extra s n) (k : AlphaKey) (z : Quintic)
    (tail : Digest × Fin 9) (out : (tail,t) ∈ support ((finish seed extra k z).run s)) :
    ∃ a, t.keys k = some a ∧ a.tail = tail ∧ (s.keys k = none → a.value = z) := by
  simp only [finish,StateT.run,support_map] at out
  obtain ⟨⟨a,u⟩,mem,e⟩ := out
  simp only [Prod.map,id,Prod.mk.injEq] at e
  obtain ⟨rfl,rfl⟩ := e
  exact ⟨a,(lookup_ok h k z a mem).2.2,rfl,
    fun fresh => (fresh_lookup h k z fresh a mem).2.2.2⟩

theorem outside_prefix (seed : TraceAlpha.Seed) (bs : List UInt8) (len : bs.length = 32) :
    prefixKey seed bs = none := by
  have miss := AlphaPrefix.not_merkle_or_refill false false seed (LeafOracle.wire bs)
    (.inl (by simp [LeafOracle.wire,len]))
  simp [prefixKey,miss]

/-- Even when no typed call has happened, a raw refill becomes a
constraint on every future programming of a prefix. -/
theorem refill_saved (bs : List UInt8) (len : bs.length = 32) (y : Digest)
    (out : (y,t) ∈ support ((raw seed extra bs).run s)) :
    t.refills (RefillTrace.index (LeafOracle.wire bs)) = some y := by
  simp only [StateT.run,raw,outside_prefix seed bs len,ite_eq_left len] at out
  split at out
  · rename_i a hit
    simp only [mem_support_pure_iff,Prod.mk.injEq] at out
    obtain ⟨rfl,rfl⟩ := out
    exact hit
  · rw [support_map] at out
    obtain ⟨w,_,e⟩ := out
    simp only [Prod.mk.injEq] at e
    obtain ⟨rfl,rfl⟩ := e
    simp only [Function.update_self]

/-- A raw query for a reserved refill always uses the reserved value.
In particular a later call cannot ask the raw oracle for a second draw. -/
theorem refill_hit (seed : TraceAlpha.Seed) (extra : ℕ) (d y : Digest)
    (cached : s.refills d = some y) :
    (raw seed extra (AlphaPrefix.digestEquiv.symm d).toList).run s = pure (y,s) := by
  let bs := (AlphaPrefix.digestEquiv.symm d).toList
  have len : bs.length = 32 := by simp [bs]
  have ordinary := outside_prefix seed bs len
  change (raw seed extra bs).run s = _
  have key : RefillTrace.index (LeafOracle.wire bs) = d := by
    simp [RefillTrace.index,bs,SamplerReply.unpack_wire]
  simp only [StateT.run,raw,ordinary,ite_eq_left len,key,cached]

/-- The first raw request for this key cannot be answered with
zero ideal challenge queries by this simulator. -/
theorem prefix_charged (seed : TraceAlpha.Seed) (extra : ℕ) (k : AlphaKey) (s : Tables) :
    ¬ IsQueryBoundP ((raw seed extra (prefixBytes seed k)).run s)
      (fun q => isAlpha q = true) 0 := by
  simp only [StateT.run, raw, (recognizes seed _ k).2 rfl, isQueryBoundP_query_bind_iff]
  intro h
  exact (h.1.resolve_right (by decide)) rfl

/-- Concrete support witness for every possible prescribed quintic.
Both orders can start with the very same installed table and continuation. -/
theorem either_order (seed : TraceAlpha.Seed) (extra : ℕ) (k : AlphaKey) (z : Quintic) :
    ∃ (a : Entry) (u : Tables), a.value = z ∧ u.keys k = some a ∧
      Replays seed extra k a u.refills ∧
      (a.first,u) ∈ support ((raw seed extra (prefixBytes seed k)).run empty) ∧
      (a.tail,u) ∈ support ((finish seed extra k z).run empty) := by
  obtain ⟨v,hv⟩ := support_nonempty
    (RefillTrace.program (AlphaPrefix.initial seed (alphaKeyEquiv.symm k)) extra empty.refills z)
  obtain ⟨a,u,e⟩ : ∃ a u, record k z empty v = (a,u) := ⟨_,_,rfl⟩
  have mem : (a,u) ∈ support (lookup seed extra k z empty) := by
    simp only [lookup, empty, support_map, support_liftComp]
    exact ⟨v,hv,e⟩
  obtain ⟨_,ok,stored,val⟩ := fresh_lookup (initial seed extra) k z rfl a mem
  refine ⟨a,u,val,stored,ok.replay k a stored,?_,?_⟩
  · simp only [StateT.run,raw,(recognizes seed _ k).2 rfl,mem_support_bind_iff]
    refine ⟨z,by simp,?_⟩
    rw [support_map]
    exact ⟨(a,u),mem,rfl⟩
  · simp only [StateT.run,finish,support_map]
    exact ⟨(a,u),mem,rfl⟩

end
end SealStark.FirstAlphaBridge.Online

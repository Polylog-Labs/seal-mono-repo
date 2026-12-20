import SealPool.AdapterDelivery
import SealPool.IntentPricing

/-!
# Filling intents (§4.3, §4.9, IntentAdapter.sol)

One fill opens every sale, calls the solver back, then buys for every owner and
refunds the solver's unused ETH. Track the pool, the adapter's own balances and the
fees it has accrued. The steps follow the order of the contract.

The model assumes:
* tokens move exactly the amounts asked, which the adapter checks for buy tokens;
* each sale's proceeds pass straight through to the solver;
* during the callback the pool may take any steps and the adapter's balances may only
  rise. Every adapter function is non-reentrant, and the pool's allowance is set to
  the credit that the same call consumes.
-/

namespace SealPool.Intent

open Adapter

set_option linter.unusedSectionVars false

variable {D : Type}

structure Order (D : Type) where
  st : TxStmt D
  w : TxWitness D
  memoHash : Nat
  hint : Nat
  auction : Auction
  sellPosition : PosId
  sellShares : Nat
  buyPosition : PosId
  expiresAt : Nat
  pre : D
  nonce : Nat

/-- The owner's credit at this block, the fee on top, and the token both are in. -/
def Order.credit (o : Order D) (now : Nat) : Nat := o.auction.amountAt now
def Order.fee (o : Order D) (now bps : Nat) : Nat := feeOf (o.credit now) bps
def Order.buyToken (o : Order D) : Addr := tokenOf o.buyPosition

/-- _validateTermsAndSale. -/
structure Order.Admitted (o : Order D) (now : Nat) : Prop where
  live : now ≤ o.expiresAt
  sells : o.sellShares ≠ 0
  floor : o.auction.endAmount ≠ 0
  auction : o.auction.Admitted
  outlasts : o.auction.auctionEnd ≤ o.expiresAt
  different : o.sellPosition ≠ o.buyPosition
  position : o.st.pubAsset = o.sellPosition
  amount : o.st.publicOut = o.sellShares

structure World (D : Type) where
  pool : State D
  held : Addr → Nat
  accrued : Addr → Nat

/-- The adapter holds every fee it owes the manager. -/
def World.Solvent (x : World D) : Prop := ∀ t, x.accrued t ≤ x.held t

variable [DecidableEq D]

/-- The context of a sale: no relayer, no fee, and the order hash as the action. -/
def Order.ctx (o : Order D) (adapter : Addr) (hash : Order D → Nat) : CtxArgs :=
  ⟨adapter, 0, 0, hash o, o.memoHash, o.hint, o.expiresAt⟩

/-- _openFill for each order. A sale that delivers nothing reverts. -/
inductive Opens (dep : Deployment D) (env : Env) (adapter : Addr) (hash : Order D → Nat) :
    State D → List (Order D) → State D → Prop
  | nil {s} : Opens dep env adapter hash s [] s
  | cons {s mid s' o rest} : o.Admitted env.now →
      Step dep { env with sender := adapter } s
        (.transactForAction o.st (o.ctx adapter hash) o.w) mid →
      delivered (tokenOf o.sellPosition) adapter s < delivered (tokenOf o.sellPosition) adapter mid →
      Opens dep env adapter hash mid rest s' → Opens dep env adapter hash s (o :: rest) s'

/-- Any pool calls by anyone in the same block. -/
inductive Calls (dep : Deployment D) (now : Nat) : State D → State D → Prop
  | refl {s} : Calls dep now s s
  | step {s mid s' env c} : Calls dep now s mid → env.now = now → Step dep env mid c s' →
      Calls dep now s s'

structure Callback (dep : Deployment D) (now : Nat) (x y : World D) : Prop where
  pool : Calls dep now x.pool y.pool
  held : ∀ t, x.held t ≤ y.held t
  accrued : y.accrued = x.accrued

/-- _settleFill. ETH must already be there beyond the accrued fees. For an ERC-20 the
solver's exact payment comes in. In both cases the credit leaves for the pool. -/
def World.bought (x : World D) (pool : State D) (token credit fee : Nat) : World D :=
  { pool := pool
    held := upd x.held token (if token = 0 then x.held 0 - credit else x.held token + fee)
    accrued := upd x.accrued token (x.accrued token + fee) }

inductive Settles (dep : Deployment D) (env : Env) (adapter : Addr) (bps : Nat) :
    World D → List (Order D) → World D → Prop
  | nil {x} : Settles dep env adapter bps x [] x
  | cons {x y pool o rest} :
      (o.buyToken = 0 → (owed (o.credit env.now) bps).1 ≤ x.held 0 - x.accrued 0) →
      Step dep { env with sender := adapter } x.pool
        (.deposit o.buyToken (o.credit env.now) o.pre (modeOf o.buyPosition) 0) pool →
      Settles dep env adapter bps
        (x.bought pool o.buyToken (o.credit env.now) (o.fee env.now bps)) rest y →
      Settles dep env adapter bps x (o :: rest) y

/-- A successful fill. back is the adapter's state when the callback returns, value the
ETH sent with the call and refund what the solver gets back. -/
structure Fill (dep : Deployment D) (env : Env) (adapter : Addr) (hash : Order D → Nat)
    (bps value : Nat) (x : World D) (orders : List (Order D)) (back : World D)
    (refund : Nat) (y : World D) : Prop where
  some : orders ≠ []
  run : ∃ sold last, Opens dep env adapter hash x.pool orders sold ∧
    Callback dep env.now ⟨sold, upd x.held 0 (x.held 0 + value), x.accrued⟩ back ∧
    Settles dep env adapter bps back orders last ∧ refund = last.held 0 - last.accrued 0 ∧
    y = { last with held := upd last.held 0 (last.held 0 - refund) }

/-- The total of f over the orders that buy this token. -/
def sumIn (token : Addr) (f : Order D → Nat) (orders : List (Order D)) : Nat :=
  (orders.map fun o => if o.buyToken = token then f o else 0).sum

/-- The note an owner gets: their precommitment, the position they chose, and the
shares the pool mints for exactly the credit. -/
structure Bought (s : State D) (now : Nat) (o : Order D) (n : Note D) : Prop where
  pre : n.pre = o.pre
  position : n.asset = o.buyPosition
  time : n.time = now
  shares : n.shares = depositShares s o.buyToken (o.credit now) (modeOf o.buyPosition)

/-- An idle note is worth the whole credit, one share per unit. -/
theorem Bought.idle {s : State D} {now : Nat} {o : Order D} {n : Note D} (b : Bought s now o n)
    (idle : modeOf o.buyPosition = 0) : n.shares = o.credit now := by
  simpa [depositShares, idle] using b.shares

/-- One note per order. Each deposit uses the pool state left by the preceding deposit. -/
inductive AllBought (dep : Deployment D) (env : Env) :
    State D → List (Order D) → List (Note D) → State D → Prop
  | nil {s} : AllBought dep env s [] [] s
  | cons {s mid last o n os ns} : Bought s env.now o n →
      Step dep env s (.deposit o.buyToken (o.credit env.now) o.pre (modeOf o.buyPosition) 0) mid →
      AllBought dep env mid os ns last → AllBought dep env s (o :: os) (n :: ns) last

variable {dep : Deployment D} {env : Env} {adapter : Addr} {hash : Order D → Nat}
  {bps value refund : Nat} {x y back : World D} {orders : List (Order D)} {s s' : State D}

private theorem opened (h : Opens dep env adapter hash s orders s') :
    (∀ o ∈ orders, o.Admitted env.now ∧ o.st.ctx = dep.ctxHash (o.ctx adapter hash)) ∧
      (orders.flatMap (·.st.nf)).Nodup ∧
      (∀ n ∈ orders.flatMap (·.st.nf), s.nullifierSpent n = false) ∧
      s'.nullifierSpent = mark s.nullifierSpent (orders.flatMap (·.st.nf)) := by
  induction h with
  | nil => exact ⟨by simp, by simp, by simp, by funext; simp [mark]⟩
  | @cons s mid s' o rest ok sale _ _ ih =>
    cases sale with
    | transactForAction _ tx =>
    have e := Direct.effects tx
    obtain ⟨all, nd, fresh, spent⟩ := ih
    have clean : ∀ n ∈ rest.flatMap (·.st.nf), s.nullifierSpent n = false ∧ n ∉ o.st.nf := by
      intro n hn
      have h := fresh n hn
      rw [e.spent] at h
      simpa [mark] using h
    refine ⟨?_, ?_, ?_, ?_⟩
    · intro p hp
      rcases List.mem_cons.1 hp with rfl | hp
      · exact ⟨ok, e.context⟩
      · exact all p hp
    · rw [List.flatMap_cons]
      exact List.nodup_append.2 ⟨e.distinct, nd, fun a ha b hb eq => (clean b hb).2 (eq ▸ ha)⟩
    · intro n hn
      rw [List.flatMap_cons] at hn
      rcases List.mem_append.1 hn with h | h
      · exact e.fresh n h
      · exact (clean n h).1
    · rw [spent, e.spent, List.flatMap_cons]
      funext n
      simp [mark, Bool.or_assoc]

private theorem calls_spent {now : Nat} (h : Calls dep now s s') {n : D}
    (used : s.nullifierSpent n = true) : s'.nullifierSpent n = true := by
  induction h with
  | refl => exact used
  | step _ _ call ih => exact spent_monotone call ih

/-- Balances, fees and notes across the settlement loop. -/
private theorem settles (h : Settles dep env adapter bps x orders y) (solvent : x.Solvent) :
    y.Solvent ∧
      (∀ t, y.accrued t = x.accrued t + sumIn t (Order.fee · env.now bps) orders) ∧
      (∀ t, t ≠ 0 → y.held t = x.held t + sumIn t (Order.fee · env.now bps) orders) ∧
      y.held 0 + sumIn 0 (Order.credit · env.now) orders = x.held 0 ∧
      y.pool.nullifierSpent = x.pool.nullifierSpent ∧
      ∃ ns, y.pool.notes = x.pool.notes ++ ns ∧
        y.pool.leaves = x.pool.leaves ++ ns.map (fun n => cmOf dep.H n.pre n.asset n.shares) ∧
        AllBought dep { env with sender := adapter } x.pool orders ns y.pool := by
  induction h with
  | nil => exact ⟨solvent, by simp [sumIn], by simp [sumIn], by simp [sumIn], rfl, [], by simp, by simp, .nil⟩
  | @cons x y pool o rest funds deposit _ ih =>
    obtain ⟨tree, notes, _, spent, _, _⟩ := deposited deposit
    have dest : positionId o.buyToken (modeOf o.buyPosition) = o.buyPosition :=
      position_split o.buyPosition
    rw [dest] at tree notes
    have own := solvent 0
    have step : (x.bought pool o.buyToken (o.credit env.now) (o.fee env.now bps)).Solvent := by
      intro t
      have ht := solvent t
      unfold World.bought
      by_cases same : t = o.buyToken
      · subst t
        simp only [upd_same]
        split
        · rename_i eth
          have paid := funds eth
          simp only [owed] at paid
          rw [eth]
          unfold Order.fee
          omega
        · omega
      · simpa [upd_other _ _ same] using ht
    obtain ⟨solvent', fees, held, eth, marks, ns, log, leaves, all⟩ := ih step
    refine ⟨solvent', ?_, ?_, ?_, marks.trans spent,
      ⟨o.pre, o.buyPosition, depositShares x.pool o.buyToken (o.credit env.now) (modeOf o.buyPosition),
        env.now⟩ :: ns, ?_, ?_, .cons ?_ deposit all⟩
    · intro t
      rw [fees]
      by_cases same : t = o.buyToken
      · subst t; simp [World.bought, sumIn, Nat.add_assoc]
      · simp [World.bought, sumIn, upd_other _ _ same, Ne.symm same]
    · intro t ne
      rw [held t ne]
      by_cases same : t = o.buyToken
      · subst t; simp [World.bought, sumIn, ne, Nat.add_assoc]
      · simp [World.bought, sumIn, upd_other _ _ same, Ne.symm same]
    · by_cases same : o.buyToken = 0
      · have paid := funds same
        simp only [owed] at paid
        simp only [World.bought, same, upd_same, ite_true, sumIn, List.map_cons, List.sum_cons] at eth ⊢
        omega
      · simpa [World.bought, sumIn, upd_other _ _ (Ne.symm same), same] using eth
    · rw [log]
      simp only [World.bought]
      rw [notes, List.append_assoc]
      rfl
    · rw [leaves]
      simp only [World.bought]
      rw [tree, List.append_assoc]
      rfl
    · exact ⟨rfl, rfl, rfl, rfl⟩

structure Effects (dep : Deployment D) (env : Env) (adapter : Addr) (hash : Order D → Nat)
    (bps : Nat) (x : World D) (orders : List (Order D)) (back : World D) (refund : Nat)
    (y : World D) : Prop where
  /-- Each proof binds its order, and the owner's credit is within the order's limits. -/
  bound : ∀ o ∈ orders, o.st.ctx = dep.ctxHash (o.ctx adapter hash)
  limits : ∀ o ∈ orders, o.auction.endAmount ≤ o.credit env.now ∧
    o.credit env.now ≤ o.auction.startAmount
  /-- Every owner gets one note for the credit, at the end of the log and in order. -/
  notes : ∃ ns, y.pool.notes = back.pool.notes ++ ns ∧
    y.pool.leaves = back.pool.leaves ++ ns.map (fun n => cmOf dep.H n.pre n.asset n.shares) ∧
    AllBought dep { env with sender := adapter } back.pool orders ns y.pool
  /-- All inputs were fresh and distinct across the fill, and are spent afterwards. -/
  distinct : (orders.flatMap (·.st.nf)).Nodup
  fresh : ∀ n ∈ orders.flatMap (·.st.nf), x.pool.nullifierSpent n = false
  spent : ∀ n ∈ orders.flatMap (·.st.nf), y.pool.nullifierSpent n = true
  /-- The adapter accrues exactly the fees and still holds all it owes the manager. -/
  fees : ∀ t, y.accrued t = x.accrued t + sumIn t (Order.fee · env.now bps) orders
  solvent : y.Solvent
  tokens : ∀ t, t ≠ 0 → y.held t = back.held t + sumIn t (Order.fee · env.now bps) orders
  /-- After the refund the adapter's ETH is exactly its accrued fees. -/
  ethLeft : y.held 0 = y.accrued 0
  /-- Earlier fees pay for nothing: the rest of the ETH covers every credit, every fee
  and the refund. -/
  ethPaid : back.held 0 = x.accrued 0 + sumIn 0 (Order.credit · env.now) orders +
    sumIn 0 (Order.fee · env.now bps) orders + refund

theorem filled (solvent : x.Solvent)
    (fill : Fill dep env adapter hash bps value x orders back refund y) :
    Effects dep env adapter hash bps x orders back refund y := by
  obtain ⟨_, sold, last, opens, callback, buys, rfl, rfl⟩ := fill
  obtain ⟨all, nd, fresh, marks⟩ := opened opens
  have ready : back.Solvent := by
    intro t
    rw [callback.accrued]
    refine Nat.le_trans (Nat.le_trans (solvent t) ?_) (callback.held t)
    by_cases eth : t = 0
    · subst t; simp
    · simp [upd_other _ _ eth]
  obtain ⟨safe, fees, held, eth, spent, notes⟩ := settles buys ready
  rw [callback.accrued] at fees
  have own := safe 0
  have total := fees 0
  refine ⟨fun o ho => (all o ho).2, fun o ho => amount_bounds (all o ho).1.auction _, notes, nd, fresh,
    ?_, fees, ?_, ?_, ?_, ?_⟩
  · intro n hn
    show last.pool.nullifierSpent n = true
    rw [spent]
    refine calls_spent callback.pool ?_
    show sold.nullifierSpent n = true
    rw [marks]
    exact mark_mem _ hn
  · intro t
    by_cases eq : t = 0
    · subst t; simp only [upd_same]; omega
    · simpa [upd_other _ _ eq] using safe t
  · intro t ne
    simpa [upd_other _ _ ne] using held t ne
  · simp only [upd_same]; omega
  · simp only at total ⊢; omega

/-- Two orders over one note cannot fill in the same call. -/
theorem conflicting {o o' : Order D} {n : D} (two : orders = [o, o']) (mem : n ∈ o.st.nf)
    (mem' : n ∈ o'.st.nf) (solvent : x.Solvent) :
    ¬ Fill dep env adapter hash bps value x orders back refund y := by
  intro fill
  have nd := (filled solvent fill).distinct
  subst two
  simp only [List.flatMap_cons, List.flatMap_nil, List.append_nil] at nd
  exact (List.nodup_append.1 nd).2.2 n mem n mem' rfl

/-- claimFees(token) pays the manager exactly the accrued fees. -/
def World.claimed (x : World D) (token : Addr) : World D :=
  { x with held := upd x.held token (x.held token - x.accrued token), accrued := upd x.accrued token 0 }

theorem claim_solvent (solvent : x.Solvent) (token : Addr) :
    (x.claimed token).Solvent ∧ (x.claimed token).held token + x.accrued token = x.held token := by
  refine ⟨fun t => ?_, ?_⟩
  · by_cases same : t = token
    · subst t; simp [World.claimed]
    · simpa [World.claimed, upd_other _ _ same] using solvent t
  · simpa [World.claimed] using Nat.sub_add_cancel (solvent token)

end SealPool.Intent

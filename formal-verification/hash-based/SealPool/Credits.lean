import SealPool.BatchPayout
import SealPool.IdleBacking

/-!
# ETH delivery and outstanding claims

A failed ETH push and its later claim are two entries in the payment log for one
obligation. Count only successful transfers and the credit still in the pool.
Compute what is owed from the call and its starting state, independently of
the payment log. For batches, use the ordered redemption prices and grouped fees.
-/

namespace SealPool.Credits

open BatchPayout

variable {D : Type} {dep : Deployment D} {env : Env} {s s' : State D}

/-- ETH delivered to this address, including successful claims. -/
def sent (s : State D) (a : Addr) : Nat :=
  (s.payments.map fun p =>
    if p.token = 0 ∧ p.payee = a ∧ p.deferred = false then p.amount else 0).sum

def accounted (s : State D) (a : Addr) : Nat := sent s a + pendingOf s a

/-- A direct call can charge a fee in the same asset as the public output.
A transfer with no public output incurs no ETH payout. -/
def direct (env : Env) (s : State D) (st : TxStmt D) (ctx : CtxArgs) : List Transfer :=
  if st.publicOut = 0 then []
  else
    let id := st.pubAsset
    let assets := if modeOf id = 0 then st.publicOut else aaveAssets s id st.publicOut
    let r : Row := ⟨tokenOf id, ctx.recipient, relayerOr ctx.relayer env.sender, assets, ctx.fee,
      decide (modeOf id ≠ 0 ∧ tokenOf id ≠ 0)⟩
    [r.net, r.charge]

private theorem pay_amount {token payee amount : Nat}
    (ok : pay env s token payee amount = some s') (a : Addr) :
    accounted s' a = accounted s a + credit 0 a ⟨token, payee, amount⟩ := by
  unfold pay at ok
  split at ok
  · rename_i zero
    cases ok
    simp [credit, zero]
  · split at ok
    · rename_i failed
      obtain ⟨rfl, _⟩ := failed
      cases ok
      by_cases same : payee = a <;> simp [accounted, sent, pendingOf, credit, same, Nat.add_assoc]
    · split at ok
      · cases ok
        simp [accounted, sent, pendingOf, credit]
        omega
      · cases ok

private theorem unchanged (log : s'.payments = s.payments) (credits : s'.pending = s.pending)
    (a : Addr) : accounted s' a = accounted s a := by
  rw [accounted, accounted, sent, sent, pendingOf, pendingOf, log, credits]

variable [DecidableEq D]

private theorem payout_amount {id shares to relay fee : Nat}
    (ok : payout dep env s id shares to relay fee = some s') (a : Addr) :
    let assets := if modeOf id = 0 then shares else aaveAssets s id shares
    accounted s' a = accounted s a +
      credit 0 a ⟨tokenOf id, to, assets - fee⟩ + credit 0 a ⟨tokenOf id, relay, fee⟩ := by
  unfold payout at ok
  split at ok
  · cases ok
  · rename_i redeemed assets hr
    obtain ⟨_, log, credits, _, _, price⟩ := redeem_spec hr
    split at ok
    · cases ok
    · split at ok
      · cases ok
      · rename_i net paid
        rw [pay_amount ok, pay_amount paid, unchanged log credits]
        rcases price with ⟨mode, rfl, _⟩ | ⟨mode, rfl, _⟩ <;> simp [mode]

theorem transaction {st : TxStmt D} {ctx : CtxArgs} {w : TxWitness D}
    (ok : TxStep dep env s st ctx w s') (a : Addr) :
    accounted s' a = accounted s a + total 0 a (direct env s st ctx) := by
  obtain ⟨_, _, _, _, _, _, _, _, _, _, written, hs, hp⟩ := ok
  have same : accounted written a = accounted s a ∧
      aaveAssets written st.pubAsset st.publicOut = aaveAssets s st.pubAsset st.publicOut := by
    unfold settleTx insertLeaves at hs
    split at hs
    · simp only [Option.map_some, Option.some.injEq] at hs
      subst hs
      exact ⟨rfl, rfl⟩
    · simp at hs
  split at hp
  · rename_i zero
    subst hp
    simpa [direct, zero, total] using same.1
  · rename_i positive
    rw [payout_amount hp, same.1, same.2]
    simp [direct, positive, total, Row.net, Row.charge, Nat.add_assoc]

/-- During a batch a credit can be created but cannot be claimed. Thus the
change in delivered ETH plus credit equals the change in the gross payment
log. The log alone double counts a deferred payout after a later claim. -/
private def Balanced (s s' : State D) (a : Addr) : Prop :=
  accounted s' a + recorded 0 a s = accounted s a + recorded 0 a s'

omit [DecidableEq D] in
private theorem Balanced.trans {mid : State D} {a : Addr}
    (h : Balanced s mid a) (h' : Balanced mid s' a) : Balanced s s' a := by
  unfold Balanced at *
  omega

omit [DecidableEq D] in
private theorem same_balance (log : s'.payments = s.payments) (pend : s'.pending = s.pending)
    (a : Addr) : Balanced s s' a := by
  unfold Balanced
  rw [unchanged log pend, recorded, recorded, log]

private theorem balanced_pay {token payee amount : Nat}
    (ok : pay env s token payee amount = some s') (a : Addr) : Balanced s s' a := by
  unfold Balanced
  rw [pay_amount ok, recorded_pay ok]
  omega

private theorem balanced_payout {id shares to relay fee : Nat}
    (ok : payout dep env s id shares to relay fee = some s') (a : Addr) :
    Balanced s s' a := by
  unfold payout at ok
  split at ok
  · cases ok
  · rename_i redeemed assets hr
    obtain ⟨_, log, pend, _⟩ := redeem_spec hr
    split at ok
    · cases ok
    · split at ok
      · cases ok
      · rename_i net paid
        exact (same_balance log pend a).trans ((balanced_pay paid a).trans (balanced_pay ok a))

private theorem balanced_batch {slots : List (Slot D)} (ok : Settle dep env s slots s')
    (a : Addr) : Balanced s s' a := by
  induction ok with
  | nil => rfl
  | skip _ _ _ ih => exact ih
  | settle _ _ hs hp _ ih =>
    obtain ⟨_, _, _, log, _, _, pend⟩ := settleTx_spec hs
    apply (same_balance log pend a).trans
    split at hp
    · subst hp; exact ih
    · exact (balanced_payout hp a).trans ih

/-- Amounts newly owed by the call. A claim delivers an existing obligation. -/
def owed (dep : Deployment D) (env : Env) (s : State D) (c : Call D) : List Transfer :=
  match c with
  | .transact st ctx _ => direct env s st ctx
  | .transactForAction st ctx _ => direct env s st { ctx with recipient := env.sender }
  | .settleVerified slots =>
    match replay dep env s slots with
    | some (_, _, rows) => grouped empty rows
    | none => []
  | .registerPosition .. | .deposit .. | .commitRoot | .consolidate .. |
    .claim | .claimFor _ | .donate .. | .accrue .. => []

omit [DecidableEq D] in
private theorem claim (s : State D) (caller a : Addr) :
    accounted { s with
      pending := s.pending.filter (·.1 ≠ caller)
      payments := s.payments ++ [⟨0, caller, pendingOf s caller, false⟩] } a = accounted s a := by
  by_cases eq : a = caller
  · subst a
    have none : s.pending.filter (fun _ => false) = [] := by simp
    simp [accounted, sent, pendingOf, List.filter_filter, none]
  · have filter : (s.pending.filter (·.1 ≠ caller)).filter (·.1 = a) =
        s.pending.filter (·.1 = a) := by
      rw [List.filter_filter]
      congr 1
      funext p
      by_cases same : p.1 = a <;> simp [same, eq]
    simp only [accounted, pendingOf, filter]
    simp [sent, Ne.symm eq]

/-- A successful step delivers or credits exactly the newly owed ETH for
each payee. Neither a claim nor an unrelated call adds a second obligation. -/
theorem step {c : Call D} (ok : Step dep env s c s') (a : Addr) :
    accounted s' a = accounted s a + total 0 a (owed dep env s c) := by
  cases ok with
  | transact _ tx => exact transaction tx a
  | transactForAction _ tx => exact transaction tx a
  | settleVerified enabled nonempty count cap settled =>
    obtain ⟨_, _, plan, _, amounts⟩ :=
      settlement (.settleVerified enabled nonempty count cap settled)
    have balance := balanced_batch settled a
    unfold Balanced at balance
    simp only [owed, plan]
    rw [amounts] at balance
    omega
  | claim =>
    exact claim s env.sender a
  | @claimFor payee => exact claim s payee a
  | consolidate cons =>
    obtain ⟨_, _, _, _, _, _, _, _, ins⟩ := cons
    unfold insertLeaves at ins
    split at ins
    · simp only [Option.map_some, Option.some.injEq] at ins
      subst ins
      rfl
    · simp at ins
  | registerPosition | deposit | commitRoot | donate | accrue => rfl

/-- All successful calls in order. Accumulate obligations independently
of whether a payment succeeds on the first try. -/
inductive History (dep : Deployment D) : Nat → State D → List Transfer → Prop
  | init : History dep dep.deployTime (initState dep) []
  | step {t s env c s' due} : History dep t s due → t ≤ env.now → Step dep env s c s' →
      History dep env.now s' (due ++ owed dep env s c)

theorem History.exactly {t : Nat} {due : List Transfer} (run : History dep t s due) (a : Addr) :
    sent s a + pendingOf s a = total 0 a due := by
  change accounted s a = _
  induction run with
  | init => rfl
  | step _ _ ok ih =>
    rw [Credits.step ok, ih]
    simp [total]

/-- Every reachable state has such a history. No additional extraction,
hash, timing or ETH delivery assumption is needed. -/
theorem reachable {t : Nat} (hr : Reachable dep t s) :
    ∃ due, History dep t s due ∧ ∀ a, sent s a + pendingOf s a = total 0 a due := by
  have run : ∃ due, History dep t s due := by
    induction hr with
    | init => exact ⟨[], .init⟩
    | step _ time ok ih =>
      obtain ⟨_, h⟩ := ih
      exact ⟨_, .step h time ok⟩
  obtain ⟨due, h⟩ := run
  exact ⟨due, h, h.exactly⟩

/-- Once the payee accepts ETH, a successful claim leaves all obligations to
that address delivered. A second claim needs a new credit, even if the next
call uses a different environment. -/
theorem History.collect {t : Nat} {due : List Transfer} (run : History dep t s due)
    (later : t ≤ env.now) (credit : pendingOf s env.sender ≠ 0)
    (accepts : env.pushFails env.sender = false) :
    ∃ paid, Step dep env s .claim paid ∧ sent paid env.sender = total 0 env.sender due ∧
      pendingOf paid env.sender = 0 ∧
      ∀ next : Env, next.sender = env.sender → ¬∃ last, Step dep next paid .claim last := by
  have reached : Reachable dep t s := by
    clear later credit
    induction run with
    | init => exact .init
    | step _ time action ih => exact .step ih time action
  obtain ⟨paid, ok, _, _, _, zero, _⟩ := claimReady reached later credit accepts
  have continued : History dep env.now paid due := by
    simpa [owed] using History.step run later ok
  refine ⟨paid, ok, by simpa [zero] using continued.exactly env.sender, zero, ?_⟩
  rintro next same ⟨last, again⟩
  cases again with
  | claim positive _ _ => exact positive (same.symm ▸ zero)

/-- Any caller can complete delivery to an accepting payee. Neither claim route can
collect the same credit again without a new payment. -/
theorem History.collectFor {t : Nat} {due : List Transfer} (run : History dep t s due)
    (later : t ≤ env.now) {payee : Addr} (credit : pendingOf s payee ≠ 0)
    (accepts : env.pushFails payee = false) :
    ∃ paid, Step dep env s (.claimFor payee) paid ∧ sent paid payee = total 0 payee due ∧
      pendingOf paid payee = 0 ∧
      (∀ next : Env, next.sender = payee → ¬∃ last, Step dep next paid .claim last) ∧
      (∀ next : Env, ¬∃ last, Step dep next paid (.claimFor payee) last) := by
  obtain ⟨paid, ok, exactAmount, zero, once⟩ :=
    run.collect (env := { env with sender := payee }) later credit accepts
  refine ⟨paid, claimFor_iff.mpr ok, exactAmount, zero, once, ?_⟩
  rintro next ⟨last, again⟩
  exact once { next with sender := payee } rfl ⟨last, claimFor_iff.mp again⟩

/-- ETH available to the signed destination of a deposit-address rescue, after
the submitter's fee. A zero gross amount or a fee covering it fails. -/
def rescueQuote (s : State D) (payee : Addr) (balance fee : Nat) : Option Nat :=
  let gross := balance + pendingOf s payee
  if fee < gross then some (gross - fee) else none

/-- A successful push moves the credit into the payee's ETH balance exactly
once. Using the change in recorded deliveries as the balance increase, the
rescue admits the same fees and pays the same net amount before and after. -/
theorem claimFor_rescueQuote {payee : Addr} (ok : Step dep env s (.claimFor payee) s')
    (balance fee : Nat) :
    let received := sent s' payee - sent s payee
    received = pendingOf s payee ∧ pendingOf s' payee = 0 ∧
      rescueQuote s' payee (balance + received) fee = rescueQuote s payee balance fee ∧
      ∀ net, rescueQuote s payee balance fee = some net →
        0 < net ∧ net + fee = balance + received := by
  have cleared : pendingOf s' payee = 0 := by
    cases ok
    have empty : s.pending.filter (fun _ => false) = [] := by simp
    simp [pendingOf, deliverCredit, List.filter_filter, empty]
  have amount := step ok payee
  simp [accounted, owed, total, cleared] at amount
  have received : sent s' payee - sent s payee = pendingOf s payee := by omega
  refine ⟨received, cleared, ?_, ?_⟩
  · simp [rescueQuote, received, cleared]
  · intro net quote
    dsimp [rescueQuote] at quote
    split at quote
    · have := Option.some.inj quote
      omega
    · contradiction

/-- Pool part of an ETH rescue after the request has been validated. The
deposit address calls claim only for a nonzero credit. -/
def collectIfPending (dep : Deployment D) (env : Env) (s : State D) (payee : Addr)
    (paid : State D) : Prop :=
  if pendingOf s payee = 0 then paid = s
  else Step dep { env with sender := payee } s .claim paid

/-- Checking the fee before a possible claim admits exactly the same pool
states and net amounts as collecting first and measuring the ETH received.
The second check uses the payment log and never reads the outstanding credit. -/
theorem rescue_order (payee : Addr) (balance fee net : Nat) :
    (rescueQuote s payee balance fee = some net ∧ collectIfPending dep env s payee s') ↔
      (collectIfPending dep env s payee s' ∧
        let gross := balance + (sent s' payee - sent s payee)
        fee < gross ∧ net = gross - fee) := by
  rw [and_comm]
  apply and_congr_right
  intro collect
  have received : sent s' payee - sent s payee = pendingOf s payee := by
    unfold collectIfPending at collect
    split at collect
    · rename_i empty
      simp [collect, empty]
    · exact (claimFor_rescueQuote (claimFor_iff.mpr collect) balance fee).1
  by_cases below : fee < balance + pendingOf s payee <;>
    simp [rescueQuote, received, below, eq_comm]

/-- In a reachable pool, this stage succeeds exactly for a positive net
amount accounting for the balance and the entire credit. A payee with
no credit need not accept an ETH push from the pool. -/
theorem rescueReady_iff {t : Nat} (hr : Reachable dep t s) (later : t ≤ env.now)
    (payee : Addr) (balance fee net : Nat) :
    (∃ paid, rescueQuote s payee balance fee = some net ∧ collectIfPending dep env s payee paid) ↔
      0 < net ∧ net + fee = balance + pendingOf s payee ∧
        (pendingOf s payee = 0 ∨ env.pushFails payee = false) := by
  have quote : rescueQuote s payee balance fee = some net ↔
      0 < net ∧ net + fee = balance + pendingOf s payee := by
    by_cases below : fee < balance + pendingOf s payee
    · simp only [rescueQuote, below, ite_true, Option.some.injEq]
      omega
    · have impossible : ¬(0 < net ∧ net + fee = balance + pendingOf s payee) := by omega
      simp [rescueQuote, below, impossible]
  constructor
  · rintro ⟨paid, amount, collect⟩
    obtain ⟨positive, full⟩ := quote.mp amount
    refine ⟨positive, full, ?_⟩
    unfold collectIfPending at collect
    split at collect
    · exact Or.inl (by assumption)
    · cases collect with
      | claim _ accepts _ => exact Or.inr accepts
  · rintro ⟨positive, full, ok⟩
    have amount := quote.mpr ⟨positive, full⟩
    by_cases empty : pendingOf s payee = 0
    · exact ⟨s, amount, by simp [collectIfPending, empty]⟩
    obtain ⟨paid, step, _⟩ := claimForReady hr later empty (ok.resolve_left empty)
    exact ⟨paid, amount, by simpa [collectIfPending, empty] using claimFor_iff.mp step⟩

end SealPool.Credits

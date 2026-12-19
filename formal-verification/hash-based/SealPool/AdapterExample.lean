import SealPool.Example
import SealPool.RfqSettlement
import SealPool.ConvertSettlement
import SealPool.IntentFill
import SealPool.History

/-!
# One concrete run per adapter

Alice holds 100 units of token 5 and Bob 100 units of token 7, both idle. From that
reachable state:

* Rfq: Alice's 60 of token 5 for Bob's 50 of token 7, with a relayer fee of 2 from Bob;
* Convert: Alice moves 60 of token 5 into Aave and pays a relayer 1;
* Intent: Alice sells 60 of token 5 for ETH halfway through an auction.

Every proof has a witness that satisfies the spend relation, so the hypotheses of the
three adapter theorems can be met. The hash is the free term hash of Example.
-/

namespace SealPool.AdapterExample

open Example

set_option linter.unusedSectionVars false

variable {D : Type} [DecidableEq D] (H : Hash D)


def pool : Deployment D := { dep H with aaveEnabled := true }

def ADAPTER : Addr := 8
def RELAYER : Addr := 9

def aliceLeaf : D := cmOf H (preA H) 5 100
def bobLeaf : D := cmOf H (preB H) 7 100
def leaves : List D := [aliceLeaf H, bobLeaf H]

/-! ## The starting state -/

def list (s : State D) (token mode : Nat) : State D :=
  { s with registered := upd s.registered (positionId token mode) true }

def put (s : State D) (token amount now : Nat) (pre : D) : State D :=
  { s with
    totalShares := upd s.totalShares (positionId token 0) (s.totalShares (positionId token 0) + amount)
    bal := upd s.bal token (s.bal token + amount)
    leaves := s.leaves ++ [cmOf H pre (positionId token 0) amount]
    notes := s.notes ++ [⟨pre, positionId token 0, amount, now⟩] }

def listed : State D := list (list (list (list (initState (pool H)) 5 0) 5 1) 7 0) 0 0
def funded : State D := put H (put H (listed H) 5 100 2 (preA H)) 7 100 2 (preB H)
def start : State D := commit H 3 (funded H)

theorem start_reachable (hz : ∀ b, H.out b ≠ H.zero) : Reachable (pool H) 3 (start H) := by
  have valid (token mode : Nat) (small : token < 2 ^ 160) (m : mode ≤ 1)
      (eth : mode = 1 → token ≠ 0) : ValidPosition (pool H) token mode :=
    ⟨small, m, fun h => ⟨rfl, by rw [ite_eq_right (eth h)]; exact eth h⟩⟩
  have r1 : Reachable (pool H) 1 (list (initState (pool H)) 5 0) :=
    .step (env := env 1 1) (c := .registerPosition 5 0) .init (Nat.le_refl _)
      (.registerPosition rfl (valid 5 0 (by decide) (by decide) (by decide)) rfl rfl)
  have r2 : Reachable (pool H) 1 (list (list (initState (pool H)) 5 0) 5 1) :=
    .step (env := env 1 1) (c := .registerPosition 5 1) r1 (Nat.le_refl _)
      (.registerPosition rfl (valid 5 1 (by decide) (by decide) (by decide)) rfl rfl)
  have r3 : Reachable (pool H) 1 (list (list (list (initState (pool H)) 5 0) 5 1) 7 0) :=
    .step (env := env 1 1) (c := .registerPosition 7 0) r2 (Nat.le_refl _)
      (.registerPosition rfl (valid 7 0 (by decide) (by decide) (by decide)) rfl rfl)
  have r4 : Reachable (pool H) 1 (listed H) :=
    .step (env := env 1 1) (c := .registerPosition 0 0) r3 (Nat.le_refl _)
      (.registerPosition rfl (valid 0 0 (by decide) (by decide) (by decide)) rfl rfl)
  have r5 : Reachable (pool H) 2 (put H (listed H) 5 100 2 (preA H)) :=
    .step (env := env 2 2) (c := .deposit 5 100 (preA H) 0 0) r4 (by decide)
      (.deposit (by decide) (by decide) (hz _) (valid 5 0 (by decide) (by decide) (by decide))
        rfl (fun h => absurd h (by decide)) (by show (100 : Nat) ≠ 0; decide)
        (by show (100 : Nat) ≤ MAX_SHARES; decide) (by show 0 + 1 ≤ MAX_LEAVES; decide))
  have r6 : Reachable (pool H) 2 (funded H) :=
    .step (env := env 2 2) (c := .deposit 7 100 (preB H) 0 0) r5 (by decide)
      (.deposit (by decide) (by decide) (hz _) (valid 7 0 (by decide) (by decide) (by decide))
        rfl (fun h => absurd h (by decide)) (by show (100 : Nat) ≠ 0; decide)
        (by show (100 : Nat) ≤ MAX_SHARES; decide) (by show 1 + 1 ≤ MAX_LEAVES; decide))
  exact .step (env := env 3 1) (c := .commitRoot) r6 (by decide) .commitRoot

theorem root_known : (start H).rootTime (rootOf H (leaves H)) ≠ 0 :=
  commit_known H (funded H) (by decide)

/-! ## Proofs against that state -/

def spendA : Input D :=
  ⟨skA H, false, false, H.zero, H.zero, H.zero, 100, 0, pathOf H (leaves H) 0, H.zero⟩
def spendB : Input D :=
  ⟨skB H, false, false, H.zero, H.zero, H.zero, 100, 1, pathOf H (leaves H) 1, H.zero⟩

def aliceWitness (o₀ o₁ : Output D) : TxWitness D :=
  ⟨5, [spendA H, dummy H (skA H)], [o₀, o₁, ⟨preA H, 0⟩]⟩
def bobWitness : TxWitness D :=
  ⟨7, [spendB H, dummy H (skB H)], [⟨preA H, 50⟩, ⟨preB H, 48⟩, ⟨preB H, 0⟩]⟩

def statement (w : TxWitness D) (out : Nat) (ctx : CtxArgs) : TxStmt D :=
  { root := rootOf H (leaves H), nf := w.ins.map (Input.nf H 1 w.asset),
    cmOut := w.outs.map (fun o => cmOf H o.pre w.asset o.shares),
    pubAsset := if out = 0 then 0 else w.asset, publicOut := out,
    ctx := (pool H).ctxHash ctx, scope := 1, refund := false }

section
variable {H}
variable (hinj : ∀ a b : Block D, H.out a = H.out b → a = b)
include hinj

theorem alice_nodup (o₀ o₁ : Output D) : ((aliceWitness H o₀ o₁).ins.map (Input.nf H 1 5)).Nodup := by
  simp only [aliceWitness, List.map, List.nodup_cons, List.mem_cons, List.mem_nil_iff, or_false,
    not_false_eq_true, List.nodup_nil, and_true]
  exact nf_ne hinj (by simp [Input.nkBlock, spendA, dummy])

theorem bob_nodup : ((bobWitness H).ins.map (Input.nf H 1 7)).Nodup := by
  simp only [bobWitness, List.map, List.nodup_cons, List.mem_cons, List.mem_nil_iff, or_false,
    not_false_eq_true, List.nodup_nil, and_true]
  exact nf_ne hinj (by simp [Input.nkBlock, spendB, dummy])

theorem alice_relation (o₀ o₁ : Output D) (out : Nat) (ctx : CtxArgs)
    (small : o₀.shares < SHARE_BOUND ∧ o₁.shares < SHARE_BOUND ∧ out < SHARE_BOUND)
    (sum : 100 = o₀.shares + (o₁.shares + 0) + out) :
    RTransact H (statement H (aliceWitness H o₀ o₁) out ctx) (aliceWitness H o₀ o₁) := by
  refine ⟨rfl, rfl, ?_, rfl, rfl, ?_, small.2.2, ?_, alice_nodup hinj o₀ o₁, ?_⟩
  · intro i hi
    simp only [aliceWitness, List.mem_cons, List.mem_nil_iff, or_false] at hi
    rcases hi with rfl | rfl
    · exact ⟨by simp [spendA], by simp [spendA], member_pathOf H (leaves H) 0 (by decide),
        by show 100 < SHARE_BOUND; decide⟩
    · exact ⟨by simp [dummy], by simp [dummy], by simp [dummy], by show 0 < SHARE_BOUND; decide⟩
  · intro o ho
    simp only [aliceWitness, List.mem_cons, List.mem_nil_iff, or_false] at ho
    rcases ho with rfl | rfl | rfl
    · exact small.1
    · exact small.2.1
    · show 0 < SHARE_BOUND; decide
  · simpa [aliceWitness, statement, spendA, dummy] using sum
  · rfl

theorem bob_relation (ctx : CtxArgs) :
    RTransact H (statement H (bobWitness H) 2 ctx) (bobWitness H) := by
  refine ⟨rfl, rfl, ?_, rfl, rfl, ?_, by show 2 < SHARE_BOUND; decide, rfl, bob_nodup hinj, rfl⟩
  · intro i hi
    simp only [bobWitness, List.mem_cons, List.mem_nil_iff, or_false] at hi
    rcases hi with rfl | rfl
    · exact ⟨by simp [spendB], by simp [spendB], member_pathOf H (leaves H) 1 (by decide),
        by show 100 < SHARE_BOUND; decide⟩
    · exact ⟨by simp [dummy], by simp [dummy], by simp [dummy], by show 0 < SHARE_BOUND; decide⟩
  · intro o ho
    simp only [bobWitness, List.mem_cons, List.mem_nil_iff, or_false] at ho
    rcases ho with rfl | rfl | rfl
    · show 50 < SHARE_BOUND; decide
    · show 48 < SHARE_BOUND; decide
    · show 0 < SHARE_BOUND; decide

end

/-! ## Running a call

exec computes the state after a proof-carrying call from its effects. Ready collects the
checks that can be evaluated. The known root is supplied separately. -/

def exec (dep : Deployment D) (env : Env) (s : State D) (st : TxStmt D) (a : CtxArgs)
    (w : TxWitness D) : Option (State D) :=
  (settleTx (useRoot dep.H env.now s st.root) st w env.now).bind fun m =>
    if st.publicOut = 0 then some m
    else payout dep env m st.pubAsset st.publicOut a.recipient (relayerOr a.relayer env.sender) a.fee

def Ready (dep : Deployment D) (env : Env) (s : State D) (st : TxStmt D) (a : CtxArgs) : Prop :=
  env.now ≤ a.expiry ∧ st.ctx = dep.ctxHash a ∧ st.scope = dep.scope ∧ st.nf.length = 2 ∧
  st.cmOut.length = 3 ∧ st.refund = false ∧ st.nf.Nodup ∧
  (∀ n ∈ st.nf, s.nullifierSpent n = false) ∧ (st.publicOut = 0 → st.pubAsset = 0 ∧ a.fee = 0)

instance (dep : Deployment D) (env : Env) (s : State D) (st : TxStmt D) (a : CtxArgs) :
    Decidable (Ready dep env s st a) := by unfold Ready; infer_instance

theorem exec_step {dep : Deployment D} {env : Env} {s s' : State D} {st : TxStmt D} {a : CtxArgs}
    {w : TxWitness D} (ready : Ready dep env s st { a with recipient := env.sender })
    (action : a.actionHash ≠ 0) (root : s.rootTime st.root ≠ 0)
    (run : exec dep env s st { a with recipient := env.sender } w = some s') :
    Step dep env s (.transactForAction st a w) s' := by
  obtain ⟨live, ctx, scope, nfs, outs, claim, nodup, fresh, zero⟩ := ready
  refine .transactForAction action ⟨live, ctx, scope, nfs, outs, .inl root,
    fun h => (by rw [claim] at h; cases h), nodup, fresh, zero, ?_⟩
  unfold exec at run
  obtain ⟨m, settled, rest⟩ := Option.bind_eq_some_iff.1 run
  refine ⟨m, settled, ?_⟩
  split at rest
  · rename_i none
    rw [ite_eq_left none]
    exact (Option.some.inj rest).symm
  · rename_i some
    rw [ite_eq_right some]
    exact rest

abbrev P := pool termHash
abbrev S := start termHash

def at_ (now : Nat) : Env := { env now 77 with sender := ADAPTER }

/-! ## RFQ -/

def trade : Rfq.Terms Term :=
  ⟨cmOf termHash (preA termHash) 7 50, cmOf termHash (preB termHash) 5 60, 10, 1⟩
def tradeHash (t : Rfq.Terms Term) : Nat := t.deadline + t.nonce

def makerLeg : Rfq.Leg Term :=
  let w := aliceWitness termHash ⟨preB termHash, 60⟩ ⟨preA termHash, 40⟩
  ⟨statement termHash w 0 ⟨ADAPTER, 0, 0, 11, 0, 0, 10⟩, w, 0, 0, 0, 0⟩
def takerLeg : Rfq.Leg Term :=
  ⟨statement termHash (bobWitness termHash) 2 ⟨ADAPTER, RELAYER, 2, 11, 0, 0, 10⟩,
    bobWitness termHash, RELAYER, 2, 0, 0⟩

def afterMaker : Option (State Term) :=
  exec P (at_ 4) S makerLeg.st (makerLeg.ctx ADAPTER 11 10) makerLeg.w
def mid : State Term := afterMaker.get (by decide +kernel)
def afterTaker : Option (State Term) :=
  exec P (at_ 4) mid takerLeg.st (takerLeg.ctx ADAPTER 11 10) takerLeg.w
def traded : State Term := afterTaker.get (by decide +kernel)

theorem rfq : RTransact termHash makerLeg.st makerLeg.w ∧ RTransact termHash takerLeg.st takerLeg.w ∧
    Rfq.Settle P (env 4 77) ADAPTER tradeHash S makerLeg takerLeg trade traded ∧
    traded.totalShares 5 = 100 ∧ traded.totalShares 7 = 98 ∧
    traded.payments.map (fun p => (p.token, p.payee, p.amount, p.deferred)) =
      [(7, RELAYER, 2, false)] := by
  have first : Step P (at_ 4) S
      (.transactForAction makerLeg.st (makerLeg.ctx ADAPTER 11 10) makerLeg.w) mid :=
    exec_step (by decide +kernel) (by decide +kernel) (root_known termHash) (Option.some_get _).symm
  have second : Step P (at_ 4) mid
      (.transactForAction takerLeg.st (takerLeg.ctx ADAPTER 11 10) takerLeg.w) traded :=
    exec_step (by decide +kernel) (by decide +kernel)
      (by
        have kept := (History.extension first).times _ (root_known termHash)
        show mid.rootTime (rootOf termHash (leaves termHash)) ≠ 0
        rw [kept]
        exact root_known termHash)
      (Option.some_get _).symm
  exact ⟨alice_relation termHash_injective _ _ 0 _ (by decide +kernel) rfl,
    bob_relation termHash_injective _,
    ⟨⟨by decide +kernel, by decide +kernel, by decide +kernel, by decide +kernel, rfl, rfl,
      fun _ => by decide +kernel⟩, mid, first, second⟩,
    by decide +kernel, by decide +kernel, by decide +kernel⟩

/-! ## Conversion -/

def toAave (_ : PosId) (_ : Term) : Nat := 12

def conversion : Convert.Request Term :=
  let w := aliceWitness termHash ⟨preA termHash, 40⟩ ⟨preA termHash, 0⟩
  ⟨statement termHash w 60 ⟨ADAPTER, RELAYER, 1, 12, 0, 0, 10⟩, w, RELAYER, 1, positionId 5 1,
    preA termHash, 0, 0, 10⟩

def withdrawn : State Term :=
  (exec P (at_ 4) S conversion.st (conversion.ctx ADAPTER toAave) conversion.w).get
    (by decide +kernel)

theorem convert : RTransact termHash conversion.st conversion.w ∧
    ∃ s', Convert.Run P (env 4 77) ADAPTER toAave S withdrawn s' conversion 59 ∧
      s'.totalShares 5 = 40 ∧ s'.totalShares (positionId 5 1) = 59000000 ∧ s'.aBal 5 = 59 ∧
      s'.payments.map (fun p => (p.token, p.payee, p.amount, p.deferred)) =
        [(5, ADAPTER, 59, false), (5, RELAYER, 1, false)] :=
  ⟨alice_relation termHash_injective _ _ 60 _ (by decide +kernel) rfl, _,
    ⟨by decide +kernel, by decide +kernel, by decide +kernel,
      exec_step (by decide +kernel) (by decide +kernel) (root_known termHash)
        (Option.some_get _).symm,
      by decide +kernel, by decide +kernel,
      .deposit (by decide +kernel) (by decide +kernel) (by decide +kernel)
        ⟨by decide +kernel, by decide +kernel, fun _ => ⟨rfl, by decide +kernel⟩⟩ (by decide +kernel)
        (fun _ => rfl) (by decide +kernel) (by decide +kernel) (by decide +kernel)⟩,
    by decide +kernel, by decide +kernel, by decide +kernel, by decide +kernel⟩

/-! ## Intent -/

def orderHash (_ : Intent.Order Term) : Nat := 13

/-- 60 of token 5 for 100,000 down to 90,000 wei between times 1 and 11. -/
def order : Intent.Order Term :=
  let w := aliceWitness termHash ⟨preA termHash, 40⟩ ⟨preA termHash, 0⟩
  ⟨statement termHash w 60 ⟨ADAPTER, 0, 0, 13, 0, 0, 20⟩, w, 0, 0, ⟨100000, 90000, 1, 11⟩, 5, 60,
    0, 20, preA termHash, 1⟩

/-- The adapter already owes the manager 7 wei from earlier fills. -/
def before : Intent.World Term := ⟨S, upd (fun _ => 0) 0 7, upd (fun _ => 0) 0 7⟩

def sold : State Term :=
  (exec P (at_ 6) S order.st (order.ctx ADAPTER orderHash) order.w).get (by decide +kernel)

/-- The callback returns without doing anything. -/
def back : Intent.World Term := ⟨sold, upd before.held 0 (before.held 0 + 100000), before.accrued⟩

/-- At time 6 the price is 95,000 and the fee at 10 basis points is 95. The solver sends
100,000 and gets 4,905 back. -/
theorem intent : RTransact termHash order.st order.w ∧ before.Solvent ∧
    ∃ y, Intent.Fill P (env 6 77) ADAPTER orderHash 10 100000 before [order] back 4905 y ∧
      y.accrued 0 = 102 ∧ y.held 0 = 102 ∧
      (y.pool.notes.getLast?.map fun n => (n.pre, n.asset, n.shares)) =
        some (preA termHash, 0, 95000) := by
  have buy : ∃ bought, Step P (at_ 6) sold (.deposit 0 95000 (preA termHash) 0 0) bought ∧
      (bought.notes.getLast?.map fun n => (n.pre, n.asset, n.shares)) =
        some (preA termHash, 0, 95000) :=
    ⟨_, .deposit (by decide +kernel) (by decide +kernel) (termHash_ne_zero _)
      ⟨by decide +kernel, by decide +kernel, fun h => absurd h (by decide)⟩ (by decide +kernel)
      (fun h => absurd h (by decide)) (by decide +kernel) (by decide +kernel) (by decide +kernel),
      by decide +kernel⟩
  obtain ⟨bought, deposit, note⟩ := buy
  refine ⟨alice_relation termHash_injective _ _ 60 _ (by decide +kernel) rfl, fun _ => Nat.le_refl _, _,
    ⟨by simp, sold, _,
      .cons ⟨by decide +kernel, by decide +kernel, by decide +kernel,
          ⟨by decide +kernel, by decide +kernel⟩, by decide +kernel, by decide +kernel, rfl, rfl⟩
        (exec_step (by decide +kernel) (by decide +kernel) (root_known termHash)
          (Option.some_get _).symm)
        (by decide +kernel) .nil,
      ⟨.refl, fun _ => Nat.le_refl _, rfl⟩,
      .cons (fun _ => by decide +kernel) deposit .nil,
      ?_, rfl⟩, ?_, ?_, note⟩
  all_goals
    have credit : order.credit (env 6 77).now = 95000 := by decide +kernel
    have fee : order.fee (env 6 77).now 10 = 95 := by decide +kernel
    have token : order.buyToken = 0 := by decide +kernel
    simp [Intent.World.bought, upd, back, before, credit, fee, token]

/-- All three runs start from a reachable state. No hypothesis is left. -/
theorem runs : Reachable P 3 S ∧
    Rfq.Settle P (env 4 77) ADAPTER tradeHash S makerLeg takerLeg trade traded ∧
    (∃ s', Convert.Run P (env 4 77) ADAPTER toAave S withdrawn s' conversion 59) ∧
    ∃ y, Intent.Fill P (env 6 77) ADAPTER orderHash 10 100000 before [order] back 4905 y := by
  obtain ⟨_, s', run, _⟩ := convert
  obtain ⟨_, _, y, fill, _⟩ := intent
  exact ⟨start_reachable termHash termHash_ne_zero, rfq.2.2.1, ⟨s', run⟩, y, fill⟩

end SealPool.AdapterExample

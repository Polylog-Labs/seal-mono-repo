import SealPool

/-!
Run `lake env lean evidence/CustodyAxioms.lean` after building the model. The first
group follows Goals.lean in order. The second covers the end-to-end direct exit
and the concrete witnesses for the model's assumptions. The last checks the
incremental root calculation against the full tree and pool transition.
-/

#print axioms SealPool.authorization
#print axioms SealPool.refundDelay
#print axioms SealPool.refundPerPayment
#print axioms SealPool.nullifiersOnce
#print axioms SealPool.singleSpending
#print axioms SealPool.conservation
#print axioms SealPool.AssetFlow.step
#print axioms SealPool.AssetFlow.reachable
#print axioms SealPool.AssetFlow.Trace.exactly
#print axioms SealPool.AssetFlow.Trace.liveBound
#print axioms SealPool.backingIdle
#print axioms SealPool.backingAave
#print axioms SealPool.AaveRate.deposit
#print axioms SealPool.AaveRate.redeem
#print axioms SealPool.AaveRate.roundTrip
#print axioms SealPool.AaveRate.Burns.bound
#print axioms SealPool.AaveRate.splitRoundTrip
#print axioms SealPool.AaveRate.batch
#print axioms SealPool.AaveRate.step
#print axioms SealPool.ScaledReserve.afterSupply
#print axioms SealPool.ScaledReserve.afterBurn
#print axioms SealPool.ScaledReserve.debit_le
#print axioms SealPool.ScaledReserve.Payout.gross_le
#print axioms SealPool.ScaledReserve.Payout.roundTrip
#print axioms SealPool.ScaledReserve.Payout.maximal
#print axioms SealPool.ScaledReserve.Payout.within_budget
#print axioms SealPool.ScaledReserve.Payout.exact_debit
#print axioms SealPool.ScaledReserve.Payout.reserve_debit
#print axioms SealPool.ScaledReserve.History.bound
#print axioms SealPool.ScaledReserve.History.exit
#print axioms SealPool.AfterCommit.quote
#print axioms SealPool.AfterCommit.positive
#print axioms SealPool.QuoteArithmetic.supply
#print axioms SealPool.QuoteArithmetic.exact_iff
#print axioms SealPool.QuoteArithmetic.deposit
#print axioms SealPool.QuoteArithmetic.redeem
#print axioms SealPool.payoutsBound
#print axioms SealPool.BatchPayout.grouped_total
#print axioms SealPool.BatchStatus.settled_iff
#print axioms SealPool.BatchStatus.skip_iff
#print axioms SealPool.BatchPayout.settlement
#print axioms SealPool.BatchPayout.replay_iff
#print axioms SealPool.BatchPayout.unique_result
#print axioms SealPool.BatchPayout.rejected_iff
#print axioms SealPool.BatchPayout.invalid_slot
#print axioms SealPool.BatchPayout.ledger_inTime
#print axioms SealPool.BatchPayout.replay_inTime
#print axioms SealPool.BatchPayout.expired_rows_isolated
#print axioms SealPool.BatchPayout.all_expired
#print axioms SealPool.exitUnspent
#print axioms SealPool.exitLive

#print axioms SealPool.directWithdrawal
#print axioms SealPool.directAaveWithdrawal
#print axioms SealPool.claimReady
#print axioms SealPool.Credits.step
#print axioms SealPool.Credits.History.exactly
#print axioms SealPool.Credits.reachable
#print axioms SealPool.Credits.History.collect
#print axioms SealPool.claimFor_iff
#print axioms SealPool.claimForReady
#print axioms SealPool.claimForRejected
#print axioms SealPool.Credits.History.collectFor
#print axioms SealPool.Credits.claimFor_rescueQuote
#print axioms SealPool.Credits.rescue_order
#print axioms SealPool.Credits.rescueReady_iff
#print axioms SealPool.Example.nonvacuous
#print axioms SealPool.Example.oneClaimed
#print axioms SealPool.Example.refundAtDeadline
#print axioms SealPool.History.extension
#print axioms SealPool.AfterCommit.extension
#print axioms SealPool.AfterCommit.timestamp
#print axioms SealPool.AfterCommit.noteAt
#print axioms SealPool.DirectExit.validUntil
#print axioms SealPool.DirectExit.expired
#print axioms SealPool.DirectExit.executeAt
#print axioms SealPool.preparedWithdrawal
#print axioms SealPool.Example.preparedAaveExit
#print axioms SealPool.settlement_order
#print axioms SealPool.Example.splitDeposit
#print axioms SealPool.Example.deferredExit
#print axioms SealPool.Example.deferredAaveExit

#print axioms SealPool.Frontier.Correct.appendMany
#print axioms SealPool.Frontier.fold_root
#print axioms SealPool.Frontier.insertLeaves_agree
#print axioms SealPool.Frontier.reachable_root

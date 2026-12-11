/**
 * Compile-time check of every vector against `types.ts`: `tsc -p` on this directory fails when a
 * file lacks a field, has one of another type or a different nesting. JSON imports widen literal
 * strings and numbers, so this compares the widened types; `relayer-wire.test.ts` checks the
 * literal values, exact key sets and the formats at run time.
 */
import type * as Wire from "./types.ts";

import archiveRefused from "./archive-refused.json";
import depositAddressRefusedRecoveryHash from "./deposit-address-refused-recovery-hash.json";
import depositAddressRegister from "./deposit-address-register.json";
import depositAddressStatus from "./deposit-address-status.json";
import depositQuote from "./deposit-quote.json";
import depositQuoteRefusedWrongEndpoint from "./deposit-quote-refused-wrong-endpoint.json";
import depositRefusedRecoveryHash from "./deposit-refused-recovery-hash.json";
import depositRefusedSignature from "./deposit-refused-signature.json";
import depositStatus from "./deposit-status.json";
import depositSubmit from "./deposit-submit.json";
import historyLogs from "./history-logs.json";
import info from "./info.json";
import intentBook from "./intent-book.json";
import intentCancel from "./intent-cancel.json";
import intentCancelOpen from "./intent-cancel-open.json";
import intentCancelRefusedSignedTerms from "./intent-cancel-refused-signed-terms.json";
import intentQuote from "./intent-quote.json";
import intentStatusFilled from "./intent-status-filled.json";
import intentStatusOpen from "./intent-status-open.json";
import intentSubmit from "./intent-submit.json";
import intentSubmitProofInvalid from "./intent-submit-proof-invalid.json";
import intentSubmitRefusedProofSignals from "./intent-submit-refused-proof-signals.json";
import memoFeed from "./memo-feed.json";
import memoGet from "./memo-get.json";
import memoGetMissing from "./memo-get-missing.json";
import memoPut from "./memo-put.json";
import memoPutBacked from "./memo-put-backed.json";
import memoPutMismatch from "./memo-put-mismatch.json";
import quoteConsolidate from "./quote-consolidate.json";
import quoteRefusedFeeAsset from "./quote-refused-fee-asset.json";
import quoteRefusedOperation from "./quote-refused-operation.json";
import quoteTransfer from "./quote-transfer.json";
import quoteTransferNewRoot from "./quote-transfer-new-root.json";
import quoteWithdraw from "./quote-withdraw.json";
import rfqAccept from "./rfq-accept.json";
import rfqAcceptRefused from "./rfq-accept-refused.json";
import rfqMakers from "./rfq-makers.json";
import rfqQuote from "./rfq-quote.json";
import rfqRefusedMailbox from "./rfq-refused-mailbox.json";
import rfqTradeRefused from "./rfq-trade-refused.json";
import rfqTradeSettled from "./rfq-trade-settled.json";
import rfqUnavailable from "./rfq-unavailable.json";
import statusConfirmed from "./status-confirmed.json";
import statusConsolidate from "./status-consolidate.json";
import statusUnknown from "./status-unknown.json";
import submissionConsolidate from "./submission-consolidate.json";
import submissionDirectPayment from "./submission-direct-payment.json";
import submissionPendingPayment from "./submission-pending-payment.json";
import submissionWithdraw from "./submission-withdraw.json";
import submitInvalid from "./submit-invalid.json";
import submitRefusedEnvelopeVersion from "./submit-refused-envelope-version.json";
import submitWithdraw from "./submit-withdraw.json";

/** `T` with its literal types widened, as a JSON import infers them. */
type Widen<T> = T extends string
  ? string
  : T extends number
    ? number
    : T extends boolean
      ? boolean
      : T extends null
        ? null
        : T extends readonly (infer U)[]
          ? Widen<U>[]
          : T extends object
            ? { [K in keyof T]: Widen<T[K]> }
            : T;

type Exchange<Request, Answer> = Widen<Wire.Exchange<Request, Answer>>;

export const checked: {
  info: Exchange<never, Wire.Info>;
  quotes: Exchange<Wire.QuoteRequest, Wire.Quote>[];
  refusedQuotes: Exchange<unknown, Wire.WireError>[];
  submissions: Widen<Wire.SubmissionVector>[];
  sealed: Widen<Wire.SealedVector>;
  refusedSubmissions: Exchange<unknown, Wire.WireError>[];
  statuses: Exchange<never, Wire.Status>[];
  memoPuts: Widen<Wire.MemoPut>[];
  memoGet: Widen<Wire.MemoGet>;
  memoMissing: Exchange<never, Wire.WireError>;
  memoFeed: Exchange<never, Wire.MemoFeed>;
  history: Exchange<never, Wire.HistoryPage>;
  archive: Exchange<never, Wire.WireError>;
  depositQuote: Exchange<Wire.DepositQuoteRequest, Wire.DepositQuote>;
  depositSubmit: Exchange<Wire.DepositSubmission, Wire.DepositStatus>;
  depositStatus: Exchange<never, Wire.DepositStatus>;
  refusedDeposits: Exchange<unknown, Wire.WireError>[];
  depositAddressRegister: Exchange<
    { terms: Wire.DepositTerms },
    Wire.DepositAddressStatus
  >;
  depositAddressStatus: Exchange<never, Wire.DepositAddressStatus>;
  refusedDepositAddresses: Exchange<unknown, Wire.WireError>[];
  rfqMakers: Exchange<never, Wire.RfqMakers>;
  rfqQuote: Exchange<Wire.RfqQuoteRequest, Wire.RfqQuote>;
  rfqAccept: Exchange<Wire.RfqAccept, Wire.RfqTrade>;
  rfqTrades: Exchange<never, Wire.RfqTrade>[];
  rfqRefused: Exchange<never, Wire.WireError>[];
  intentSubmit: Exchange<Wire.WireIntent, Wire.IntentListed>;
  intentRefusals: Exchange<Wire.WireIntent, Wire.IntentRefusal>[];
  refusedIntents: Exchange<unknown, Wire.WireError>[];
  intentBook: Exchange<never, Wire.IntentPage>;
  intentStatuses: Exchange<never, Wire.IntentStatus>[];
  intentCancel: Exchange<{ id: Wire.Bytes32 }, Wire.IntentClosed>;
  intentCancelOpen: Exchange<{ id: Wire.Bytes32 }, Wire.IntentRefusal>;
  intentQuote: Exchange<Wire.SwapQuoteRequest, Wire.SwapQuote>;
} = {
  info,
  quotes: [quoteWithdraw, quoteTransfer, quoteConsolidate, quoteTransferNewRoot],
  refusedQuotes: [quoteRefusedFeeAsset, quoteRefusedOperation],
  submissions: [
    submissionWithdraw,
    submissionPendingPayment,
    submissionDirectPayment,
    submissionConsolidate,
  ],
  sealed: submitWithdraw,
  refusedSubmissions: [submitRefusedEnvelopeVersion, submitInvalid],
  statuses: [statusConfirmed, statusConsolidate, statusUnknown],
  memoPuts: [memoPut, memoPutBacked, memoPutMismatch],
  memoGet,
  memoMissing: memoGetMissing,
  memoFeed,
  history: historyLogs,
  archive: archiveRefused,
  depositQuote,
  depositSubmit,
  depositStatus,
  refusedDeposits: [
    depositRefusedRecoveryHash,
    depositRefusedSignature,
    depositQuoteRefusedWrongEndpoint,
  ],
  depositAddressRegister,
  depositAddressStatus,
  refusedDepositAddresses: [depositAddressRefusedRecoveryHash],
  rfqMakers,
  rfqQuote,
  rfqAccept,
  rfqTrades: [rfqTradeSettled, rfqTradeRefused],
  rfqRefused: [rfqAcceptRefused, rfqUnavailable, rfqRefusedMailbox],
  intentSubmit,
  intentRefusals: [intentSubmitProofInvalid],
  refusedIntents: [
    intentSubmitRefusedProofSignals,
    intentCancelRefusedSignedTerms,
  ],
  intentBook,
  intentStatuses: [intentStatusOpen, intentStatusFilled],
  intentCancel,
  intentCancelOpen,
  intentQuote,
};

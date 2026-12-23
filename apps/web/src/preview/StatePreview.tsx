import { SwapAmountCards } from "../components/SwapForm";
import { networkName } from "../network";
import { BatchControls } from "../components/BatchControls";
import type { BatchOptions, SpendableNote } from "../batch";
import type { Snapshot } from "../types";
import { ACTION_SUCCESS } from "../action-messages";
import * as utils from "ethers";
import { useEffect, useMemo, useState } from "react";
import { ArrowRight } from "lucide-react";
import { Modal } from "../components/Modal";
import { ProofStatus, type ProofTiming } from "../components/ProofStatus";
import { SubmissionStatus } from "../components/SubmissionStatus";
import { TransactionReview } from "../components/TransactionReview";
import { TransferSuccess } from "../components/TransferSuccess";
import { TransferSyncStatus } from "../components/TransferSyncStatus";
import { AccountSyncNotice } from "../components/AccountSyncNotice";
import { EmptyState } from "../components/EmptyState";
import { BalanceCard } from "../components/BalanceCard";
import { WalletTokenBalance } from "../components/WalletTokenBalance";
import { TransactionAmountInput } from "../components/TransactionAmountInput";
import { DepositProgress } from "../components/DepositProgress";
import { AccountNotification } from "../components/AccountNotification";
import { BackupFeedback } from "../components/BackupFeedback";
import { ActionError } from "../components/ActionError";
import { ReceiveNote } from "../ReceiveNote";
import { PaymentRequestForm } from "../PaymentRequestForm";
import { accountBalanceView } from "../account-balance-view";
import { xwingPublicKey } from "@seal-pool/sdk";
import { paymentAddress } from "../files";
import { errorText } from "../errors";
import type { PendingPayment } from "../types";
import type { TransferRecord } from "../transfer-records";
import type { ComponentProps } from "react";
import "./state-preview.css";
import { SyncProgressStore, type SyncProgress } from "../sync-progress";
import type { Config, TokenSymbol } from "../types";
import type { SubmissionState } from "../submission-control";
import type { Contact } from "../contacts";
import { illustrations } from "../../../shared/illustrations";
import { ASSETS } from "../assets";

const flows = {
  balance: "Account balance",
  walletBalance: "Wallet token balance",
  send: "Send privately",
  deposit: "Shield",
  withdraw: "Unshield",
  claim: "Claim transfer",
  reclaim: "Reclaim transfer",
  combine: "Claim & combine",
  swap: "Swap",
  receive: "Receive a transfer",
  request: "Request a payment",
  sync: "Transfer synchronization",
  backup: "Account backup",
};
type Flow = keyof typeof flows;
const transactionStates = {
  review: "Review",
  preparing: "Preparing proof",
  proving: "Generating proof",
  ready: "Proof ready",
  expired: "Quote expired",
  wallet: "Waiting for wallet",
  relayer: "Submitting intent",
  pending: "Transaction submitted",
  success: "Success",
  rejected: "Wallet declined",
  failed: "Transaction failed",
};
const syncStates: Record<
  SyncProgress["phase"] | "empty" | "file" | "fallback",
  string
> = {
  idle: "Waiting to sync",
  head: "Checking block",
  blocks: "Reading blocks",
  recovery: "Recovering account",
  delivery: "Checking transfers",
  reconcile: "Reconciling",
  saving: "Saving",
  ready: "Up to date",
  incomplete: "Account recovery incomplete",
  error: "Network offline",
  empty: "No transfers",
  file: "File delivery only",
  fallback: "ZK Intent Service offline · file fallback",
};
function states(flow: Flow): Record<string, string> {
  if (flow === "balance")
    return {
      empty: "Empty account",
      loading: "Checking account",
      failed: "Sync failed",
      saved: "Saved balance",
      unpriced: "Prices unavailable",
      confirmed: "Transaction confirmed",
      ready: "Up to date",
    };
  if (flow === "walletBalance")
    return {
      ready: "Funded wallet",
      empty: "Empty wallet",
      loading: "Loading",
      failed: "Balance read failed",
    };
  if (flow === "sync") return syncStates;
  if (flow === "backup")
    return {
      review: "Backup options",
      pending: "Saving backup",
      success: "Backup saved",
      failed: "Backup unavailable",
      mismatch: "Different SEAL account",
    };
  if (flow === "receive")
    return {
      review: "Import transfer",
      ready: "Ready to claim",
      success: "Already claimed",
      failed: "Invalid transfer file",
    };
  if (flow === "request")
    return { review: "Payment details", success: "Payment link ready" };
  if (flow === "deposit")
    return {
      review: "Review",
      wallet: "Token approval",
      pending: "Transaction submitted",
      success: "Success",
      rejected: "Wallet declined",
      failed: "Transaction failed",
    };
  return {
    ...transactionStates,
    ...(flow === "send" ? { file: "Success · share file fallback" } : {}),
  };
}

/** Isolated fixtures: no Protocol instance, wallet provider, proof worker or account writes. */
export function StatePreview({
  config,
  close,
}: {
  config: Config;
  close: () => void;
}) {
  const [flow, setFlow] = useState<Flow>("send");
  const [state, setState] = useState("success");
  const [token, setToken] = useState<TokenSymbol>(
    config.tokens.find((t) => t.symbol === "WBTC")?.symbol ||
      config.tokens[0].symbol,
  );
  const [message, setMessage] = useState("");
  const [swapDestination, setSwapDestination] = useState<TokenSymbol>();
  const [batchOptions, setBatchOptions] = useState<BatchOptions>({
    grouping: "combine",
    submission: "direct",
  });
  const [contacts, setContacts] = useState<Contact[]>([]);
  const options = states(flow);
  const [editedAmount, setEditedAmount] = useState<string>();
  const amount =
    token === "WBTC" || token === "WETH" || token === "wstETH" ? "0.5" : "125";
  const units = BigInt(
    utils.parseUnits(amount, ASSETS[token].decimals).toString(),
  );
  const progress = useMemo(() => new SyncProgressStore(), []);
  const fixture = useMemo(
    () => ({
      config: {
        ...config,
        recoveryMode: "local" as const,
        transferDelivery: state === "file" ? undefined : ("relayer" as const),
      },
      syncProgress: progress,
    }),
    [config, progress, state],
  );
  useEffect(() => {
    if (flow !== "sync") return;
    progress.update({
      phase: (state === "file" || state === "empty" || state === "fallback"
        ? "ready"
        : state) as SyncProgress["phase"],
      automaticDelivery: state === "fallback" ? "file" : undefined,
      lastSyncedBlock: 11779764,
      currentBlock: 11779780,
      scannedThrough: 11779764,
      targetBlock: 11779780,
      startedAt: Date.now() - 12000,
      headObservedAt: Date.now(),
    });
  }, [flow, state, progress]);
  function selectState(next: string) {
    setState(next);
    setMessage("");
    setEditedAmount(undefined);
  }
  const proof = useMemo<ProofTiming>(
    () => ({
      id: "sandbox-preview",
      status: ["preparing", "proving"].includes(state)
        ? "generating"
        : "complete",
      elapsedMs: state === "preparing" ? 1500 : 36000,
      provingElapsedMs: state === "proving" ? 9000 : undefined,
      estimatedComputeMs: 12000,
      threads: 1,
      singleThreadReason: { code: "not-isolated" },
      observedAt: performance.now(),
      phase: state === "preparing" ? "loading" : "proving",
    }),
    [state],
  );
  const submission: SubmissionState | undefined = [
    "preparing",
    "proving",
  ].includes(state)
    ? { phase: "proving" }
    : state === "ready" || state === "expired"
      ? {
          phase: "ready",
          method: "wallet",
          expiresAt: state === "expired" ? 1 : undefined,
        }
      : state === "wallet" || state === "relayer"
        ? {
            phase: "submitting",
            method: state === "relayer" ? "relayer" : "wallet",
          }
        : state === "pending"
          ? {
              phase: "confirming",
              method: "wallet",
              transactionHash: `0x${"ab".repeat(32)}`,
            }
          : undefined;
  // Omit chainId from mock submissions: the fake hash must not link to an explorer.
  const complete = state === "success" || state === "file";
  const receiver = paymentAddress({
    spendKeyHash: 1n,
    viewingPublicKey: xwingPublicKey(new Uint8Array(32), "viewing"),
  });
  const selectedToken = config.tokens.find((t) => t.symbol === token) || {
    ...config.tokens[0],
    symbol: token,
    decimals: ASSETS[token].decimals,
  };
  const swapTargets = config.tokens
    .filter((t) => t.symbol !== token)
    .map((t) => t.symbol);
  const destination = swapTargets.includes(swapDestination!)
    ? swapDestination!
    : swapTargets[0];
  const fixtureSnapshot = {
    block: 1,
    tokens: [{ token: selectedToken, balance: units, shares: units }],
  } as Snapshot;
  const fixtureNotes = [
    {
      id: "example-note",
      token,
      amount: units,
      kind: flow === "reclaim" ? 3 : flow === "claim" ? 2 : 1,
      commitment: 1n,
      nullifier: 2n,
    },
  ] as SpendableNote[];
  const quotes = { [token]: { usd: 1, updatedAt: Date.now() } };
  const failure =
    state === "rejected"
      ? errorText({ code: 4001 })
      : state === "failed"
        ? errorText({ code: "CALL_EXCEPTION", receipt: { status: 0 } })
        : "";
  const successMessage =
    flow === "deposit" || flow === "withdraw" || flow === "swap"
      ? ACTION_SUCCESS[flow]
      : ACTION_SUCCESS.combine;
  const receiveFile = useMemo(
    () =>
      flow === "receive" && state !== "review"
        ? new File(["UI fixture"], "seal-ui-preview.json", {
            type: "application/json",
          })
        : undefined,
    [flow, state],
  );
  const receiveProtocol = useMemo<
    ComponentProps<typeof ReceiveNote>["protocol"]
  >(
    () => ({
      config,
      syncProgress: progress,
      token: () => selectedToken,
      inspectPayment: () =>
        state === "success"
          ? [
              {
                commitment: "1",
                chainId: 0,
                role: "recipient",
                settlement: {
                  kind: "claimed",
                  txHash: "example",
                  timestamp: 1700000000,
                },
              } as TransferRecord,
            ]
          : [],
      importPayment: async () => {
        if (state === "failed")
          throw new Error(
            "This transfer could not be opened. Check the file and receiving account.",
          );
        return state === "success"
          ? []
          : [
              {
                token,
                amount: units,
                role: "recipient",
                availableAt: 0,
              } as PendingPayment,
            ];
      },
    }),
    [config, progress, token, state, units],
  );
  const goNext = () => {
    const keys = Object.keys(options);
    selectState(keys[(keys.indexOf(state) + 1) % keys.length]);
  };
  return (
    <Modal
      title="Preview UI states"
      subtitle="Example data in the app’s shared UI. No transactions are sent or account data saved."
      close={close}
      stable
      className="state-preview transaction-modal"
    >
      <div className="state-preview-controls">
        <label>
          Flow
          <select
            value={flow}
            onChange={(e) => {
              const next = e.target.value as Flow;
              setFlow(next);
              selectState(Object.keys(states(next))[0]);
            }}
          >
            {Object.entries(flows).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </label>
        <label>
          State
          <select value={state} onChange={(e) => selectState(e.target.value)}>
            {Object.entries(options).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </label>
        <label>
          Asset
          <select
            value={token}
            onChange={(e) => setToken(e.target.value as TokenSymbol)}
          >
            {config.tokens.map(({ symbol }) => (
              <option key={symbol}>{symbol}</option>
            ))}
          </select>
        </label>
        <button className="button secondary" onClick={goNext}>
          Next state <ArrowRight size={15} />
        </button>
      </div>
      <section
        key={`${flow}:${state}:${token}`}
        className="state-preview-scene"
        aria-label="UI state preview"
      >
        <h3>
          {flow === "send" && complete ? "Transfer complete" : flows[flow]}
        </h3>
        {flow === "sync" ? (
          <>
            <TransferSyncStatus
              protocol={fixture}
              retry={() => selectState("head")}
            />
            {state === "error" && (
              <AccountSyncNotice
                error="Example network connection unavailable."
                started={0}
                now={Date.now()}
                hasSavedState
                retry={() => selectState("head")}
              />
            )}
            {state === "empty" && (
              <EmptyState
                title="Your first private transfer"
                description="Send privately or open a transfer from a friend."
                illustration={illustrations.transfer}
              />
            )}
          </>
        ) : flow === "send" && complete ? (
          <TransferSuccess
            receipt={{
              recipient: receiver,
              amount: units,
              token,
              delivery: state === "file" ? "file" : "automatic",
            }}
            text={JSON.stringify(
              {
                kind: "seal-ui-preview",
                message: "Example only. Not a valid transfer.",
              },
              null,
              2,
            )}
            filename="seal-ui-preview.json"
            chainId={config.chainId}
            contacts={contacts}
            onSave={async (address, name) => {
              setContacts([
                {
                  id: "preview",
                  chainId: config.chainId,
                  address,
                  name,
                  createdAt: Date.now(),
                  updatedAt: Date.now(),
                },
              ]);
              setMessage("Example contact saved for this preview.");
            }}
            copy={async (text) => {
              await navigator.clipboard.writeText(text);
              setMessage("Example copied.");
            }}
          />
        ) : flow === "balance" ? (
          <BalanceCard
            {...accountBalanceView({
              connected: true,
              display: ["loading", "failed"].includes(state)
                ? undefined
                : {
                    fetchedAt: Date.now(),
                    confirmation:
                      state === "confirmed"
                        ? { transactionHash: "fixture", partial: false }
                        : undefined,
                    tokens: [
                      {
                        token: selectedToken,
                        balance: state === "empty" ? 0n : units,
                        shares: state === "empty" ? 0n : units,
                        apr: 0.04,
                        feeBPS: 0,
                      },
                    ],
                  },
              synchronized: !["loading", "failed", "saved"].includes(state),
              error: state === "failed" ? "Pool history is incomplete." : "",
              recoveryBlocked: false,
              pricesLoading: false,
              prices: state === "unpriced" ? {} : quotes,
              livePrices: state === "unpriced" ? {} : quotes,
              now: Date.now(),
            })}
            holdingsKey="fixture"
            totalUsd
            assetLabel="Example asset"
          />
        ) : flow === "walletBalance" ? (
          <WalletTokenBalance
            token={selectedToken}
            state={
              state === "failed"
                ? {
                    status: "error",
                    error: `Could not read ${token} in your wallet. Retry the balance check.`,
                  }
                : state === "loading"
                  ? { status: "loading" }
                  : { status: "ready", balance: state === "empty" ? 0n : units }
            }
            retry={() => selectState("loading")}
          />
        ) : flow === "backup" ? (
          <BackupFeedback
            syncing={state === "pending"}
            lastSynced={state === "success" ? Date.now() : undefined}
            error={
              state === "failed"
                ? "The account file couldn’t be saved. Your account remains on this device; try the download again."
                : state === "mismatch"
                  ? "This backup belongs to another SEAL account. Select that account before restoring."
                  : ""
            }
          />
        ) : flow === "receive" ? (
          <ReceiveNote
            address={receiver}
            protocol={receiveProtocol}
            network={config.chainName}
            chainNow={Date.now() / 1000}
            busy={false}
            progress=""
            error=""
            clearError={() => {}}
            copy={async () => setMessage("Example copied.")}
            claim={async () => selectState("success")}
            initialFile={receiveFile}
          />
        ) : flow === "request" ? (
          <PaymentRequestForm
            linkBase="https://example.invalid/"
            config={config}
            recipient={receiver}
            copy={async () => setMessage("Example copied.")}
            initialState={{
              amount,
              token,
              link:
                state === "success"
                  ? "https://example.invalid/#preview-payment-request"
                  : undefined,
            }}
          />
        ) : complete ? (
          <AccountNotification message={successMessage} dismiss={close} />
        ) : (
          <>
            <TransactionReview
              active={state !== "review"}
              summary={`${flows[flow]} · ${amount} ${token} · ${state === "relayer" ? "ZK Intent Service" : "My wallet"}`}
            >
              {flow === "swap" ? (
                <SwapAmountCards
                  network={networkName(config)}
                  source={token}
                  destination={destination}
                  sources={config.tokens.map((t) => t.symbol)}
                  destinations={swapTargets}
                  amount={editedAmount ?? amount}
                  onAmount={setEditedAmount}
                  onSource={setToken}
                  onDestination={setSwapDestination}
                  onReverse={() => {
                    setToken(destination);
                    setSwapDestination(token);
                  }}
                  balance={`1000 ${token}`}
                  onMax={() => setEditedAmount("1000")}
                  output="125"
                  disabled={state !== "review"}
                />
              ) : ["claim", "reclaim", "combine"].includes(flow) ? (
                <BatchControls
                  snapshot={fixtureSnapshot}
                  notes={fixtureNotes}
                  options={batchOptions}
                  onChange={setBatchOptions}
                  operation="settle"
                  disabled={state !== "review"}
                  quote={async () => {
                    throw new Error("Example only");
                  }}
                  allowRefunds={flow === "reclaim"}
                />
              ) : (
                <TransactionAmountInput
                  token={selectedToken}
                  amount={editedAmount ?? amount}
                  change={setEditedAmount}
                  busy={state !== "review"}
                  label={
                    flow === "deposit"
                      ? "You deposit"
                      : flow === "withdraw"
                        ? "You withdraw"
                        : "You send"
                  }
                  maxReady
                  max={() => setEditedAmount("1000")}
                />
              )}
            </TransactionReview>
            {flow === "deposit" ? (
              <DepositProgress
                step={
                  state === "wallet"
                    ? {
                        step: 1,
                        total: 2,
                        kind: "approval",
                        label: "Approve token",
                      }
                    : state === "pending"
                      ? {
                          step: 2,
                          total: 2,
                          kind: "deposit",
                          label: "Confirm shielding",
                        }
                      : undefined
                }
                transactions={
                  state === "pending"
                    ? [
                        {
                          kind: "deposit",
                          status: "pending",
                          hash: `0x${"ab".repeat(32)}`,
                        } as import("../types").SubmittedTransaction,
                      ]
                    : []
                }
                busy={["wallet", "pending"].includes(state)}
                progress="Confirm in your wallet"
                error={failure}
              />
            ) : (
              submission && (
                <>
                  <ProofStatus phase={submission?.phase} proofs={[proof]} />
                  <SubmissionStatus
                    state={submission}
                    progress={
                      state === "wallet"
                        ? "Waiting for the wallet request to open…"
                        : undefined
                    }
                    submit={() => selectState("wallet")}
                    edit={() => selectState("review")}
                  />
                </>
              )
            )}
            {flow !== "deposit" && <ActionError message={failure} />}
            {state === "review" && (
              <button
                className="button primary full-width"
                onClick={() =>
                  selectState(flow === "deposit" ? "wallet" : "proving")
                }
              >
                {flow === "deposit"
                  ? "Preview wallet approval"
                  : "Preview proof generation"}
              </button>
            )}
          </>
        )}
      </section>
      {message && <p role="status">{message}</p>}
    </Modal>
  );
}

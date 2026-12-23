import { en, plural, say, t } from "../../../shared/i18n/core";
import { TransferUpload } from "../components/TransferUpload";
import {
  isAccountAction,
  type AccountAction,
} from "../../../shared/ActionCard";
import { FundsReview } from "../components/FundsReview";
import { FundsEntry, FundsEntryFields } from "../components/FundsEntry";
import { RequestLinkResult } from "../components/RequestLinkResult";
import { CopyButton } from "../components/CopyButton";
import { transferFilename } from "../files";
import type { Config } from "../types";
import { appShell } from "../platform/shell";
import { GitHubLink } from "../components/GitHubLink";
import { XLink } from "../components/XLink";
import { illustrations } from "../../../shared/illustrations";
import { useEffect, useRef, useState } from "react";
import { ArrowRight, Check, Download, Link2, ShieldCheck } from "lucide-react";
import { Modal } from "../components/Modal";
import { TokenBadge } from "../components/TokenBadge";
import { DemoProofStatus } from "./DemoProofStatus";
import { WithdrawDestination } from "../components/WithdrawDestination";
import { DEMO_WALLETS } from "./demo-wallets";
import { shortAddress } from "../components/AddressAvatar";
import { TransactionSuccess } from "../components/TransactionSuccess";
import type { DemoProving } from "./use-demo-proving";
import { demoLabel } from "./markets";
import { ASSETS } from "../assets";
import * as utils from "ethers";
import { DemoFeeSummary, useSandboxDepositFee } from "./DemoFeeSummary";
import type { DemoTokenSymbol as TokenSymbol } from "./demo";
import {
  demoAmount,
  demoLinkUrl,
  demoRequestLink,
  encodeDemoTransfer,
  readDemoTransfer,
  type DemoTransfer,
  type DemoOperation,
  type DemoRequest,
  type DemoSendKind,
  type DemoState,
} from "./demo";
import {
  SealAddressChip,
  addressName,
  sealAddressLabel,
} from "../components/SealAddressChip";
import {
  SendOptions,
  sendKindCopy,
  sendMethod,
} from "../components/SendOptions";
import { orderExpiryFromMinutes } from "../components/OrderExpiryField";
import { LINK_DEFAULT_MINUTES } from "../payment-links";
import {
  demoKnownAddresses,
  demoRecipientProblem,
  sandboxAddress,
} from "./demo-addresses";

/** An action's entries, kept while switching actions. A send's `recipient` is a SEAL address. */
export interface DemoDraft {
  token: TokenSymbol;
  amount: string;
  recipient: string;
  /** How a send goes out; reclaimable when unset. */
  method?: DemoSendKind;
  /** How long a link works, in milliseconds. */
  linkFor?: number;
}
export type PreviewDialogKind =
  | "deposit"
  | "send"
  | "receive"
  | "withdraw"
  | "request"
  | "help"
  | "connect";
export function downloadDemo(text: string, filename: string) {
  const url = URL.createObjectURL(
    new Blob([text], { type: "application/json" }),
  );
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
export function PreviewDialog({
  kind,
  tokens,
  account,
  token: initialToken,
  initialDraft,
  onDraftChange,
  request,
  onClose,
  onOperation,
  proving,
  onAction,
  previousHeight,
  chainId,
  rate,
  startInReview = false,
  transferText,
}: {
  kind: PreviewDialogKind;
  config: Config;
  tokens: TokenSymbol[];
  account: DemoState;
  token: TokenSymbol;
  initialDraft?: DemoDraft;
  onDraftChange?: (draft: DemoDraft) => void;
  request?: DemoRequest;
  /** A transfer opened from a sandbox link: Receive reviews it at once. */
  transferText?: string;
  onClose: () => void;
  onOperation: (operation: DemoOperation) => Promise<boolean>;
  proving: DemoProving;
  onAction: (
    kind: PreviewDialogKind | AccountAction,
    dialog?: HTMLDivElement,
  ) => void;
  previousHeight?: number;
  notify: (message: string) => void;
  chainId: number;
  rate: (symbol: TokenSymbol) => number | undefined;
  /** The amount was chosen elsewhere (Shield, Transfers): open at review. */
  startInReview?: boolean;
}) {
  const [token, setToken] = useState(
    request?.token || initialDraft?.token || initialToken,
  );
  const [amount, setAmount] = useState(
    request?.amount || initialDraft?.amount || "",
  );
  const [recipient, setRecipient] = useState<string>(
    request ? sandboxAddress("Alex") : (initialDraft?.recipient ?? ""),
  );
  /** Reclaimable or direct, for an address; a link when the draft came from the link tab. */
  const [sendKind, setSendKind] = useState<"refundable" | "direct">(
    initialDraft?.method === "direct" ? "direct" : "refundable",
  );
  const linkFor =
    initialDraft?.method === "link" ? initialDraft.linkFor : undefined;
  const method: DemoSendKind =
    linkFor !== undefined ? "link" : sendMethod("address", sendKind, recipient);
  const known = demoKnownAddresses(account.contacts);
  const recipientName = (address: string) =>
    addressName(address, known) ?? say(sealAddressLabel(address));
  // Withdrawals go to a wallet; the demo offers two example wallets.
  const [destination, setDestination] = useState<string>(
    initialDraft?.recipient && initialDraft.recipient.startsWith("0x")
      ? initialDraft.recipient
      : DEMO_WALLETS[0].address,
  );
  useEffect(() => {
    onDraftChange?.({
      token,
      amount,
      recipient,
      method,
      ...(linkFor !== undefined ? { linkFor } : {}),
    });
  }, [token, amount, recipient, method, linkFor, onDraftChange]);
  const withdrawWallet = DEMO_WALLETS.find(
    (wallet) => wallet.address.toLowerCase() === recipient.toLowerCase(),
  ) ?? { address: recipient, label: en("Another address") };
  const [stage, setStage] = useState<
    "edit" | "review" | "proving" | "complete"
  >(
    startInReview &&
      (kind === "deposit" || kind === "withdraw" || kind === "send")
      ? "review"
      : "edit",
  );
  const [error, setError] = useState("");
  const [link, setLink] = useState("");
  const [checkText, setCheckText] = useState(transferText ?? "");
  const [verified, setVerified] = useState<DemoTransfer | undefined>(() => {
    if (!transferText) return undefined;
    try {
      return readDemoTransfer(transferText, account);
    } catch {
      return undefined;
    }
  });
  useEffect(() => {
    if (!transferText) return;
    try {
      readDemoTransfer(transferText, account);
    } catch (error) {
      setError(
        error instanceof Error ? error.message : en("Invalid demo transfer."),
      );
    }
    // Only the link this dialog opened with.
  }, []);
  const sponsoredDeposit = useSandboxDepositFee(
    chainId,
    token,
    kind === "deposit" && proving.method === "relayer"
      ? principalOf()
      : undefined,
  );
  function principalOf() {
    try {
      return demoAmount(amount, token);
    } catch {
      return undefined;
    }
  }
  const submitted = useRef(false);
  const fileRead = useRef(0);
  useEffect(
    () => () => {
      fileRead.current++;
    },
    [],
  );
  const titles = {
    deposit: t("Shield"),
    send: t("Send privately"),
    receive: t("Receive"),
    withdraw: t("Unshield"),
    request: t("Request a payment"),
    help: t("How SEAL works"),
    connect: t("Explore before connecting"),
  };
  const available =
    kind === "deposit" ? account.wallet[token] : account.balances[token];
  let principal: bigint | undefined;
  try {
    principal = demoAmount(amount, token);
  } catch {
    /* Incomplete amount. */
  }
  const fees =
    kind === "receive" && verified ? (
      <DemoFeeSummary
        chainId={chainId}
        action="claim"
        principal={verified.amount}
        token={verified.token}
        apr={rate(verified.token)}
      />
    ) : (
      ["deposit", "send", "withdraw"].includes(kind) && (
        <DemoFeeSummary
          chainId={chainId}
          action={
            kind === "send" ? "transfer" : (kind as "deposit" | "withdraw")
          }
          principal={principal}
          token={token}
          apr={rate(token)}
        />
      )
    );
  function review() {
    setError("");
    try {
      const value = demoAmount(amount, token);
      if (kind !== "request" && value > available)
        throw new Error("Enter an amount within your available demo balance.");
      const problem =
        kind === "send" && method !== "link"
          ? demoRecipientProblem(recipient)
          : undefined;
      if (problem) throw new Error(problem);
      if (kind === "request") setLink(demoRequestLink(token, amount));
      else setStage("review");
    } catch (error) {
      setError(
        error instanceof Error
          ? error.message
          : en("Check the amount and try again."),
      );
    }
  }
  async function confirm(operation: DemoOperation) {
    if (submitted.current) return;
    submitted.current = true;
    setError("");
    const previous = stage;
    setStage("proving");
    try {
      if (await onOperation(operation)) setStage("complete");
      else {
        submitted.current = false;
        setStage(previous);
      }
    } catch (error) {
      submitted.current = false;
      setStage(previous);
      setError(
        error instanceof Error
          ? error.message
          : en("Could not complete this demo."),
      );
    }
  }
  function verify(text: string) {
    fileRead.current++;
    setCheckText(text);
    setVerified(undefined);
    setError("");
    try {
      setVerified(readDemoTransfer(text, account));
    } catch (error) {
      setError(
        error instanceof Error ? error.message : en("Invalid demo transfer."),
      );
    }
  }
  async function readFile(file: File) {
    const version = ++fileRead.current;
    setError("");
    setVerified(undefined);
    if (file.size > 10000) {
      setError(en("Choose a demo transfer smaller than 10 KB."));
      return;
    }
    try {
      const text = await file.text();
      if (version === fileRead.current) verify(text);
    } catch {
      if (version === fileRead.current)
        setError(en("This file could not be read."));
    }
  }
  const incoming = account.transfers.find(
    (transfer) =>
      transfer.direction === "incoming" && transfer.state === "pending",
  );
  return (
    <Modal
      actions={
        isAccountAction(kind)
          ? { value: kind, onChange: onAction, disabled: stage !== "edit" }
          : undefined
      }
      locked={stage === "proving"}
      fitContent={isAccountAction(kind) && stage !== "complete"}
      previousHeight={previousHeight}
      title={titles[kind]}
      subtitle={
        kind === "help" || (kind === "deposit" && stage === "complete")
          ? undefined
          : kind === "connect"
            ? t("Try every step with example assets. No wallet is required.")
            : t("Interactive demo · no real funds move")
      }
      close={onClose}
      compact
      stable
      footer={
        kind === "help" ? (
          <a
            className="button primary"
            href="https://docs.sealpool.app/"
            target="_blank"
            rel="noreferrer"
          >
            {t("Read the documentation")}
          </a>
        ) : undefined
      }
      className={`preview-dialog account-dialog ${kind === "help" ? "help-modal" : ""} ${!["help", "connect"].includes(kind) ? "transaction-modal" : ""} ${kind === "deposit" ? "deposit-modal" : ""} ${stage === "complete" ? "transaction-complete" : ""} ${kind === "request" ? "request-dialog" : ""} ${kind === "receive" ? "receive-action-modal" : ""}`}
    >
      {error && (
        <div className="form-error" role="alert">
          {say(error)}
        </div>
      )}
      {kind === "connect" ? (
        <div className="demo-connect">
          <img src={illustrations.ethereum} width="160" height="160" alt="" />
          <h3>{t("Your private account, at a glance.")}</h3>
          <p>
            {t(
              "Wallet connections and real deposits will open with the testnet release. For now, explore the complete flow with demo assets.",
            )}
          </p>
          <button className="button primary full-width" onClick={onClose}>
            {t("Continue exploring")} <ArrowRight size={17} />
          </button>
        </div>
      ) : kind === "help" ? (
        <div className="help-steps">
          {[
            [
              en("Shield"),
              en(
                "Move funds from a connected wallet into your private SEAL balance.",
              ),
            ],
            [
              en("Earn yield"),
              en(
                "Lending assets earn variable yield through Aave, with no SEAL fee on it. Custody assets aren’t lent; wstETH retains its staking exposure.",
              ),
            ],
            [
              en("Send privately"),
              en(
                "Share the private transfer with your recipient. After 7 days, you can reclaim it if it remains unclaimed.",
              ),
            ],
            [
              en("Unshield"),
              en(
                "Move funds from your private SEAL balance to a public wallet address.",
              ),
            ],
          ].map(([title, text], index) => (
            <div key={title}>
              <span>0{index + 1}</span>
              <div>
                <h3>{say(title)}</h3>
                <p>{say(text)}</p>
              </div>
            </div>
          ))}
          <p className="fine-print">
            {t(
              "This demo uses example balances and transfers. SEAL is not a bank account or an insured deposit.",
            )}
          </p>
        </div>
      ) : stage === "proving" ? (
        <div className="action-review-form">
          <div className="transaction-body">
            <section className="action-fields">
              <DemoProofStatus proving={proving} />
            </section>
            <aside
              className="action-review"
              aria-label={t("Transaction review")}
            >
              {fees}
            </aside>
          </div>
        </div>
      ) : stage === "complete" &&
        (kind === "deposit" || kind === "withdraw") ? (
        <TransactionSuccess
          title={
            kind === "deposit"
              ? t("Demo deposit complete")
              : t("Demo withdrawal complete")
          }
          description={
            kind === "deposit"
              ? t("Added to your private demo balance.")
              : t("Sent from your private demo balance.")
          }
          amountLabel={kind === "deposit" ? t("Deposited") : t("Withdrawn")}
          amount={demoLabel(demoAmount(amount, token), token)}
          proof={proving.proof}
          details={[
            {
              label: t("From"),
              value:
                kind === "deposit"
                  ? t("Example wallet")
                  : t("Private demo balance"),
            },
            {
              label: t("To"),
              value:
                kind === "deposit" ? (
                  t("Private demo balance")
                ) : (
                  <>
                    {say(withdrawWallet.label)}
                    <small>{shortAddress(withdrawWallet.address)}</small>
                  </>
                ),
            },
            {
              label: t("Submitted by"),
              value:
                proving.method === "wallet"
                  ? t("Your wallet")
                  : t("ZK Intent Service"),
            },
          ]}
          close={onClose}
        />
      ) : stage === "complete" ? (
        <div className="demo-success" role="status">
          <span className="success-ring">
            <Check size={30} />
          </span>
          <h3>
            {kind === "receive"
              ? t("Demo transfer claimed")
              : kind === "send"
                ? method === "link"
                  ? t("Demo payment link created")
                  : t("Demo transfer sent")
                : t("Demo withdrawal complete")}
          </h3>
          <p>
            {kind !== "send"
              ? t("Your example account has been updated.")
              : method === "link"
                ? t(
                    "Share the link with the person you’re paying. Cancel it in Transfers to take it back.",
                  )
                : method === "direct"
                  ? t(
                      "Paid directly to {name}. It’s final: nothing to claim.",
                      {
                        name: recipientName(recipient),
                      },
                    )
                  : t(
                      "{name} claims it. If they don’t within 7 days, you can take it back in Transfers.",
                      { name: recipientName(recipient) },
                    )}
          </p>
          {kind === "send" &&
            method === "link" &&
            account.transfers[0]?.kind === "link" && (
              <CopyButton
                text={demoLinkUrl(account.transfers[0])}
                label={t("Copy link")}
                className="button secondary full-width"
              />
            )}
          <DemoProofStatus proving={proving} />
          <button className="button primary full-width" onClick={onClose}>
            {t("Back to account")} <ArrowRight size={17} />
          </button>
          <div className="social-links">
            <XLink />
            {!appShell && <GitHubLink />}
          </div>
        </div>
      ) : kind === "receive" ? (
        <div className="transfer-receive">
          {!verified && (
            <>
              <div className="receive-options">
                <button
                  className="button secondary"
                  onClick={() => onAction("request")}
                >
                  <Link2 size={17} />
                  {t("Request payment")}
                </button>
                <CopyButton
                  text={t("SEAL demo address — not valid for real transfers")}
                  label={t("Copy demo address")}
                />
              </div>
              <p className="fine-print">
                {t(
                  "Share with your friends. Only use SEAL payment addresses for transfers on SEAL. This demo address cannot receive assets.",
                )}
              </p>
              {incoming && (
                <div className="demo-incoming">
                  <TokenBadge symbol={incoming.token} />
                  <div>
                    <strong>
                      {demoLabel(incoming.amount, incoming.token)}
                    </strong>
                    <span>{t("A demo transfer from Sam")}</span>
                  </div>
                  <button
                    className="text-button"
                    onClick={() => verify(encodeDemoTransfer(incoming))}
                  >
                    {t("Open transfer")} <ArrowRight size={15} />
                  </button>
                </div>
              )}
              <TransferUpload
                label={t("Choose demo transfer file")}
                title={t("Drop a demo transfer here")}
                hint={t("or choose a demo .json file")}
                onFile={(file) => void readFile(file)}
                onMultiple={() => {
                  fileRead.current++;
                  setVerified(undefined);
                  setError(en("Drop one demo file at a time."));
                }}
              />
              <label className="form-label" htmlFor="demo-transfer-text">
                {t("Or paste a demo transfer")}
              </label>
              <textarea
                id="demo-transfer-text"
                value={checkText}
                rows={3}
                onChange={(e) => {
                  fileRead.current++;
                  setCheckText(e.target.value);
                  setVerified(undefined);
                  setError("");
                }}
                placeholder={t("Paste the contents of a demo transfer")}
              />
            </>
          )}
          {verified ? (
            <>
              <div className="request-recipient">
                <ShieldCheck size={22} />
                <div>
                  <strong>{demoLabel(verified.amount, verified.token)}</strong>
                  <span>{t("Example transfer addressed to you")}</span>
                </div>
              </div>
              {fees}
              <button
                className="button primary full-width"
                onClick={() =>
                  confirm({ kind: "receive", transferId: verified.id })
                }
              >
                {t("Claim demo transfer")} <ArrowRight size={17} />
              </button>
              <button
                className="text-button"
                onClick={() => setVerified(undefined)}
              >
                {t("Choose another transfer")}
              </button>
            </>
          ) : (
            <button
              className="button primary full-width"
              disabled={!checkText.trim()}
              onClick={() => verify(checkText)}
            >
              {t("Review demo transfer")}
            </button>
          )}
          {incoming && !verified && (
            <button
              className="text-button"
              onClick={() =>
                downloadDemo(
                  encodeDemoTransfer(incoming),
                  transferFilename(
                    incoming.availableAt - 7 * 24 * 60 * 60 * 1000,
                    incoming.token,
                    incoming.amount,
                    ASSETS[incoming.token].decimals,
                  ).replace("seal-transfer-", "seal-demo-transfer-"),
                )
              }
            >
              <Download size={15} />
              {t("Download example transfer")}
            </button>
          )}
        </div>
      ) : stage === "review" ? (
        <FundsReview
          stepped
          symbol={token}
          amount={demoLabel(demoAmount(amount, token), token)}
          details={[
            {
              label: t("From"),
              value:
                kind === "deposit"
                  ? t("Example wallet")
                  : t("Private demo balance"),
            },
            {
              label: t("To"),
              value:
                kind === "send" ? (
                  method === "link" ? (
                    t("Whoever opens the link")
                  ) : (
                    <SealAddressChip
                      address={recipient}
                      name={addressName(recipient, known)}
                    />
                  )
                ) : kind === "withdraw" ? (
                  say(withdrawWallet.label)
                ) : (
                  t("Private demo balance")
                ),
            },
            ...(kind === "send"
              ? [
                  method === "link"
                    ? {
                        label: t("Link works for"),
                        value: plural(
                          Math.max(1, Math.round((linkFor ?? 0) / 3_600_000)),
                          "# hour",
                          "# hours",
                        ),
                      }
                    : {
                        label: t("How it arrives"),
                        value:
                          method === "direct"
                            ? t("Direct · final on arrival")
                            : t(
                                "Reclaimable · yours again after 7 days if unclaimed",
                              ),
                      },
                ]
              : []),
          ]}
          note={
            kind === "deposit"
              ? t(
                  "Your browser previews this deposit with example data. No blockchain transaction is sent.",
                )
              : t(
                  "Next, your browser generates and verifies a hash-based proof with example notes. No blockchain transaction is sent.",
                )
          }
          summary={fees}
          actions={
            <>
              <button
                className="button primary full-width"
                onClick={() =>
                  confirm(
                    kind === "send"
                      ? {
                          kind: "send",
                          token,
                          amount: demoAmount(amount, token),
                          method,
                          ...(method === "link"
                            ? { linkFor }
                            : { address: recipient.trim() }),
                        }
                      : {
                          kind: kind as "deposit" | "withdraw",
                          token,
                          amount: demoAmount(amount, token),
                          ...(kind === "deposit" && sponsoredDeposit
                            ? { fee: sponsoredDeposit.expected }
                            : {}),
                        },
                  )
                }
              >
                {kind === "send"
                  ? t("Confirm demo transfer")
                  : kind === "deposit"
                    ? t("Confirm demo shielding")
                    : t("Confirm demo unshielding")}
                <ArrowRight size={17} />
              </button>
              <button
                className="text-button"
                onClick={startInReview ? onClose : () => setStage("edit")}
              >
                {t("Edit details")}
              </button>
            </>
          }
        />
      ) : (
        <FundsEntry
          className={kind === "request" ? "request-dialog-form" : ""}
          submit={review}
          details={
            <>
              <FundsEntryFields
                symbol={token}
                symbols={tokens}
                network={t("Ethereum · Demo")}
                amount={amount}
                label={
                  kind === "request"
                    ? t("Amount to request")
                    : kind === "deposit"
                      ? t("You shield")
                      : kind === "send"
                        ? t("You send")
                        : t("You unshield")
                }
                amountId="demo-amount"
                dollar={token === "USDC" || token === "USDT"}
                balance={demoLabel(available, token)}
                balanceLabel={
                  kind === "request"
                    ? undefined
                    : kind === "deposit"
                      ? t("Example wallet")
                      : t("Available in demo savings")
                }
                balances={Object.fromEntries(
                  tokens.map((symbol) => [
                    symbol,
                    utils.formatUnits(
                      (kind === "deposit" ? account.wallet : account.balances)[
                        symbol
                      ],
                      ASSETS[symbol].decimals,
                    ),
                  ]),
                )}
                change={(value) => {
                  setAmount(value);
                  setLink("");
                  setError("");
                }}
                select={(symbol) => {
                  setToken(symbol);
                  setLink("");
                  setError("");
                }}
                maximum={
                  kind === "request"
                    ? undefined
                    : () => {
                        setAmount(
                          utils.formatUnits(available, ASSETS[token].decimals),
                        );
                        setError("");
                      }
                }
              />
              {kind === "send" && method === "link" && (
                <p className="fine-print">
                  {t(
                    "Anyone with the link can claim it, so share it only with the person you’re paying.",
                  )}
                </p>
              )}
              {kind === "send" && method !== "link" && (
                <>
                  <label className="form-label" htmlFor="demo-recipient">
                    {t("Recipient")}
                  </label>
                  <input
                    id="demo-recipient"
                    value={recipient}
                    placeholder="SEAL_…"
                    autoComplete="off"
                    spellCheck={false}
                    onChange={(e) => {
                      setRecipient(e.target.value);
                      setError("");
                    }}
                  />
                  <div
                    className="demo-recipient-contacts"
                    role="group"
                    aria-label={t("Contacts")}
                  >
                    {account.contacts.map((contact) => (
                      <button
                        key={contact.address}
                        type="button"
                        className="button secondary small-button"
                        aria-pressed={recipient === contact.address}
                        onClick={() => {
                          setRecipient(contact.address);
                          setError("");
                        }}
                      >
                        {say(contact.name)}
                      </button>
                    ))}
                  </div>
                  {recipient.trim() && !demoRecipientProblem(recipient) && (
                    <SealAddressChip
                      address={recipient.trim()}
                      name={addressName(recipient, known)}
                    />
                  )}
                  <SendOptions
                    mode="address"
                    recipient={recipient.trim()}
                    kind={sendKind}
                    setKind={setSendKind}
                    linkExpiry={orderExpiryFromMinutes(
                      String(LINK_DEFAULT_MINUTES),
                    )}
                    setLinkExpiry={() => {}}
                    symbol={token}
                  />
                </>
              )}
              {kind === "withdraw" && (
                <WithdrawDestination
                  value={destination}
                  onChange={setDestination}
                  options={DEMO_WALLETS}
                  disabled={stage !== "edit"}
                />
              )}
              {kind === "request" && (
                <div className="request-recipient">
                  <Link2 size={21} />
                  <div>
                    <strong>{t("To Alex’s demo account")}</strong>
                    <span>
                      {t("Open the link in another tab to preview sending.")}
                    </span>
                  </div>
                </div>
              )}
            </>
          }
          summary={
            <>
              {fees}
              {kind !== "deposit" && (
                <p className="fine-print">
                  {kind === "send"
                    ? say(
                        method === "direct"
                          ? sendKindCopy.direct.body
                          : sendKindCopy.refundable.body,
                      )
                    : kind === "withdraw"
                      ? t(
                          "In a live withdrawal, the destination and amount are public.",
                        )
                      : t(
                          "Share this demo link to preview sending a payment. No real funds move.",
                        )}
                </p>
              )}
            </>
          }
          actions={
            <>
              {link ? (
                <RequestLinkResult link={link} demo />
              ) : (
                <button
                  className="button primary full-width"
                  type="submit"
                  disabled={!amount.trim()}
                >
                  {kind === "request"
                    ? t("Create demo payment link")
                    : kind === "send"
                      ? t("Review transfer")
                      : kind === "deposit"
                        ? t("Review shielding")
                        : t("Review unshielding")}
                  <ArrowRight size={17} />
                </button>
              )}
            </>
          }
        />
      )}
      {proving.error && stage !== "proving" && stage !== "complete" && (
        <div className="form-error" role="alert">
          {say(proving.error)} {t("Your demo balance is unchanged. Try again.")}
        </div>
      )}
    </Modal>
  );
}

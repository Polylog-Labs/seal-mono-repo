import { useEffect, useState, type ReactNode } from "react";
import {
  SealAddressChip,
  addressName,
  type KnownAddress,
} from "./SealAddressChip";
import type { SendMode } from "./SendOptions";
import {
  Contract,
  formatUnits,
  isAddress,
  parseUnits,
  type Provider,
} from "ethers";
import type { PoolPosition } from "../types";
import type { Config, TokenSymbol, WalletEvents } from "../types";
import { boundedWalletRead } from "../account-access";
import { WalletForkMismatchError } from "../rpc";
import { walletNetworkReader } from "../wallet";
import type { WalletNetworkSwitch } from "../use-wallet-network-switch";
import { networkName } from "../network";
import { roundDepositSuggestion } from "../exit-linkage";
import { normalizeAmountInput } from "../math";
import { parsePaymentAddress } from "../files";
import { formatSwapAmount } from "../swap-amount";
import {
  ShieldMethod,
  shieldDescription,
  shieldVisibility,
} from "./shield/ShieldMethod";
import { FundsEntry, FundsEntryFields } from "./FundsEntry";
import { TokenSelect } from "./TokenSelect";
import { SwapDetail } from "./SwapDetail";
import { ArrowRight, Sprout } from "lucide-react";
import { SealAddressField } from "./SealAddressField";
import { PositionModePicker } from "./PositionModePicker";
import { SubmissionChoice, type SubmissionMethod } from "./SubmissionChoice";
import { RelayerDownNotice } from "./RelayerDownNotice";
import { WithdrawDestination } from "./WithdrawDestination";
import { FundsShortfallNote } from "./FundsFrom";
import {
  freeFunds,
  fundsShortfall,
  inFlightCopy,
  inFlightRemedies,
  shortfallCopy,
  type FundsRemedy,
  type PositionFunds,
} from "../position-funds";
import { en, say, t } from "../../../shared/i18n/core";

export type FundsAction = "deposit" | "withdraw" | "send";
export const fundsActionTitles = {
  deposit: en("Shield"),
  withdraw: en("Unshield"),
  send: en("Send privately"),
};
export function PositionFundsEntry({
  action,
  config,
  position,
  choose,
  amount,
  setAmount,
  withdrawAll,
  recipient,
  setRecipient,
  recentDestinations,
  rememberDestination,
  walletAddress,
  walletProvider,
  walletEvents,
  networkSwitch,
  useLocalWallet,
  unwrap = false,
  setUnwrap,
  payWithEth = false,
  setPayWithEth,
  walletName,
  submissionMethod,
  relayConfigured,
  checkingSponsorship,
  depositRelayUnavailableDetail,
  canSubmit,
  chooseSubmission,
  balance,
  held = 0n,
  assetAmount,
  shareDecimals,
  opened,
  busy,
  open,
  connect,
  review,
  sendMode,
  setSendMode,
  sendOptions,
  depositAddress,
  known = [],
  amountProblem,
  sendFunds,
  funds,
  onActivity,
  onSendNow,
  pick,
}: {
  action: FundsAction;
  config: Config;
  position: PoolPosition;
  /** `byHand`: picked in the position switch, not as the asset changed. */
  choose: (position: PoolPosition, byHand?: boolean) => void;
  amount: string;
  setAmount: (value: string, max?: boolean) => void;
  withdrawAll?: boolean;
  recipient: string;
  setRecipient: (value: string) => void;
  /** Wallets the account withdrew to lately, newest first: `withdraw-destinations.ts`. */
  recentDestinations?: readonly string[];
  /** Keeps a chosen withdrawal wallet with the account. */
  rememberDestination?: (address: string) => void;
  walletAddress?: string;
  /** The connected wallet's own provider. Its balance is read only through it: the app's RPC
   * also syncs the private account and must not see the public wallet beside it. */
  walletProvider?: Pick<
    Provider,
    "getBalance" | "call" | "getNetwork" | "getBlock"
  >;
  walletEvents?: WalletEvents;
  networkSwitch?: WalletNetworkSwitch;
  useLocalWallet?: () => void;
  /** WETH withdrawals: unwrap to ETH in the receiving wallet afterwards. */
  unwrap?: boolean;
  setUnwrap?: (value: boolean) => void;
  /** WETH deposits: pay with the wallet's ETH, wrapped by `SealEth` in the same transaction. */
  payWithEth?: boolean;
  setPayWithEth?: (value: boolean) => void;
  /** The connected wallet's name, shown beside its address. */
  walletName?: string;
  submissionMethod: SubmissionMethod;
  relayConfigured: boolean;
  checkingSponsorship?: boolean;
  depositRelayUnavailableDetail?: string;
  canSubmit: boolean;
  chooseSubmission: (method: SubmissionMethod) => void;
  /** What the position can pay now, in the amount's unit: open orders' notes left out. */
  balance?: bigint;
  /** What open orders hold of the position, in the same unit. */
  held?: bigint;
  assetAmount?: boolean;
  shareDecimals: number;
  opened: boolean;
  busy: boolean;
  open: () => void;
  connect: () => void;
  review: () => void;
  /** Send to an address, or as a payment link. */
  sendMode?: SendMode;
  setSendMode?: (mode: SendMode) => void;
  /** How the money arrives, under the recipient. */
  sendOptions?: ReactNode;
  /** Deposits: the asset's deposit address (`DepositFromExchange`), beside the wallet deposit. */
  depositAddress?: ReactNode;
  /** Contacts and this account's own addresses, by name. */
  known?: readonly KnownAddress[];
  /** A reason the amount can't be sent this way, such as a link's cap. */
  amountProblem?: string;
  /**
   * Sends in the asset: each of its positions' funds (position-funds.ts). A send pays from one,
   * so an amount the chosen one can't cover names the one that can, with a switch to it.
   */
  sendFunds?: readonly PositionFunds[];
  /** The chosen position's funds: what its actions in flight hold, said when the amount needs it. */
  funds?: PositionFunds;
  /** Opens Activity, where a payment waiting for its batch can be sent now. */
  onActivity?: () => void;
  /** Sends a payment waiting for its batch now (its in-flight record's id), from its review. */
  onSendNow?: (id: string) => void;
  /** The position to start from when the asset changes; else the same mode's. */
  pick?: (symbol: TokenSymbol) => PoolPosition | undefined;
}) {
  const positions = config.walletDeployment!.positions;
  const deposit = action === "deposit";
  // A deposit always comes from a wallet: it sends the tokens, or signs for the intent service.
  const needsWallet =
    (deposit || submissionMethod === "wallet") && !walletAddress;
  const sponsored = deposit && submissionMethod === "relayer";
  // ETH deposits go through SealEth from the user's own wallet; the intent service can't send ETH for them.
  const ethOption =
    deposit &&
    !sponsored &&
    position.symbol === "WETH" &&
    Boolean(config.walletDeployment?.eth) &&
    Boolean(setPayWithEth);
  // A position whose token is ETH itself (the hash-based pool) is always paid in ETH.
  const paysEth =
    (ethOption && payWithEth) ||
    (deposit && BigInt(position.underlying) === 0n);
  const inTokens = action !== "send" || assetAmount;
  const decimals = inTokens ? position.decimals : shareDecimals;
  const unit = inTokens ? position.symbol : `${position.symbol} shares`;
  const [funding, setFunding] = useState<{
    key: string;
    balance?: bigint;
    problem?: "network" | "rpc" | "balance";
  }>();
  const key = [
    config.deploymentId,
    walletAddress,
    paysEth ? "eth" : position.underlying,
  ].join(":");
  useEffect(() => {
    if (!deposit || !walletAddress || !walletProvider) return;
    let latest = 0;
    const refresh = async () => {
      const turn = ++latest;
      setFunding(undefined);
      const update = (result: Omit<NonNullable<typeof funding>, "key">) => {
        if (turn === latest) setFunding({ key, ...result });
      };
      try {
        const network = walletNetworkReader(walletProvider, walletEvents);
        if ((await network.chainId()) !== config.chainId) {
          update({ problem: "network" });
          return;
        }
        await network.checkFork(config);
        const read = paysEth
          ? walletProvider.getBalance(walletAddress)
          : (new Contract(
              position.underlying,
              ["function balanceOf(address) view returns(uint256)"],
              walletProvider as Provider,
            ).balanceOf(walletAddress) as Promise<bigint>);
        update({ balance: await boundedWalletRead(read) });
      } catch (error) {
        update({
          problem: error instanceof WalletForkMismatchError ? "rpc" : "balance",
        });
      }
    };
    void refresh();
    walletEvents?.on?.("chainChanged", refresh);
    window.addEventListener("focus", refresh);
    return () => {
      latest = -1;
      walletEvents?.removeListener?.("chainChanged", refresh);
      window.removeEventListener("focus", refresh);
    };
  }, [
    deposit,
    key,
    config,
    walletProvider,
    walletAddress,
    position.underlying,
    paysEth,
    networkSwitch?.pending,
    walletEvents,
  ]);
  const fundingProblem =
    deposit && funding?.key === key ? funding.problem : undefined;
  const wrongNetwork = fundingProblem === "network" || fundingProblem === "rpc";
  const available = deposit
    ? funding?.key === key
      ? funding.balance
      : undefined
    : balance;
  let value = 0n;
  try {
    value = parseUnits(amount, decimals);
  } catch {
    /* An incomplete decimal cannot be submitted. */
  }
  let validAddress = true;
  let addressProblem = "";
  const byLink = action === "send" && sendMode === "link";
  if (action === "send" && !byLink) {
    try {
      parsePaymentAddress(recipient);
    } catch (error) {
      validAddress = false;
      if (recipient.trim()) addressProblem = (error as Error).message;
    }
  } else if (action === "withdraw")
    // No default destination: the person chooses where a public withdrawal goes.
    validAddress = isAddress(recipient.trim());
  const insufficient = available !== undefined && value > available;
  // An amount the other position covers, or the two together: said with the way out. Only when
  // the asset holds the amount; more than it holds is "exceeds the available balance".
  const shortfall =
    insufficient && action === "send" && assetAmount && sendFunds
      ? fundsShortfall(sendFunds, position.id, value)
      : undefined;
  const shortfallNote =
    shortfall && !shortfall.over
      ? shortfallCopy(shortfall, {
          symbol: position.symbol,
          verb: "Send",
          amount: (units) => formatSwapAmount(units, decimals, unit, "down"),
          now: Date.now(),
          cancel: false,
          sendNow: Boolean(onSendNow),
          activity: Boolean(onActivity),
        })
      : insufficient && !deposit && funds && funds.inFlight.assets > 0n
        ? {
            // Withdrawals, and sends counted in shares: what actions in flight hold, in the token.
            lines: inFlightCopy(funds.inFlight, freeFunds(funds), {
              verb: action === "send" ? "Send" : "Withdraw",
              symbol: position.symbol,
              named: (units) =>
                `${formatSwapAmount(units, position.decimals, position.symbol, "down")} ${position.symbol}`,
            }),
            remedies: inFlightRemedies(funds.inFlight, {
              sendNow: Boolean(onSendNow),
              activity: Boolean(onActivity),
            }),
          }
        : undefined;
  const remedy = (way: FundsRemedy) => {
    if (way.kind === "activity") return onActivity?.();
    if (way.kind === "sendNow") return onSendNow?.(way.id);
    if (way.kind !== "use") return;
    const next = positions.find((p) => p.id === way.position);
    if (next) choose(next, true);
    if (way.amount !== undefined) setAmount(formatUnits(way.amount, decimals));
  };
  // Without the unwrap application, unwrapping is a call from the receiving
  // wallet, so it must be this one. With it, any address can receive ETH.
  const unwrapApplication = Boolean(config.walletDeployment?.eth);
  const toOwnWallet =
    unwrapApplication ||
    (!!walletAddress &&
      recipient.trim().toLowerCase() === walletAddress.toLowerCase());
  // Round deposits blend in with others'; an exact amount stands out again at the exit.
  const roundDeposit =
    deposit && !insufficient ? roundDepositSuggestion(value) : undefined;
  const network = networkName(config);
  /** Deposits go to Aave unless the depositor opens this and picks Idle. */
  const [advanced, setAdvanced] = useState(false);
  const [toAddress, setToAddress] = useState(false);
  const symbols = [...new Set(positions.map((p) => p.symbol as TokenSymbol))];
  const select = (symbol: TokenSymbol) => {
    const next =
      pick?.(symbol) ??
      positions.find((p) => p.symbol === symbol && p.mode === position.mode) ??
      positions.find((p) => p.symbol === symbol)!;
    setAmount("");
    choose(next);
  };
  const sourceChoice = action !== "send" && (
    <>
      <p className="fine-print shield-description">
        {shieldDescription(action, toAddress)}
      </p>
      {deposit && depositAddress && (
        <ShieldMethod
          address={toAddress}
          select={setToAddress}
          disabled={busy}
        />
      )}
    </>
  );
  const checking = opened && !needsWallet && checkingSponsorship;
  const submit = () => {
    if (busy || !canSubmit || checking) return;
    if (!opened) open();
    else if (needsWallet) connect();
    else if (
      !wrongNetwork &&
      value > 0n &&
      validAddress &&
      !insufficient &&
      !amountProblem
    )
      review();
  };
  const button = !opened
    ? t("Open account")
    : needsWallet
      ? t("Connect wallet")
      : checking
        ? t("Checking relayer…")
        : action === "send"
          ? byLink
            ? t("Review payment link")
            : t("Review transfer")
          : deposit
            ? t("Review shielding")
            : t("Review unshielding");
  if (deposit && depositAddress && toAddress)
    return (
      <div className="transaction-form deposit-to-address">
        {sourceChoice}
        <div className="transaction-asset-picker">
          <span className="form-label">
            {t("Asset")} <span className="network-badge">{say(network)}</span>
          </span>
          <TokenSelect
            label={t("Select asset")}
            value={position.symbol as TokenSymbol}
            options={symbols}
            network={network}
            onChange={select}
            disabled={busy}
          />
        </div>
        {depositAddress}
        <p className="fine-print">{shieldVisibility("deposit")}</p>
      </div>
    );
  return (
    <FundsEntry
      submit={submit}
      details={
        <>
          {/* The relayer would send it, but didn't answer: said first, as the button at the end
              connects a wallet. */}
          {opened && relayConfigured && needsWallet && <RelayerDownNotice />}
          {sourceChoice}
          <FundsEntryFields
            label={
              deposit
                ? t("Amount to shield")
                : action === "withdraw"
                  ? withdrawAll
                    ? t("Amount before fees")
                    : t("Amount to receive")
                  : assetAmount
                    ? t("Amount to send")
                    : t("Amount in position shares")
            }
            selectLabel={t("Select asset")}
            symbol={position.symbol as TokenSymbol}
            symbols={symbols}
            network={network}
            amount={amount}
            change={(value) => setAmount(normalizeAmountInput(value))}
            dollar={
              deposit &&
              (position.symbol === "USDC" || position.symbol === "USDT")
            }
            balanceLabel={
              deposit
                ? paysEth
                  ? t("Wallet ETH balance")
                  : t("Wallet balance")
                : inTokens
                  ? t("Available balance")
                  : t("Available shares")
            }
            balance={
              available === undefined
                ? undefined
                : formatSwapAmount(available, decimals, unit, "down")
            }
            maximum={
              available !== undefined && available > 0n
                ? () => setAmount(formatUnits(available, decimals), true)
                : undefined
            }
            disabled={busy}
            select={select}
          />
          {deposit &&
            (fundingProblem || useLocalWallet || networkSwitch?.pending) && (
              <div className="fine-print">
                {fundingProblem && (
                  <p role="status">
                    {networkSwitch?.message ??
                      (fundingProblem === "network"
                        ? t("Your funding wallet is on a different network.")
                        : fundingProblem === "rpc"
                          ? t(
                              "Your funding wallet is using a different local fork.",
                            )
                          : t(
                              "The wallet balance is temporarily unavailable.",
                            ))}
                  </p>
                )}
                {networkSwitch && (fundingProblem || networkSwitch.pending) && (
                  <button
                    type="button"
                    className="text-button"
                    disabled={busy || networkSwitch.pending}
                    onClick={networkSwitch.run}
                  >
                    {networkSwitch.label}
                  </button>
                )}{" "}
                {useLocalWallet && (
                  <button
                    type="button"
                    className="text-button"
                    disabled={busy}
                    onClick={useLocalWallet}
                  >
                    {t("Use funded local test wallet")}
                  </button>
                )}
              </div>
            )}
          {deposit && position.mode === "aave" && !advanced ? (
            // Deposits earn by default; Idle stays one click away.
            <div className="deposit-earning">
              <Sprout size={16} aria-hidden="true" />
              <span>
                <strong>{t("Earns yield on Aave")}</strong>
                <small>
                  {t("Your deposit is supplied to Aave and starts earning.")}
                </small>
              </span>
              <button
                type="button"
                className="text-button"
                disabled={busy}
                onClick={() => setAdvanced(true)}
              >
                {t("Advanced")}
              </button>
            </div>
          ) : (
            <PositionModePicker
              label={deposit ? t("Shield into") : t("From position")}
              positions={positions}
              selected={position}
              disabled={busy}
              onChange={(next) => {
                choose(next, true);
                // Back to the earning default: show its summary again.
                if (deposit && next.mode === "aave") setAdvanced(false);
              }}
            />
          )}
          {action === "send" && setSendMode && (
            <div
              className="transfer-mode send-mode"
              role="group"
              aria-label={t("Send to")}
            >
              {(
                [
                  ["address", en("To an address")],
                  ["link", en("As a link")],
                ] as const
              ).map(([mode, text]) => (
                <button
                  type="button"
                  key={mode}
                  aria-pressed={(sendMode ?? "address") === mode}
                  disabled={busy}
                  onClick={() => setSendMode(mode)}
                >
                  {say(text)}
                </button>
              ))}
            </div>
          )}
          {action === "send" && !byLink && (
            <SealAddressField
              config={config}
              value={recipient}
              onChange={setRecipient}
              disabled={busy}
              error={addressProblem}
            />
          )}
          {action === "send" && !byLink && validAddress && recipient && (
            <p className="send-recipient-match">
              <SealAddressChip
                address={recipient}
                name={addressName(recipient, known)}
                size={22}
              />
            </p>
          )}
          {action === "send" && sendOptions}
          {action === "send" && amountProblem && (
            <p className="fine-print" role="status">
              {say(amountProblem)}
            </p>
          )}
          {roundDeposit !== undefined && (
            <p className="fine-print deposit-round" role="note">
              {t(
                "Round amounts blend in with other deposits; an exact one is easier to match to your withdrawal later.",
              )}{" "}
              <button
                type="button"
                className="text-button"
                disabled={busy}
                onClick={() => setAmount(formatUnits(roundDeposit, decimals))}
              >
                {t("Shield {amount} {symbol}", {
                  amount: formatSwapAmount(
                    roundDeposit,
                    decimals,
                    unit,
                    "nearest",
                  ),
                  symbol: position.symbol,
                })}
              </button>
            </p>
          )}
          {action === "withdraw" && (
            <WithdrawDestination
              value={recipient}
              onChange={setRecipient}
              options={
                walletAddress
                  ? [
                      {
                        address: walletAddress,
                        label: walletName ?? t("Connected wallet"),
                      },
                    ]
                  : []
              }
              recent={recentDestinations}
              remember={rememberDestination}
              disabled={busy}
            />
          )}
          {ethOption && (
            <label className="withdraw-unwrap deposit-eth">
              <input
                type="checkbox"
                checked={payWithEth}
                disabled={busy}
                onChange={(event) => setPayWithEth!(event.target.checked)}
              />
              <span>
                <strong>{t("Pay with ETH")}</strong>
                <small>
                  {payWithEth
                    ? t(
                        "Your wallet sends ETH; it’s wrapped to WETH and deposited in the same transaction. No approval.",
                      )
                    : t("Your wallet sends WETH, after approving it once.")}
                </small>
              </span>
            </label>
          )}
          {action === "withdraw" && position.symbol === "WETH" && setUnwrap && (
            <label
              className={`withdraw-unwrap${toOwnWallet ? "" : " is-unavailable"}`}
            >
              <input
                type="checkbox"
                checked={unwrap && toOwnWallet}
                disabled={busy || !toOwnWallet}
                onChange={(event) => setUnwrap(event.target.checked)}
              />
              <span>
                <strong>{t("Receive as ETH")}</strong>
                <small>
                  {unwrapApplication
                    ? t(
                        "Arrives as ETH in the same transaction, sent by SEAL’s ETH contract rather than Aave. An address that can’t take ETH gets WETH.",
                      )
                    : toOwnWallet
                      ? t(
                          "Your wallet unwraps the WETH after the withdrawal: one more transaction.",
                        )
                      : t(
                          "Available when withdrawing to your connected wallet.",
                        )}
                </small>
              </span>
            </label>
          )}
          {shortfallNote?.lines.length ? (
            <FundsShortfallNote
              lines={shortfallNote.lines}
              remedies={shortfallNote.remedies}
              onRemedy={remedy}
              disabled={busy}
            />
          ) : (
            insufficient && (
              <p className="fine-print" role="status">
                {!deposit && held > 0n && value <= (available ?? 0n) + held
                  ? t(
                      "Open orders hold part of this balance until they fill or expire.",
                    )
                  : t("Amount exceeds the available balance.")}
              </p>
            )
          )}
        </>
      }
      summary={
        <>
          <SubmissionChoice
            value={submissionMethod}
            onChange={chooseSubmission}
            relayAvailable={relayConfigured}
            operation={action === "send" ? "transfer" : action}
            deposit={deposit}
            unavailableRelayerDetail={
              depositRelayUnavailableDetail ??
              (deposit && BigInt(position.underlying) === 0n
                ? config.sealPool?.depositAdapter &&
                  config.relayerUrl &&
                  config.relayerSubmissionKey
                  ? t(
                      "Use Wallet for ETH, or select USDC for a sponsored deposit.",
                    )
                  : t("Native ETH deposits use Wallet.")
                : undefined)
            }
            disabled={busy}
            autoDisabled
          />
          <div className="relay-quote">
            <div className="relay-quote-heading">
              <strong>{t("Network costs")}</strong>
              <span className="tag">{say(network)}</span>
            </div>
            <dl className="swap-summary">
              {submissionMethod === "wallet" ? (
                <SwapDetail label={t("Gas")}>
                  {t("Estimated by your wallet")}
                </SwapDetail>
              ) : (
                <SwapDetail label={t("Relay fee")}>
                  {sponsored
                    ? t("Quoted at review, paid in {symbol}", {
                        symbol: position.symbol,
                      })
                    : t("Quoted at review")}
                </SwapDetail>
              )}
              {deposit && (
                <SwapDetail label={t("Token approval")}>
                  {sponsored
                    ? t("Signed permit, no gas")
                    : t("Checked at review")}
                </SwapDetail>
              )}
            </dl>
            <p className="fine-print">
              {sponsored
                ? t(
                    "You sign; the intent service submits the deposit and pays the gas. Its fee comes out of the deposit.",
                  )
                : deposit
                  ? position.mode === "idle"
                    ? t("Your deposit stays idle in your private account.")
                    : t("Your deposit earns variable Aave yield.")
                  : action === "send"
                    ? t(
                        "Public: only that a private payment happened. The amount, asset, sender and recipient stay private.",
                      )
                    : shieldVisibility("withdraw")}
            </p>
            {deposit && (
              <p className="fine-print">{shieldVisibility("deposit")}</p>
            )}
          </div>
        </>
      }
      actions={
        <button
          className="button primary full-width"
          disabled={
            busy ||
            checking ||
            !canSubmit ||
            (opened &&
              !needsWallet &&
              (wrongNetwork ||
                value <= 0n ||
                !validAddress ||
                insufficient ||
                !!amountProblem))
          }
        >
          {button} <ArrowRight size={17} aria-hidden="true" />
        </button>
      }
    />
  );
}

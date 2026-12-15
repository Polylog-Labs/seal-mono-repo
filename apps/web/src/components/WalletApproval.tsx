import { createRoot } from "react-dom/client";
import {
  AbiCoder,
  MaxUint256,
  formatEther,
  formatUnits,
  getAddress,
  toUtf8String,
} from "ethers";
import { TriangleAlert, Wallet } from "lucide-react";
import type { WalletReview } from "../app-wallet";
import type { TokenConfig } from "../types";
import { t } from "../../../shared/i18n/core";
import "./wallet-approval.css";

const asEth = (wei: bigint) => `${formatEther(wei)} ETH`;

/** Decode transfers and allowances only for tokens on the selected network. */
function tokenAction(to: string, data: string, tokens: readonly TokenConfig[]) {
  const token = tokens.find(
    (item) => item.address.toLowerCase() === to.toLowerCase(),
  );
  const method = data.slice(0, 10).toLowerCase();
  if (
    !token ||
    data.length !== 138 ||
    (method !== "0x095ea7b3" && method !== "0xa9059cbb")
  )
    return;
  const [target, amount] = AbiCoder.defaultAbiCoder().decode(
    ["address", "uint256"],
    "0x" + data.slice(10),
  );
  const allowance = method === "0x095ea7b3";
  return {
    allowance,
    unlimited: allowance && amount === MaxUint256,
    target: getAddress(target),
    amount:
      allowance && amount === MaxUint256
        ? t("Unlimited {symbol}", { symbol: token.symbol })
        : `${formatUnits(amount, token.decimals)} ${token.symbol}`,
  };
}

function messageText(value: string) {
  try {
    // Keep the original bytes available even when a message looks like text.
    return JSON.stringify(toUtf8String(value));
  } catch {
    return value;
  }
}

export function WalletApproval({
  review,
  tokens,
  finish,
}: {
  review: WalletReview;
  tokens: readonly TokenConfig[];
  finish: (approve: boolean) => void;
}) {
  const tx = review.kind === "transaction" ? review : undefined;
  const token = tx && tokenAction(tx.to, tx.data, tokens);
  const network = (
    {
      1: "Ethereum",
      8453: "Base",
      11155111: "Sepolia",
      84532: "Base Sepolia",
    } as Record<number, string>
  )[review.chainId];
  return (
    <div className="wallet-approval">
      <div className="wallet-approval-title">
        <Wallet size={22} aria-hidden="true" />
        <h2 id="wallet-approval-title">
          {token?.allowance
            ? t("Review token approval")
            : tx
              ? t("Review transaction")
              : t("Review signature")}
        </h2>
      </div>
      <div className="wallet-approval-body">
        {token && (
          <dl
            className="wallet-limit"
            data-unlimited={token.unlimited || undefined}
          >
            <dt>{token.allowance ? t("Spending limit") : t("Amount")}</dt>
            <dd>
              {token.unlimited && (
                <TriangleAlert size={19} aria-hidden="true" />
              )}
              {token.amount}
            </dd>
          </dl>
        )}
        <p className="wallet-approval-note" id="wallet-approval-note">
          {token?.allowance
            ? t(
                "The spender can move tokens up to this limit. Check the address and amount before approving.",
              )
            : t(
                "Only sign if you requested this action and recognize the details.",
              )}
        </p>
        <dl className="wallet-fields">
          <dt>{t("Network")}</dt>
          <dd translate="no">
            {network
              ? `${network} · ${review.chainId}`
              : String(review.chainId)}
          </dd>
          {token && (
            <>
              <dt>{token.allowance ? t("Spender") : t("To")}</dt>
              <dd className="wallet-address" dir="ltr" translate="no">
                {token.target}
              </dd>
            </>
          )}
          <dt>{t("Wallet")}</dt>
          <dd className="wallet-address" dir="ltr" translate="no">
            {review.address}
          </dd>
          {tx && (
            <>
              <dt>{token || tx.data !== "0x" ? t("Contract") : t("To")}</dt>
              <dd className="wallet-address" dir="ltr" translate="no">
                {tx.to}
              </dd>
              {(!token || tx.value > 0n) && (
                <>
                  <dt>{t("ETH amount")}</dt>
                  <dd translate="no">{asEth(tx.value)}</dd>
                </>
              )}
              <dt>{t("Maximum gas cost")}</dt>
              <dd translate="no">{asEth(tx.maxGasCost)}</dd>
            </>
          )}
        </dl>
        {review.kind === "message" && (
          <pre translate="no">{messageText(review.data)}</pre>
        )}
        {review.kind === "typed" && <pre translate="no">{review.data}</pre>}
        {review.kind !== "typed" && review.data !== "0x" && (
          <details
            onToggle={(event) => {
              if (event.currentTarget.open)
                event.currentTarget.scrollIntoView({ block: "start" });
            }}
          >
            <summary>{t("Raw data")}</summary>
            <pre translate="no">{review.data}</pre>
          </details>
        )}
      </div>
      <div className="wallet-approval-actions">
        <button
          type="button"
          autoFocus
          className="button secondary"
          onClick={() => finish(false)}
        >
          {t("Cancel")}
        </button>
        <button
          type="button"
          className="button primary"
          onClick={() => finish(true)}
        >
          {tx ? t("Sign and send") : t("Sign")}
        </button>
      </div>
    </div>
  );
}

/** Use the browser's modal top layer, including while an action owns the dock.
 * One request at a time. Backgrounding, locking and Escape all decline. */
export function confirmWalletAction(
  review: WalletReview,
  signal: AbortSignal,
  tokens: readonly TokenConfig[],
): Promise<boolean> {
  if (
    signal.aborted ||
    document.hidden ||
    document.querySelector(".wallet-approval-dialog")
  )
    return Promise.resolve(false);
  return new Promise((resolve) => {
    const dialog = document.createElement("dialog");
    dialog.className = "wallet-approval-dialog";
    dialog.setAttribute("aria-labelledby", "wallet-approval-title");
    dialog.setAttribute("aria-describedby", "wallet-approval-note");
    dialog.setAttribute("aria-modal", "true");
    document.body.append(dialog);
    const root = createRoot(dialog, { onUncaughtError: () => finish(false) });
    const cancel = () => finish(false);
    const hide = () => {
      if (document.hidden) cancel();
    };
    function finish(ok: boolean) {
      if (!dialog.isConnected) return;
      signal.removeEventListener("abort", cancel);
      document.removeEventListener("visibilitychange", hide);
      dialog.close();
      dialog.remove();
      resolve(ok && !signal.aborted && !document.hidden);
      queueMicrotask(() => root.unmount());
    }
    signal.addEventListener("abort", cancel);
    document.addEventListener("visibilitychange", hide);
    dialog.addEventListener("cancel", cancel);
    dialog.addEventListener("close", cancel);
    try {
      dialog.showModal();
      root.render(
        <WalletApproval review={review} tokens={tokens} finish={finish} />,
      );
    } catch {
      cancel();
    }
  });
}

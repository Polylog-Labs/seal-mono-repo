import type { ReactNode } from "react";
import { Link2, LoaderCircle } from "lucide-react";
import { Modal } from "./Modal";
import { RelayerDownNotice } from "./RelayerDownNotice";
import { say, t } from "../../../shared/i18n/core";
import "./receive-addresses.css";

/**
 * A payment link someone opened: what it holds, and the one step to claim it.
 * Without an account, the panel says to make one first; the link waits.
 */
export function ClaimLinkPanel({
  amount,
  expired,
  hasAccount,
  accountOpen,
  recoveryNotice,
  busy,
  syncing = false,
  queued = false,
  progress,
  error,
  needsWallet,
  claim,
  createAccount,
  openAccount,
  close,
}: {
  /** "25 USDC", or undefined while it is being valued. */
  amount?: string;
  expired: boolean;
  /** An account is saved on this device. */
  hasAccount: boolean;
  accountOpen: boolean;
  recoveryNotice?: ReactNode;
  busy: boolean;
  /** `busy` only opening or syncing the account: Claim waits for it rather than being blocked. */
  syncing?: boolean;
  /** Claim was pressed during that: it starts by itself when it ends. */
  queued?: boolean;
  progress?: ReactNode;
  error?: string;
  /** No relayer: the claim needs a connected wallet to pay the gas. */
  needsWallet: boolean;
  claim: () => void;
  createAccount: () => void;
  openAccount: () => void;
  close: () => void;
}) {
  return (
    <Modal
      compact
      stable
      title={t("Claim a payment")}
      close={close}
      locked={!!progress}
      className="account-dialog transaction-modal receive-action-modal claim-link-dialog"
    >
      {progress ?? (
        <div className="claim-link">
          <div className="claim-link-amount">
            <small>
              <Link2 size={13} aria-hidden="true" /> {t("Payment link")}
            </small>
            <strong>{amount ?? "…"}</strong>
            <small>{t("Goes to your main balance, privately.")}</small>
          </div>
          {error && (
            <p className="form-error" role="alert">
              {say(error)}
            </p>
          )}
          {expired ? (
            <p role="status">
              {t(
                "This link has expired. Ask the sender to cancel it and send you a new one.",
              )}
            </p>
          ) : accountOpen ? (
            <>
              {recoveryNotice}
              {/* The relayer claims it, but didn't answer: the button below connects a wallet. */}
              {needsWallet && <RelayerDownNotice />}
              <button
                className="button primary full-width"
                disabled={(busy && !syncing) || queued}
                onClick={claim}
              >
                {queued ? (
                  <>
                    <LoaderCircle
                      size={16}
                      className="claim-spin"
                      aria-hidden="true"
                    />{" "}
                    {t("Claiming after your account syncs…")}
                  </>
                ) : needsWallet ? (
                  t("Connect wallet to claim")
                ) : (
                  t("Claim to my balance")
                )}
              </button>
              {(syncing || queued) && (
                <p className="claim-link-wait" role="status">
                  {queued
                    ? t(
                        "Your account is still syncing. The claim starts by itself when it's done: keep SEAL open.",
                      )
                    : t(
                        "Your account is still syncing. Press Claim now and it starts as soon as that's done.",
                      )}
                </p>
              )}
              {busy && !syncing && (
                <p className="claim-link-wait" role="status">
                  {t("Another action is finishing. Claim when it's done.")}
                </p>
              )}
              <p>
                {t("Anyone with this link can claim it, so claim it now.")}{" "}
                {needsWallet
                  ? t("Your wallet pays the network fee.")
                  : t(
                      "The relayer pays the network fee; its fee comes out of the payment.",
                    )}
              </p>
            </>
          ) : hasAccount ? (
            <>
              <button
                className="button primary full-width"
                disabled={busy}
                onClick={openAccount}
              >
                {t("Open my account to claim")}
              </button>
              <p>{t("The link waits here while you unlock your account.")}</p>
            </>
          ) : (
            <>
              <button
                className="button primary full-width"
                disabled={busy}
                onClick={createAccount}
              >
                {t("Create an account to claim")}
              </button>
              <button
                type="button"
                className="text-button"
                disabled={busy}
                onClick={openAccount}
              >
                {t("I already have an account")}
              </button>
              <p>
                {t(
                  "A SEAL account is a private wallet. It takes a password and a minute; then the payment is yours.",
                )}
              </p>
            </>
          )}
        </div>
      )}
    </Modal>
  );
}

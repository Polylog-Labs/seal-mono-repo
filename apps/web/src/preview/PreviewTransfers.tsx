import { dateLocale, en, plural, t } from "../../../shared/i18n/core";
import { ASSETS } from "../assets";
import { transferFilename } from "../files";
import { demoLabel } from "./markets";
import { useContext, useMemo, useState } from "react";
import type { TokenSymbol } from "../types";
import {
  TransfersPage,
  type TransferRow,
} from "../components/transfers/TransfersPage";
import { createPortal } from "react-dom";
import { Modal } from "../components/Modal";
import { ArrowRight, Clock3, Download, Link2 } from "lucide-react";
import { TokenBadge } from "../components/TokenBadge";
import { CopyButton } from "../components/CopyButton";
import { ShareButton } from "../components/ShareButton";
import {
  SealAddressChip,
  addressName,
  sealAddressLabel,
} from "../components/SealAddressChip";
import {
  DEFAULT_SEND_KIND,
  SendOptions,
  sendMethod,
  type SendKind,
  type SendMode,
} from "../components/SendOptions";
import {
  expiryInMinutes,
  orderExpiryFromMinutes,
} from "../components/OrderExpiryField";
import { LINK_DEFAULT_MINUTES, linkCapError } from "../payment-links";
import { contactId } from "../contacts";
import {
  demoLinkUrl,
  encodeDemoTransfer,
  type DemoState,
  type DemoOperation,
  type DemoSendKind,
} from "./demo";
import { downloadDemo, type PreviewDialogKind } from "./PreviewDialog";
import { DemoProofStatus } from "./DemoProofStatus";
import { DemoSubmissionChoice } from "./DemoSubmissionChoice";
import { DemoFeeSummary } from "./DemoFeeSummary";
import { DemoProvingContext } from "./use-demo-proving";
import {
  demoKnownAddresses,
  demoRecipientProblem,
  sandboxAddress,
} from "./demo-addresses";

/** How a sandbox send goes out, chosen on the card as on the live app. */
export interface DemoSendChoice {
  method: DemoSendKind;
  /** How long a link works, in milliseconds. */
  linkFor?: number;
}

export function PreviewTransfers({
  chainId,
  account,
  tokens,
  balances,
  hidden,
  open,
  operate,
  notify,
  onAdvance,
  onSend,
  saveContact,
  initialTab,
  initialAsset,
}: {
  chainId: number;
  account: DemoState;
  tokens: readonly TokenSymbol[];
  /** Private demo balance per asset, in units. */
  balances: Partial<Record<TokenSymbol, number>>;
  hidden: boolean;
  open: (kind: PreviewDialogKind) => void;
  operate: (operation: DemoOperation) => Promise<boolean>;
  notify: (message: string) => void;
  onAdvance: () => void;
  onSend: (
    token: TokenSymbol,
    amount: string,
    recipient: string,
    choice: DemoSendChoice,
  ) => void;
  saveContact: (address: string, name: string) => void;
  initialTab?: "send" | "receive";
  initialAsset?: TokenSymbol;
}) {
  const proving = useContext(DemoProvingContext)!;
  const [operation, setOperation] =
    useState<Extract<DemoOperation, { transferId: string }>>();
  const [started, setStarted] = useState(false);
  const [sendMode, setSendMode] = useState<SendMode>("address");
  const [sendKind, setSendKind] = useState<SendKind>(DEFAULT_SEND_KIND);
  const [linkExpiry, setLinkExpiry] = useState(() =>
    orderExpiryFromMinutes(String(LINK_DEFAULT_MINUTES)),
  );
  const ownAddress = sandboxAddress("You");
  const known = useMemo(
    () => demoKnownAddresses(account.contacts),
    [account.contacts],
  );
  const activeTransfer = account.transfers.find(
    (transfer) => transfer.id === operation?.transferId,
  );
  const review = (next: Extract<DemoOperation, { transferId: string }>) => {
    proving.cancel();
    setStarted(false);
    setOperation(next);
  };
  const closeProof = () => {
    proving.cancel();
    setOperation(undefined);
  };
  async function settle() {
    if (!operation || proving.running) return;
    setStarted(true);
    try {
      if (await operate(operation)) {
        setOperation(undefined);
        notify(
          operation.kind === "receive"
            ? en("Demo transfer claimed")
            : operation.kind === "cancel"
              ? en("Demo link cancelled")
              : en("Demo transfer reclaimed"),
        );
      }
    } catch (error) {
      notify(error instanceof Error ? error.message : en("Demo action failed"));
    }
  }
  const now = Date.now() + account.clockOffset;
  const days = (ms: number) => Math.max(1, Math.ceil(ms / 86_400_000));
  const nameOf = (address: string | undefined) =>
    address ? (addressName(address, known) ?? sealAddressLabel(address)) : "";
  const rows: TransferRow[] = account.transfers.map((transfer) => {
    const due = now >= transfer.availableAt;
    const pending = transfer.state === "pending";
    const incoming = transfer.direction === "incoming";
    const who = nameOf(transfer.address);
    const base = {
      id: transfer.id,
      symbol: transfer.token,
      amount: hidden ? "••••" : demoLabel(transfer.amount, transfer.token),
      direction: transfer.direction,
      address: transfer.address,
    };
    if (transfer.kind === "direct")
      return {
        ...base,
        counterparty: incoming
          ? t("Direct · from {name}", { name: who })
          : t("Direct · {name}", { name: who }),
        status: "final",
      };
    if (transfer.kind === "link")
      return {
        ...base,
        counterparty: t("Payment link · whoever opens it"),
        status:
          transfer.state === "claimed"
            ? "claimed"
            : transfer.state === "cancelled"
              ? "cancelled"
              : due
                ? "expired"
                : "unclaimed",
        detail:
          pending && !due
            ? t("Works until {date}", {
                date: new Date(transfer.availableAt).toLocaleDateString(
                  dateLocale(),
                ),
              })
            : undefined,
        actions: pending && (
          <>
            {!due && (
              <CopyButton
                text={demoLinkUrl(transfer)}
                label={t("Copy link")}
                className="button secondary small-button"
              />
            )}
            <button
              className="button secondary small-button"
              disabled={proving.running}
              onClick={() =>
                review({ kind: "cancel", transferId: transfer.id })
              }
            >
              {due ? t("Reclaim") : t("Cancel link")}
            </button>
          </>
        ),
      };
    return {
      ...base,
      counterparty: incoming
        ? t("Reclaimable · from {name}", { name: who })
        : t("Reclaimable · {name}", { name: who }),
      status: !pending
        ? transfer.state === "claimed"
          ? "claimed"
          : "reclaimed"
        : incoming
          ? "ready"
          : due
            ? "reclaimable"
            : "awaiting",
      detail: !pending
        ? t("Settled in this demo")
        : incoming
          ? due
            ? t("The sender can now reclaim it")
            : plural(
                days(transfer.availableAt - now),
                "Only you can claim it for # more days",
                "Only you can claim it for # more days",
              )
          : due
            ? t("The protected window has ended")
            : plural(
                days(transfer.availableAt - now),
                "Recipient-only for # more days",
                "Recipient-only for # more days",
              ),
      actions: !pending ? undefined : incoming ? (
        <>
          <button
            className="text-button"
            aria-label={t("Download demo transfer file")}
            title={t("Download demo transfer file")}
            onClick={() =>
              downloadDemo(
                encodeDemoTransfer(transfer),
                transferFilename(
                  transfer.availableAt - 7 * 24 * 60 * 60 * 1000,
                  transfer.token,
                  transfer.amount,
                  ASSETS[transfer.token].decimals,
                ).replace("seal-transfer-", "seal-demo-transfer-"),
              )
            }
          >
            <Download size={15} aria-hidden="true" />
          </button>
          <button
            className="button primary"
            disabled={proving.running}
            onClick={() => review({ kind: "receive", transferId: transfer.id })}
          >
            {t("Claim")}
          </button>
        </>
      ) : (
        <button
          className="button secondary"
          disabled={!due || proving.running}
          title={due ? undefined : t("Available once the 7-day window ends")}
          onClick={() => review({ kind: "reclaim", transferId: transfer.id })}
        >
          {t("Reclaim")}
        </button>
      ),
    };
  });
  const recent = [
    ...new Set(
      account.activity
        .filter((entry) => entry.kind === "send" && entry.address)
        .map((entry) => entry.address!),
    ),
  ];
  return (
    <>
      <TransfersPage
        initialTab={initialTab}
        initialAsset={initialAsset}
        tokens={tokens}
        balances={balances}
        balancesLoaded
        hideBalance={hidden}
        recipient={{
          kind: "address",
          placeholder: "SEAL_…",
          validate: demoRecipientProblem,
        }}
        transfers={rows}
        disabled={proving.running}
        demo
        known={known}
        addressBook={{
          contacts: account.contacts.map((contact) => ({
            id: contactId(contact.address, chainId),
            chainId,
            address: contact.address,
            name: contact.name,
            createdAt: 0,
            updatedAt: 0,
          })),
          recent,
          chainId,
          onSave: async (address, name) => saveContact(address, name),
        }}
        sendMode={{ value: sendMode, onChange: setSendMode }}
        sendOptions={(to, symbol) => (
          <SendOptions
            mode={sendMode}
            recipient={to}
            kind={sendKind}
            setKind={setSendKind}
            linkExpiry={linkExpiry}
            setLinkExpiry={setLinkExpiry}
            symbol={symbol}
            disabled={proving.running}
          />
        )}
        submission={<DemoSubmissionChoice proving={proving} />}
        amountProblem={(symbol, value) =>
          sendMode === "link" ? linkCapError(symbol, value) : undefined
        }
        note={
          sendMode === "link"
            ? t(
                "Anyone with the link can claim it. Cancel it any time before then.",
              )
            : t(
                "Public: only that a private payment happened. Amount, asset and both sides stay private.",
              )
        }
        onSend={(token, amount, recipient) =>
          onSend(token, amount, recipient, {
            method: sendMethod(sendMode, sendKind, recipient),
            ...(sendMode === "link"
              ? { linkFor: expiryInMinutes(linkExpiry) * 60_000 }
              : {}),
          })
        }
        receive={
          <>
            <div className="transfer-receive-address">
              <SealAddressChip
                address={ownAddress}
                name={t("Main address")}
                caption={t("Sandbox example address")}
                size={32}
              />
              <CopyButton
                text={ownAddress}
                label={t("Copy my address")}
                className="button secondary small-button"
              />
              <ShareButton
                text={ownAddress}
                label={t("Share")}
                className="button secondary small-button transfer-receive-share"
              />
            </div>
            <div className="transfer-receive-actions">
              <button
                className="button primary"
                onClick={() => open("request")}
              >
                <Link2 size={16} aria-hidden="true" /> {t("Request payment")}
              </button>
              <button
                className="button secondary"
                onClick={() => open("receive")}
              >
                {t("Open a transfer")}{" "}
                <ArrowRight size={16} aria-hidden="true" />
              </button>
            </div>
            <p className="shield-note">
              {t(
                "Share your address to get paid. Payments arrive by themselves; open a transfer only if the sender gave you a link or a file. Sandbox addresses are examples: nobody can pay them real funds.",
              )}
            </p>
          </>
        }
        tools={
          <>
            <span>{t("Demo clock: see the 7-day reclaim.")}</span>
            <button
              className="button secondary"
              disabled={proving.running}
              onClick={onAdvance}
            >
              <Clock3 size={15} aria-hidden="true" /> {t("Simulate 7 days")}
            </button>
          </>
        }
      />
      {activeTransfer &&
        createPortal(
          <Modal
            title={
              operation?.kind === "cancel"
                ? t("Cancel payment link")
                : operation?.kind === "reclaim"
                  ? t("Reclaim private assets")
                  : t("Claim private assets")
            }
            close={closeProof}
            compact
            stable
            className="transaction-modal demo-claim-dialog"
          >
            <div className="action-review-form">
              <div className="transaction-body">
                <section className="action-fields">
                  <div className="review-amount">
                    <TokenBadge symbol={activeTransfer.token} />
                    <strong>
                      {demoLabel(activeTransfer.amount, activeTransfer.token)}
                    </strong>
                  </div>
                  <p className="fine-print">
                    {t(
                      "Review the network cost before generating your private proof. Demo funds are unaffected.",
                    )}
                  </p>
                  {started && <DemoProofStatus proving={proving} />}
                </section>
                <aside
                  className="action-review"
                  aria-label={t("Transaction review")}
                >
                  <DemoFeeSummary
                    chainId={chainId}
                    action={operation?.kind === "receive" ? "claim" : "reclaim"}
                    principal={activeTransfer.amount}
                    token={activeTransfer.token}
                  />
                </aside>
              </div>
              {!proving.running && (
                <div className="action-feedback">
                  <button
                    className="button primary full-width"
                    onClick={() => void settle()}
                  >
                    {operation?.kind === "cancel"
                      ? t("Generate cancel proof")
                      : operation?.kind === "reclaim"
                        ? t("Generate reclaim proof")
                        : t("Generate claim proof")}{" "}
                    <ArrowRight size={17} />
                  </button>
                </div>
              )}
            </div>
          </Modal>,
          document.body,
        )}
    </>
  );
}

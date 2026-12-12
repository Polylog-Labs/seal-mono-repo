import { ASSETS } from "../assets";
import type { TokenSymbol } from "../types";
import { canonicalContactAddress, type Contact } from "../contacts";
import { ContactEditor } from "./Contacts";
import { SealAddressChip } from "./SealAddressChip";
import { TokenBadge } from "./TokenBadge";
import { formatTokenAmount } from "../token-amount";
import { t } from "../../../shared/i18n/core";
export interface TransferSummary {
  recipient: string;
  amount: bigint;
  token: TokenSymbol;
  delivery?: "automatic" | "file";
}
export function TransferReceipt({
  receipt,
  chainId,
  contacts,
  busy,
  onSave,
}: {
  receipt: TransferSummary;
  chainId: number;
  contacts: Contact[];
  busy?: boolean;
  onSave: (address: string, name: string) => Promise<void>;
}) {
  // A stored receipt may name an address this network rejects. Show it as
  // text without offering to save it rather than failing to render.
  let recipient: string | undefined;
  try {
    recipient = canonicalContactAddress(receipt.recipient, chainId);
  } catch {
    recipient = undefined;
  }
  const contact = recipient
    ? contacts.find(
        (contact) => !contact.deletedAt && contact.address === recipient,
      )
    : undefined;
  return (
    <section className="transfer-receipt" aria-label={t("Completed transfer")}>
      <div className="transfer-receipt-amount">
        <TokenBadge symbol={receipt.token} />
        <strong>
          {formatTokenAmount(
            receipt.amount,
            ASSETS[receipt.token].decimals,
            receipt.token,
            "nearest",
          )}{" "}
          {receipt.token}
        </strong>
      </div>
      <span>{t("Sent to")}</span>
      {recipient ? (
        <SealAddressChip address={recipient} name={contact?.name} copy />
      ) : (
        <p className="contact-address">{receipt.recipient}</p>
      )}
      {recipient ? (
        <ContactEditor
          address={receipt.recipient}
          chainId={chainId}
          contacts={contacts}
          disabled={busy}
          onSave={onSave}
        />
      ) : (
        <p className="fine-print">
          {t(
            "This is not a valid SEAL address for this network, so it cannot be saved as a contact.",
          )}
        </p>
      )}
    </section>
  );
}

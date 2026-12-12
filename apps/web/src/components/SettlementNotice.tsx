import { settlementMessage, type TransferRecord } from "../transfer-records";
import { say, t } from "../../../shared/i18n/core";

export function SettlementNotice({ record }: { record: TransferRecord }) {
  if (!record.settlement) return null;
  const explorer = (
    {
      1: "https://etherscan.io",
      11155111: "https://sepolia.etherscan.io",
      8453: "https://basescan.org",
      84532: "https://sepolia.basescan.org",
      42161: "https://arbiscan.io",
    } as Record<number, string>
  )[record.chainId];
  return (
    <section className="received-note" role="status">
      <strong>{say(settlementMessage(record))}</strong>
      <p className="fine-print">
        {t("Saved account record")} ·{" "}
        {explorer ? (
          <a
            href={`${explorer}/tx/${record.settlement.txHash}`}
            target="_blank"
            rel="noreferrer"
          >
            {t("View settlement transaction")}
          </a>
        ) : (
          <span>
            {t("settlement transaction")}{" "}
            <code>{record.settlement.txHash}</code>
          </span>
        )}
      </p>
    </section>
  );
}

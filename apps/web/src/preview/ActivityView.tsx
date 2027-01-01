import { en, say, t } from "../../../shared/i18n/core";
import { illustrations } from "../../../shared/illustrations";
import { ActivityRows } from "../components/AccountSurfaces";
import { EmptyState } from "../components/EmptyState";
import { formatTokenAmount } from "../token-amount";
import { demoFormat, demoLabel } from "./markets";
import type { DemoActivity, DemoContact } from "./demo";
import { demoAddressName } from "./demo-addresses";
const labels = {
  deposit: en("Deposit", "noun"),
  swap: en("Private swap"),
  "margin-open": en("Position opened"),
  "margin-fund": en("Position funded"),
  "margin-reduce": en("Position reduced"),
  "margin-close": en("Position closed"),
  send: en("Private transfer"),
  receive: en("Payment received"),
  reclaim: en("Transfer reclaimed"),
  withdraw: en("Withdrawal"),
};
const methods = {
  refundable: en("Reclaimable"),
  direct: en("Direct"),
  link: en("Payment link"),
};
export function ActivityView({
  activity,
  hidden,
  onDeposit,
  contacts,
}: {
  activity: DemoActivity[];
  hidden: boolean;
  onDeposit: () => void;
  /** Names for the addresses payments went to or came from. */
  contacts: readonly DemoContact[];
}) {
  return (
    <ActivityRows
      empty={
        <EmptyState
          title={t("Your story starts here")}
          description={t(
            "Try a demo deposit, then send or withdraw to see your activity.",
          )}
          illustration={illustrations.transfer}
          action={
            <button className="button primary" onClick={onDeposit}>
              {t("Try a deposit")}
            </button>
          }
        />
      }
      rows={activity.map((item) => {
        const positive = [
          "deposit",
          "receive",
          "reclaim",
          "margin-close",
          "margin-reduce",
        ].includes(item.kind);
        return {
          id: item.id,
          title: labels[item.kind],
          detail: [
            t("Demo"),
            `${item.token}${item.to ? ` → ${item.to}` : ""}`,
            ...(item.method ? [say(methods[item.method])] : []),
            ...(item.address
              ? [say(demoAddressName(item.address, contacts))]
              : []),
          ].join(" · "),
          date: item.time,
          incoming: positive,
          amount: hidden
            ? "••••"
            : item.amount === 0n
              ? "—"
              : `${positive ? "+" : "−"}${item.decimals === undefined ? demoFormat(item.amount, item.token) : formatTokenAmount(item.amount, item.decimals, item.token, "nearest")}`,
          asset:
            item.to && item.received !== undefined
              ? hidden
                ? "••••"
                : `→ ${demoLabel(item.received, item.to)}`
              : item.token,
          status: en("Complete"),
          settled: true,
        };
      })}
    />
  );
}

import { ArrowRight } from "lucide-react";
import { illustrations } from "../../../shared/illustrations";
import { plural, say, t } from "../../../shared/i18n/core";
import { Rich } from "../../../shared/i18n/Rich";
import "./privacy-summary.css";

/**
 * The account's privacy in the pool, its own panel directly above Activity: how many notes its
 * own hide among, how long since its last deposit, and when a withdrawal stops being easy to link
 * to that deposit. Counted from the pool logs the account's sync already read: no extra requests.
 */
export function PrivacySummary({
  notes,
  guidance,
  sinceDeposit,
  onWithdrawalPrivacy,
}: {
  /** Notes in the pool; undefined while the sync hasn't counted them. */
  notes?: number;
  /** One line: when a withdrawal is hard to link to the last deposit. */
  guidance: string;
  /** "44 hours", "3 days", or "No deposits yet". */
  sinceDeposit: string;
  onWithdrawalPrivacy: () => void;
}) {
  return (
    <section
      className="panel privacy-summary"
      aria-labelledby="privacy-summary-title"
      data-testid="privacy-summary"
    >
      <div className="privacy-summary-body">
        <h2 id="privacy-summary-title">
          {notes === undefined ? (
            <>
              <Rich
                text="Hidden among <count>Counting the pool’s notes</count> notes."
                tags={{
                  count: (text) => (
                    <span
                      className="balance-skeleton privacy-summary-skeleton"
                      role="status"
                    >
                      <span className="visually-hidden">{text}</span>
                    </span>
                  ),
                }}
              />
            </>
          ) : (
            plural(
              notes,
              "Hidden among {count} note.",
              "Hidden among {count} notes.",
              { count: notes.toLocaleString() },
            )
          )}
        </h2>
        <p className="privacy-summary-guidance">{say(guidance)}</p>
        <dl className="privacy-summary-stats">
          <div>
            <dt>{t("Since your last deposit")}</dt>
            <dd>{say(sinceDeposit)}</dd>
          </div>
        </dl>
        <button
          type="button"
          className="text-button privacy-summary-link"
          onClick={onWithdrawalPrivacy}
        >
          {t("Withdrawal privacy")} <ArrowRight size={15} aria-hidden="true" />
        </button>
        <img
          className="privacy-summary-art"
          src={illustrations.overview}
          alt=""
          width="96"
          height="96"
          loading="lazy"
        />
      </div>
    </section>
  );
}

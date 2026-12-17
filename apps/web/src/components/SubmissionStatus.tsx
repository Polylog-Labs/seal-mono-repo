import { appShell } from "../platform/shell";
import { IntentProgress } from "./IntentProgress";
import { intentStatusTitle } from "../intent-status";
import type { SubmissionState } from "../submission-control";
import { useEffect, useRef } from "react";
import { ArrowUpRight } from "lucide-react";
import { transactionExplorerUrl } from "../transaction-explorer";
import { SealProgress } from "./SealProgress";
import { NO_TIMEOUT_DEADLINE } from "../intent-timeout";
import { dateLocale, plural, say, t } from "../../../shared/i18n/core";

export function SubmissionStatus({
  state,
  progress,
  submit,
  edit,
  editLabel,
  now = Date.now() / 1000,
  demo = false,
  background = false,
  order = false,
}: {
  state?: SubmissionState;
  /** An order for the order hub: publishing it sends no transaction. */
  order?: boolean;
  progress?: string;
  submit: () => void;
  edit?: () => void;
  editLabel?: string;
  now?: number;
  demo?: boolean;
  background?: boolean;
}) {
  const submitButton = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (state?.phase === "ready") submitButton.current?.focus();
  }, [state?.phase]);
  if (!state) return null;
  const expired = state.expiresAt !== undefined && now >= state.expiresAt;
  const pending = state.phase === "submitting" || state.phase === "confirming";
  const startingIntent =
    state.phase === "submitting" &&
    state.method === "relayer" &&
    !state.intentStatus;
  const minutes = Math.max(0, Math.ceil(((state.expiresAt ?? now) - now) / 60));
  const explorer = transactionExplorerUrl(state.chainId, state.transactionHash);
  return (
    <section
      className={`submission-status${pending ? " is-pending" : ""}${state.phase === "ready" ? " is-ready" : ""}`}
      aria-label={t("Submission status")}
    >
      {pending && (
        <SealProgress
          label={
            state.intentStatus
              ? say(intentStatusTitle(state.intentStatus))
              : state.phase === "confirming"
                ? t("Waiting for confirmation")
                : t("Submitting transaction")
          }
        />
      )}
      <div role="status">
        {pending && (state.intentStatus || startingIntent) ? (
          <IntentProgress
            status={
              state.intentStatus ?? {
                stage: "unknown",
                history: [],
                observedAt: now * 1000,
              }
            }
            submitting={startingIntent}
          />
        ) : (
          <strong className="submission-status-title">
            {state.phase === "ready"
              ? expired
                ? t("Proof terms expired")
                : t("Proof ready · Not submitted")
              : state.phase === "proving"
                ? background
                  ? appShell
                    ? t("Keep SEAL open")
                    : t("Keep this tab open")
                  : t("Stay on this page")
                : state.phase === "submitting"
                  ? order
                    ? t("Publishing order")
                    : state.method === "relayer"
                      ? t("Submitting intent")
                      : t("Confirm in your wallet")
                  : state.transactionHash
                    ? t("Transaction submitted · Waiting for confirmation")
                    : state.relayAccepted
                      ? t("Intent accepted · Waiting for execution")
                      : t("Checking intent status")}
          </strong>
        )}
        {state.phase === "ready" && !!state.conflicts?.length && (
          <div className="intent-race-warning" role="alert">
            <strong>
              {t("Heads up: this action conflicts with a pending action.")}
            </strong>
            <ul>
              {state.conflicts.map((item) => (
                <li key={item.quoteId}>{say(item.label)}</li>
              ))}
            </ul>
            <p>
              {state.method === "relayer" &&
              !state.conflicts.some((item) => item.signed)
                ? t(
                    "Submitting requests replacement of these actions. The intent service cancels an older unsigned intent when it accepts this one.",
                  )
                : t(
                    "These actions use the same funds or account state. If this action confirms first, the earlier actions can no longer execute.",
                  )}{" "}
              {t(
                "An earlier action may still execute first. Submission alone does not confirm cancellation.",
              )}
            </p>
          </div>
        )}
        {state.phase === "ready" && state.expiresAt !== undefined && (
          <p className="proof-validity">
            {state.expiresAt === Number(NO_TIMEOUT_DEADLINE)
              ? t("No execution timeout.")
              : plural(
                  minutes,
                  "Valid until {time} · {minutes} minutes remaining",
                  "Valid until {time} · {minutes} minutes remaining",
                  {
                    time: new Date(state.expiresAt * 1000).toLocaleTimeString(
                      dateLocale(),
                    ),
                    minutes,
                  },
                )}
          </p>
        )}
        {(state.phase === "submitting" || state.phase === "proving") &&
          progress &&
          !state.intentStatus &&
          !startingIntent && <p>{say(progress)}</p>}
        {!state.intentStatus && !startingIntent && (
          <p>
            {state.phase === "proving"
              ? background
                ? appShell
                  ? t(
                      "You can minimize this panel and keep using SEAL while your proof is generated.",
                    )
                  : t(
                      "You can minimize this window and keep browsing SEAL. Proof generation continues until you cancel or close this tab.",
                    )
                : t(
                    "Keep this page open until submission. Closing now cancels proof generation.",
                  )
              : state.phase === "ready"
                ? expired
                  ? t(
                      "Review fresh fees and generate a new proof before submitting.",
                    )
                  : demo
                    ? state.method === "relayer"
                      ? t(
                          "Proof prepared for the demo intent service. Simulate submission to continue. No real funds move.",
                        )
                      : t(
                          "Proof prepared for your demo wallet. Simulate submission to continue. No real funds move.",
                        )
                    : order
                      ? t(
                          "Publishing sends your order to the order hub: no wallet transaction, no gas. Discard it and nothing is published.",
                        )
                      : state.method === "relayer"
                        ? t(
                            "Proof prepared for the selected intent service. Changing the method or fees discards this proof and requires a new one.",
                          )
                        : t(
                            "Proof prepared for your wallet. Changing the method or fees discards this proof and requires a new one.",
                          )
                : demo
                  ? t(
                      "Updating your demo account. No real transaction is sent.",
                    )
                  : state.phase === "submitting"
                    ? order
                      ? t("Sending your order to the order hub…")
                      : state.method === "relayer"
                        ? t("Sending your saved intent to the service…")
                        : t(
                            "Confirm or decline the pending request. Keep this page open; your saved balance changes only after the transaction succeeds.",
                          )
                    : t(
                        "SEAL is checking the blockchain. Your balance updates when the transaction confirms. You can minimize this dialog; your intent is saved.",
                      )}
          </p>
        )}
        {state.phase === "confirming" && state.transactionHash && (
          <p className="submission-transaction">
            <span>{t("Transaction hash")}</span>{" "}
            {explorer ? (
              <a href={explorer} target="_blank" rel="noopener noreferrer">
                <code>{state.transactionHash}</code>
                <ArrowUpRight size={14} aria-hidden="true" />
              </a>
            ) : (
              <code>{state.transactionHash}</code>
            )}
          </p>
        )}
      </div>
      {state.phase === "proving" && edit && (
        <button
          type="button"
          className="button secondary cancel-proof-button"
          onClick={edit}
        >
          {t("Cancel proof generation")}
        </button>
      )}
      {state.phase === "ready" && (
        <div className="submission-ready-actions">
          <button
            ref={submitButton}
            type="button"
            className="button primary full-width"
            disabled={expired}
            onClick={submit}
          >
            {demo
              ? t("Simulate submission")
              : order
                ? t("Publish order")
                : state.method === "relayer"
                  ? state.conflicts?.length
                    ? t("Replace pending action")
                    : t("Submit intent for execution")
                  : t("Submit with wallet")}
          </button>
          {edit && (
            <button type="button" className="text-button" onClick={edit}>
              {expired
                ? t("Review again")
                : editLabel !== undefined
                  ? say(editLabel)
                  : t("Edit details or submission method")}
            </button>
          )}
        </div>
      )}
    </section>
  );
}

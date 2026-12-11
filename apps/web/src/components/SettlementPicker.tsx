import { useEffect, useId, useMemo, useRef, useState } from "react";
import type { BatchTier, BatchWindow } from "@seal-pool/sdk/stark";
import { en, say, t } from "../../../shared/i18n/core";
import {
  slotWindows,
  TIER_NAMES,
  TIER_ORDER,
  windowShort,
  type BatchQuoteView,
  type ChoiceReview,
  type SettlementOffer,
} from "../batch-settlement";
import { batchAdvice } from "../batch-advice";
import { useRelayBatch } from "../relay-batch";

/** How often the open review reads the relayer's queue again. */
export const REVIEW_QUEUE_MS = 12_000;

type Quoted = { view?: BatchQuoteView; failed?: true };

/** What the picked way changes in the review, and why its confirm waits, when it does. */
export interface SettlementShown {
  review?: ChoiceReview;
  /** The slot picked has no fee yet, or none could be had: confirming waits. */
  pending?: string;
}

/**
 * "When it settles", on the review of a batchable action (`SettlementOffer`): Send now, its own
 * transaction, or Batched, a slot in the relayer's queue. Batched picks how long it may wait
 * (1 h, 4 h or 12 h; only 1 h over the pool's current root) and its fee tier under "Cheaper if
 * you can wait" (Standard, Saver, Group), each tier's fee from its own quote at that wait. The
 * relayer's queue is read every 12 s while the review is open, and the way it recommends
 * (`batchAdvice`) is said, and picked until the person picks one themselves.
 */
export function SettlementPicker({
  offer,
  busy,
  onShown,
}: {
  offer: SettlementOffer;
  busy: boolean;
  onShown: (shown: SettlementShown) => void;
}) {
  const name = useId();
  const windows = useMemo(
    () => slotWindows(offer.windows, Boolean(offer.freshRoot)),
    [offer],
  );
  const tiers = useMemo(
    () => TIER_ORDER.filter((tier) => offer.tiers.includes(tier)),
    [offer],
  );
  const [batched, setBatched] = useState(false);
  const touched = useRef(false);
  const [tier, setTier] = useState<BatchTier>(offer.defaultTier);
  const [window, setWindow] = useState<BatchWindow>(windows[0]);
  const [quotes, setQuotes] = useState<Record<string, Quoted>>({});
  const key = (at: BatchTier, wait: BatchWindow) => `${at}:${wait}`;

  // A new offer starts on its defaults.
  useEffect(() => {
    touched.current = false;
    setBatched(false);
    setTier(offer.defaultTier);
    setWindow(windows[0]);
    setQuotes({});
  }, [offer, windows]);

  // Each tier quoted at the wait picked, one after another (the relayer spaces quotes out).
  useEffect(() => {
    let alive = true;
    void (async () => {
      for (const at of tiers) {
        if (!alive) return;
        const quoted: Quoted = await offer
          .quote(at, window)
          .then((view) => ({ view }))
          .catch(() => ({ failed: true as const }));
        if (!alive) return;
        setQuotes((all) => ({ ...all, [key(at, window)]: quoted }));
      }
    })();
    return () => {
      alive = false;
    };
  }, [offer, tiers, window]);

  const state = useRelayBatch(offer.relayer, REVIEW_QUEUE_MS);
  const picked = quotes[key(tier, window)];
  const until =
    offer.until ??
    ((deadline: number) =>
      new Date(deadline * 1000).toLocaleTimeString(undefined, {
        hour: "numeric",
        minute: "2-digit",
      }));
  const advice = batchAdvice({
    state,
    tier,
    window,
    now: Math.floor(Date.now() / 1000),
    directFee: offer.direct.fee,
    saving: picked?.view?.saving,
    until,
  });
  // The recommendation is picked until the person picks a way, and only a batch that saves.
  const recommended =
    advice?.pick === "batch" && (picked?.view?.saving ?? 0) > 0;
  useEffect(() => {
    if (!touched.current && advice) setBatched(recommended);
  }, [advice?.pick, recommended]);

  useEffect(() => {
    if (!batched) {
      offer.onChange(undefined);
      onShown({ review: offer.direct.review });
      return;
    }
    const view = picked?.view;
    offer.onChange(view);
    onShown(
      view
        ? { review: view.review }
        : {
            pending: picked?.failed
              ? en("No fee for this batch: pick another, or send now.")
              : en("Getting fee…"),
          },
    );
    // `onShown` and `offer.onChange` are the review's own: what changes is the way picked.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [batched, picked, offer]);

  const cheapest = tiers
    .map((at) => quotes[key(at, window)]?.view)
    .filter((view): view is BatchQuoteView => (view?.saving ?? 0) > 0)
    .sort((a, b) => b.saving - a.saving)[0]?.tier;
  const pick = (next: boolean) => {
    touched.current = true;
    setBatched(next);
  };
  const view = picked?.view;
  return (
    <fieldset className="review-choice review-settlement">
      <legend>{t("When it settles")}</legend>
      <label className="review-choice-option">
        <input
          type="radio"
          name={name}
          checked={!batched}
          disabled={busy}
          onChange={() => pick(false)}
        />
        <span>
          <strong>{say(offer.now ?? en("Send now"))}</strong>
          <small>
            {say(en`${offer.direct.fee} fee · settles in about a minute`)}
          </small>
        </span>
      </label>
      <label className="review-choice-option">
        <input
          type="radio"
          name={name}
          checked={batched}
          disabled={busy}
          onChange={() => pick(true)}
        />
        <span>
          <strong>{t("Batched")}</strong>
          <small>
            {view
              ? say(
                  en`${view.fee} fee · settles with other actions by ${until(view.deadline)}`,
                )
              : t("Getting fee…")}
          </small>
        </span>
      </label>
      {batched && (
        <div className="review-batch-options">
          <div
            className="review-batch-windows"
            role="radiogroup"
            aria-label={t("How long it may wait")}
          >
            <span className="review-batch-heading">
              {t("How long it may wait")}
            </span>
            <div className="review-batch-segments">
              {windows.map((wait) => (
                <label key={wait} className="review-batch-segment">
                  <input
                    type="radio"
                    name={`${name}-window`}
                    checked={wait === window}
                    disabled={busy}
                    onChange={() => {
                      touched.current = true;
                      setWindow(wait);
                    }}
                  />
                  <span>{say(windowShort(wait))}</span>
                </label>
              ))}
            </div>
            {offer.freshRoot && (
              <small className="review-batch-note">
                {t(
                  "Your newest funds aren’t in a committed root yet, so this can wait an hour at most.",
                )}
              </small>
            )}
          </div>
          <div
            className="review-batch-tiers"
            role="radiogroup"
            aria-label={t("Cheaper if you can wait")}
          >
            <span className="review-batch-heading">
              {t("Cheaper if you can wait")}
            </span>
            {tiers.map((at) => {
              const quoted = quotes[key(at, window)];
              const saves = (quoted?.view?.saving ?? 0) > 0;
              return (
                <label key={at} className="review-batch-tier" data-tier={at}>
                  <input
                    type="radio"
                    name={`${name}-tier`}
                    checked={at === tier}
                    disabled={busy || (quoted?.view !== undefined && !saves)}
                    onChange={() => {
                      touched.current = true;
                      setTier(at);
                    }}
                  />
                  <span>
                    <strong>
                      {say(TIER_NAMES[at].label)}
                      {at === cheapest && (
                        <em className="tag review-batch-cheapest">
                          {t("Cheapest")}
                        </em>
                      )}
                    </strong>
                    <small>{say(TIER_NAMES[at].detail)}</small>
                  </span>
                  <span className="review-batch-fee">
                    {quoted?.view
                      ? saves
                        ? say(
                            en`${quoted.view.fee} · saves ${quoted.view.saving}%`,
                          )
                        : t("No saving now")
                      : quoted?.failed
                        ? t("Unavailable")
                        : t("Getting fee…")}
                  </span>
                </label>
              );
            })}
          </div>
        </div>
      )}
      {advice && (
        <p
          className={`review-batch-advice is-${advice.pick}`}
          role="status"
          data-advice={advice.why}
        >
          <strong>
            {advice.pick === "batch"
              ? t("Recommended: Batched")
              : t("Recommended: {action}", {
                  action: say(offer.now ?? en("Send now")),
                })}
          </strong>{" "}
          {advice.text.map((sentence) => say(sentence)).join(" ")}
        </p>
      )}
    </fieldset>
  );
}

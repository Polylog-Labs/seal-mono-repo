import { useEffect, useId, useMemo, useRef, useState } from "react";
import { Plus, Trash2 } from "lucide-react";
import {
  FRESH_ROOT_BATCH_WINDOW,
  type BatchTier,
  type BatchWindow,
} from "@seal-pool/sdk/stark";
import { en, plural, say, t } from "../../../../shared/i18n/core";
import type { TokenSymbol } from "../../types";
import { TokenBadge } from "../TokenBadge";
import { RecipientAddress, SendAmount, SendHeading } from "./SendFields";
import "./group-send.css";
import {
  batchTerm,
  savingPercent,
  TIER_NAMES,
  TIER_ORDER,
  windowShort,
} from "../../batch-settlement";
import {
  fitMessage,
  GROUP_MAX,
  groupPlan,
  groupRowDone,
  groupTier,
  groupWindows,
  type GroupNote,
  type GroupRowState,
  type GroupSlot,
} from "../../group-send";
import { useRelayBatch, type RelayBatchConfig } from "../../relay-batch";
import { REVIEW_QUEUE_MS } from "../SettlementPicker";
import {
  SealAddressChip,
  addressName,
  type KnownAddress,
} from "../SealAddressChip";

/** A long list can leave the next step scrolled straight past the first payment. */
function revealPayments(panel: HTMLElement | null) {
  if (!panel) return;
  const margin = parseFloat(getComputedStyle(panel).scrollMarginTop);
  if (panel.getBoundingClientRect().top < margin)
    panel.scrollIntoView({ block: "start", behavior: "instant" });
  panel.focus({ preventScroll: true });
}

/** A fee, in the position's shares and as the review says it. */
export interface GroupFee {
  shares: bigint;
  text: string;
}

/** One row as it is sent: its recipient, its amount as entered and in shares. */
export interface GroupRow {
  to: string;
  amount: string;
  shares: bigint;
}

/**
 * What the group's page does: read the free notes, quote, and send each row. A send is a direct
 * payment, its relay fee on top; `send` records the queued slot as one action does.
 */
export interface GroupSendHost {
  symbol: TokenSymbol;
  tiers: readonly BatchTier[];
  windows: readonly BatchWindow[];
  defaultTier: BatchTier;
  /** The deployment whose relayer's queue (`GET /relay/batch`) sets the tier a group starts on. */
  relayer: RelayBatchConfig;
  known: readonly KnownAddress[];
  /** An error for a recipient that can't be paid, or nothing. */
  validate(to: string): string | undefined;
  /** The free notes now, and each amount in shares. Throws to say why the group can't go. */
  prepare(amounts: readonly string[]): Promise<{
    notes: GroupNote[];
    shares: bigint[];
  }>;
  /** One payment's fee on its own transaction. */
  direct(): Promise<GroupFee>;
  /** One slot's fee at `tier` and `window`; `fresh`: it names the pool's current root. */
  quote(
    tier: BatchTier,
    window: BatchWindow,
    fresh: boolean,
  ): Promise<GroupFee>;
  /** Proves and queues one row on its own slot, quoted now; returns its deadline (Unix s). */
  send(
    row: GroupRow,
    slot: GroupSlot,
    tier: BatchTier,
    window: BatchWindow,
  ): Promise<{ deadline: number }>;
  /** Sends one row now, in its own transaction. */
  sendNow(row: GroupRow): Promise<void>;
  /** A deadline as the page says it: "9:40 PM". */
  until(deadline: number): string;
}

/** What a recipient field shows empty: an address's start, the same in every language. */
const ADDRESS_HINT = "SEAL_…";

type Entry = { key: number; to: string; amount: string };
type Prepared = { notes: GroupNote[]; shares: bigint[]; rows: Entry[] };
type Quoted = { fee?: GroupFee; failed?: true };

/**
 * Several direct payments in one batch: up to 16 rows of recipient and amount, each its own
 * slot with its own notes (`groupPlan`), proved and queued one after another. The review says how
 * many fit the free notes, how long they may wait and their tier ("Cheaper if you can wait"),
 * each fee from its own quote; a group of 4 or more starts on a batch of 4 while the queue is
 * quiet (`groupTier`). Each row shows its progress; one that fails doesn't stop the rest, and can
 * be tried again or sent now.
 */
export function GroupSend({
  host,
  start,
  disabled = false,
  close,
}: {
  host: GroupSendHost;
  /** The card's one recipient and amount, as the first row. */
  start?: { to: string; amount: string };
  disabled?: boolean;
  close: () => void;
}) {
  const name = useId();
  const next = useRef(2);
  const [entries, setEntries] = useState<Entry[]>([
    { key: 0, to: start?.to ?? "", amount: start?.amount ?? "" },
    { key: 1, to: "", amount: "" },
  ]);
  const [stage, setStage] = useState<"edit" | "review" | "send">("edit");
  const [prepared, setPrepared] = useState<Prepared>();
  const [problem, setProblem] = useState("");
  const [preparing, setPreparing] = useState(false);

  const change = (key: number, patch: Partial<Entry>) =>
    setEntries((all) =>
      all.map((entry) => (entry.key === key ? { ...entry, ...patch } : entry)),
    );
  const problems = entries.map((entry) =>
    entry.to ? host.validate(entry.to) : undefined,
  );
  const editingDisabled = disabled || preparing;
  const ready =
    !editingDisabled &&
    entries.length >= 2 &&
    entries.every(
      (entry, index) =>
        entry.to && !problems[index] && Number(entry.amount) > 0,
    );

  const review = async () => {
    setProblem("");
    setPreparing(true);
    try {
      const read = await host.prepare(entries.map((entry) => entry.amount));
      setPrepared({ ...read, rows: entries });
      setStage("review");
    } catch (error) {
      setProblem((error as Error).message);
    } finally {
      setPreparing(false);
    }
  };

  if (stage !== "edit" && prepared)
    return (
      <GroupReview
        host={host}
        prepared={prepared}
        name={name}
        sending={stage === "send"}
        disabled={disabled}
        onSend={() => setStage("send")}
        back={() => setStage("edit")}
        done={() => {
          setPrepared(undefined);
          setStage("edit");
          setEntries([
            { key: next.current++, to: "", amount: "" },
            { key: next.current++, to: "", amount: "" },
          ]);
        }}
      />
    );

  return (
    <form
      ref={revealPayments}
      tabIndex={-1}
      className="group-send"
      aria-label={t("Send to several")}
      onSubmit={(event) => {
        event.preventDefault();
        if (ready) void review();
      }}
    >
      <SendHeading title={t("Send to several")}>
        {t(
          "Each payment waits in the same batch, for a lower fee. Up to 16 recipients.",
        )}
      </SendHeading>
      <ol className="group-send-rows">
        {entries.map((entry, index) => (
          <li
            key={entry.key}
            className="group-send-row"
            aria-labelledby={`${name}-recipient-${entry.key}`}
          >
            <div className="transfer-recipient">
              <div className="group-recipient-heading">
                <span id={`${name}-recipient-${entry.key}`}>
                  {say(en`Recipient ${index + 1}`)}
                </span>
                {entries.length > 2 && (
                  <button
                    type="button"
                    className="icon-button"
                    aria-label={say(en`Remove recipient ${index + 1}`)}
                    disabled={editingDisabled}
                    onClick={() =>
                      setEntries((all) =>
                        all.filter((e) => e.key !== entry.key),
                      )
                    }
                  >
                    <Trash2 size={18} aria-hidden="true" />
                  </button>
                )}
              </div>
              <RecipientAddress
                labelledBy={`${name}-recipient-${entry.key}`}
                value={entry.to}
                placeholder={ADDRESS_HINT}
                error={problems[index]}
                known={host.known}
                disabled={editingDisabled}
                onChange={(to) => change(entry.key, { to })}
              />
            </div>
            <SendAmount
              id={`${name}-amount-${entry.key}`}
              label={say(en`Amount ${index + 1}`)}
              value={entry.amount}
              disabled={editingDisabled}
              onChange={(amount) => change(entry.key, { amount })}
            >
              <span className="group-send-token">
                <TokenBadge symbol={host.symbol} small />
                {host.symbol}
              </span>
            </SendAmount>
          </li>
        ))}
      </ol>
      <button
        type="button"
        className="button secondary group-send-add"
        disabled={editingDisabled || entries.length >= GROUP_MAX}
        onClick={() => {
          const entry = { key: next.current++, to: "", amount: "" };
          setEntries((all) => [...all, entry]);
        }}
      >
        <Plus size={18} aria-hidden="true" />
        {entries.length >= GROUP_MAX
          ? t("Up to 16 recipients")
          : t("Add recipient")}
      </button>
      {problem && (
        <p className="transfer-error" role="alert">
          {say(problem)}
        </p>
      )}
      <button
        type="submit"
        className="button primary shield-cta"
        disabled={!ready}
      >
        {preparing
          ? t("Reading your notes…")
          : plural(
              entries.length,
              "Review # payment",
              "Review # payments",
            )}{" "}
        <span aria-hidden="true">→</span>
      </button>
      <button
        type="button"
        className="text-button transfer-several"
        onClick={close}
      >
        {t("Send to one recipient")}
      </button>
    </form>
  );
}

function GroupReview({
  host,
  prepared,
  name,
  sending,
  disabled,
  onSend,
  back,
  done,
}: {
  host: GroupSendHost;
  prepared: Prepared;
  name: string;
  sending: boolean;
  disabled: boolean;
  onSend: () => void;
  back: () => void;
  done: () => void;
}) {
  const { shares, rows } = prepared;
  // Without the one-hour window, only notes in a committed root can use this route.
  const acceptsFresh = host.windows.includes(FRESH_ROOT_BATCH_WINDOW);
  const notes = useMemo(
    () =>
      acceptsFresh
        ? prepared.notes
        : prepared.notes.filter((note) => note.committed),
    [acceptsFresh, prepared.notes],
  );
  const state = useRelayBatch(host.relayer, REVIEW_QUEUE_MS, !sending);
  const tiers = TIER_ORDER.filter((tier) => host.tiers.includes(tier));
  const touched = useRef(false);
  const [tier, setTier] = useState<BatchTier>(() =>
    groupTier({
      count: rows.length,
      state: undefined,
      tiers: host.tiers,
      defaultTier: host.defaultTier,
    }),
  );
  // A group of 4 or more starts on a batch of 4 once the queue shows fewer than 4 waiting.
  useEffect(() => {
    if (!touched.current && state)
      setTier(
        groupTier({
          count: rows.length,
          state,
          tiers: host.tiers,
          defaultTier: host.defaultTier,
        }),
      );
    // The host is the page's, made again each render: what changes is the queue.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state, rows.length]);
  const [window, setWindow] = useState<BatchWindow>(host.windows[0]);
  const [quotes, setQuotes] = useState<Record<string, Quoted>>({});
  const [direct, setDirect] = useState<GroupFee>();
  const key = (at: BatchTier, wait: BatchWindow, fresh: boolean) =>
    `${at}:${wait}:${fresh ? 1 : 0}`;
  const anyFresh = notes.some((note) => !note.committed);

  // The direct fee, then each tier at the wait picked, then the picked tier over the current root.
  useEffect(() => {
    let alive = true;
    const wanted = tiers.map((at): [BatchTier, BatchWindow, boolean] => [
      at,
      window,
      false,
    ]);
    if (anyFresh) wanted.push([tier, FRESH_ROOT_BATCH_WINDOW, true]);
    void (async () => {
      if (!direct) {
        const fee = await host.direct().catch(() => undefined);
        if (!alive) return;
        if (fee) setDirect(fee);
      }
      for (const [at, wait, fresh] of wanted) {
        if (!alive) return;
        if (quotes[key(at, wait, fresh)]?.fee) continue;
        const quoted: Quoted = await host
          .quote(at, wait, fresh)
          .then((fee) => ({ fee }))
          .catch(() => ({ failed: true as const }));
        if (!alive) return;
        setQuotes((all) => ({ ...all, [key(at, wait, fresh)]: quoted }));
      }
    })();
    return () => {
      alive = false;
    };
    // Quoted again only when the tier or wait picked changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tier, window, anyFresh]);

  const slotQuote = quotes[key(tier, window, false)];
  const freshQuote = anyFresh
    ? quotes[key(tier, FRESH_ROOT_BATCH_WINDOW, true)]
    : undefined;
  const slotFee = slotQuote?.fee;
  const freshFee = freshQuote?.fee;
  // Each row's notes hold its amount and the higher of its slot's fees.
  const planningFee =
    slotFee &&
    (anyFresh
      ? freshFee &&
        (freshFee.shares > slotFee.shares ? freshFee.shares : slotFee.shares)
      : slotFee.shares);
  const plan = useMemo(
    () =>
      planningFee === undefined
        ? undefined
        : groupPlan(notes, shares, planningFee),
    [notes, shares, planningFee],
  );
  const windows = plan ? groupWindows(host.windows, plan.slots) : host.windows;
  useEffect(() => {
    if (!windows.includes(window)) setWindow(windows[0]);
  }, [windows, window]);

  const [progress, setProgress] = useState<GroupRowState[]>(() =>
    rows.map(() => ({ state: "waiting" })),
  );
  const mark = (row: number, next: GroupRowState) =>
    setProgress((all) => all.map((at, i) => (i === row ? next : at)));
  const rowOf = (index: number): GroupRow => ({
    to: rows[index].to,
    amount: rows[index].amount,
    shares: shares[index],
  });
  const slotOf = (index: number) =>
    plan?.slots.find((slot) => slot.row === index);
  const sendOne = async (slot: GroupSlot) => {
    mark(slot.row, { state: "sending" });
    try {
      const { deadline } = await host.send(rowOf(slot.row), slot, tier, window);
      mark(slot.row, { state: "queued", deadline });
    } catch (error) {
      mark(slot.row, { state: "failed", error: (error as Error).message });
    }
  };
  const sendAll = async () => {
    if (!plan) return;
    onSend();
    setProgress(
      rows.map((_, index) =>
        plan.unfit.includes(index) ? { state: "unfit" } : { state: "waiting" },
      ),
    );
    // One after another: the relayer waits for more slots before it starts a batch.
    for (const slot of plan.slots) await sendOne(slot);
  };
  const sendNow = async (index: number) => {
    mark(index, { state: "sending" });
    try {
      await host.sendNow(rowOf(index));
      mark(index, { state: "sent" });
    } catch (error) {
      mark(index, { state: "failed", error: (error as Error).message });
    }
  };

  const fit = plan?.slots.length ?? 0;
  const message = plan && fitMessage(fit, rows.length);
  const finished = sending && progress.every(groupRowDone);
  const busy = sending && !finished;
  const queued = progress.filter((row) => row.state === "queued").length;
  const pending =
    slotQuote?.failed || freshQuote?.failed
      ? en("No fee for this batch: pick another tier or wait.")
      : !slotFee || (anyFresh && !freshFee)
        ? en("Getting fee…")
        : undefined;

  return (
    <section
      ref={revealPayments}
      tabIndex={-1}
      className="group-send group-review"
      aria-label={t("Review payments")}
    >
      <div className="shield-card-heading">
        <div>
          <h3>
            {sending
              ? finished
                ? plural(
                    queued,
                    "# payment waiting in a batch",
                    "# payments waiting in a batch",
                  )
                : t("Sending payments")
              : plural(rows.length, "Review # payment", "Review # payments")}
          </h3>
          <p>
            {t(
              "Direct payments: final once they settle, nothing to claim. Each is its own send, with its own notes.",
            )}
          </p>
        </div>
      </div>
      <ol className="group-review-rows">
        {rows.map((row, index) => {
          const at = progress[index];
          const unfit = plan?.unfit.includes(index);
          return (
            <li
              key={row.key}
              className={`group-review-row is-${sending ? at.state : unfit ? "unfit" : "fit"}`}
              data-row={index}
            >
              <SealAddressChip
                address={row.to}
                name={addressName(row.to, host.known)}
                size={30}
              />
              <strong>
                {row.amount} {host.symbol}
              </strong>
              <small className="group-row-status" role="status">
                {sending
                  ? rowStatus(at, host.until)
                  : unfit
                    ? t("Doesn’t fit: needs notes freed first")
                    : plan
                      ? t("Fits")
                      : ""}
              </small>
              {sending && at.state === "failed" && (
                <span className="group-row-actions">
                  <button
                    type="button"
                    className="text-button"
                    disabled={busy || disabled || !slotOf(index)}
                    onClick={() => void sendOne(slotOf(index)!)}
                  >
                    {t("Try again")}
                  </button>
                  <button
                    type="button"
                    className="text-button"
                    disabled={busy || disabled}
                    onClick={() => void sendNow(index)}
                  >
                    {t("Send now")}
                  </button>
                </span>
              )}
            </li>
          );
        })}
      </ol>
      {message && (
        <p className="group-fit" role="note">
          {say(message)}
        </p>
      )}
      {!sending && (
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
                    disabled={disabled}
                    onChange={() => setWindow(wait)}
                  />
                  <span>{say(windowShort(wait))}</span>
                </label>
              ))}
            </div>
            {notes.length < prepared.notes.length && (
              <small className="review-batch-note">
                {t(
                  "This relayer doesn’t offer a one-hour wait. Only notes in a committed root can join this batch.",
                )}
              </small>
            )}
            {windows.length < host.windows.length && (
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
              const quoted = quotes[key(at, window, false)];
              const saving =
                quoted?.fee && direct
                  ? savingPercent(direct.shares, quoted.fee.shares)
                  : undefined;
              return (
                <label key={at} className="review-batch-tier" data-tier={at}>
                  <input
                    type="radio"
                    name={`${name}-tier`}
                    checked={at === tier}
                    disabled={disabled}
                    onChange={() => {
                      touched.current = true;
                      setTier(at);
                    }}
                  />
                  <span>
                    <strong>{say(TIER_NAMES[at].label)}</strong>
                    <small>{say(TIER_NAMES[at].detail)}</small>
                  </span>
                  <span className="review-batch-fee">
                    {quoted?.fee
                      ? saving !== undefined && saving > 0
                        ? say(en`${quoted.fee.text} each · saves ${saving}%`)
                        : say(en`${quoted.fee.text} each`)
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
      {!sending && slotFee && (
        <dl className="group-terms">
          <div>
            <dt>{t("Relay fee")}</dt>
            <dd>{say(en`${slotFee.text} per payment, on top`)}</dd>
          </div>
          <div>
            <dt>{say(batchTerm(window).label)}</dt>
            <dd>{say(batchTerm(window).value)}</dd>
          </div>
        </dl>
      )}
      {!sending ? (
        <>
          {pending && <p className="review-batch-pending">{say(pending)}</p>}
          <button
            type="button"
            className="button primary shield-cta"
            disabled={disabled || Boolean(pending) || fit === 0}
            onClick={() => void sendAll()}
          >
            {plural(fit, "Send # in a batch", "Send # in a batch")}
          </button>
          <button
            type="button"
            className="text-button transfer-several"
            onClick={back}
          >
            {t("Edit payments")}
          </button>
        </>
      ) : (
        finished && (
          <button
            type="button"
            className="button primary shield-cta"
            onClick={done}
          >
            {t("Done")}
          </button>
        )
      )}
    </section>
  );
}

/** What a row's progress says. */
function rowStatus(row: GroupRowState, until: (deadline: number) => string) {
  switch (row.state) {
    case "waiting":
      return t("Waiting its turn");
    case "sending":
      return t("Proving and queuing…");
    case "queued":
      return say(en`Waiting in a batch, by ${until(row.deadline)}`);
    case "sent":
      return t("Sent now");
    case "unfit":
      return t("Not sent: needs notes freed first, after these settle");
    case "failed":
      return say(en`Not sent: ${say(row.error)}`);
  }
}

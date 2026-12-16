import { useEffect, useRef, useState } from "react";
import { ArrowDownToLine, QrCode, Trash2 } from "lucide-react";
import { CloseLabel } from "./CloseLabel";
import { AddressAvatar } from "./AddressAvatar";
import {
  SealAddressChip,
  avatarSeed,
  sealFingerprint,
} from "./SealAddressChip";
import type { PoolPosition } from "../types";
import { AddressQr } from "./AddressQr";
import { CopyButton } from "./CopyButton";
import { formatSwapAmount } from "../swap-amount";
import { removeBlocker } from "../address-wallets";
import type { OwnerView } from "../seal-owners";
import { en, say, t } from "../../../shared/i18n/core";
import "./receive-addresses.css";

/** Balances of one address, as "25 USDC · 0.1 WETH". */
export function ownerSummary(
  owner: Pick<OwnerView, "balances">,
  positions: readonly PoolPosition[],
  hidden = false,
) {
  const parts = Object.entries(owner.balances)
    .filter(([, b]) => b.shares > 0n)
    .map(([id, b]) => {
      const p = positions.find((item) => item.id === id);
      return p
        ? `${formatSwapAmount(b.assets, p.decimals, p.symbol, "down")} ${p.symbol}`
        : "";
    })
    .filter(Boolean);
  if (!parts.length) return en("Empty");
  return hidden ? "••••" : parts.join(" · ");
}

/**
 * The Receive dock's address view: the main address to share, and an address
 * per payer for someone who should not be linked to anyone else.
 */
export function ReceiveAddresses({
  main,
  owners,
  positions,
  hidden,
  busy,
  autoMove,
  autoMoveAvailable,
  moving,
  setAutoMove,
  move,
  archive,
  restore,
  returned = [],
  dismissReturned,
}: {
  main: string;
  owners: readonly OwnerView[];
  positions: readonly PoolPosition[];
  hidden: boolean;
  busy: boolean;
  autoMove: boolean;
  /** Automatic moves need the relayer; without it each move is a button. */
  autoMoveAvailable: boolean;
  moving?: { label: string; display: string };
  setAutoMove: (on: boolean) => void;
  move: (index: number) => void;
  /** Take an empty address off the list; it still syncs and can come back. */
  archive: (index: number) => Promise<void>;
  restore: (index: number) => Promise<void>;
  /** Removed addresses a payment brought back. */
  returned?: readonly { index: number; label: string }[];
  dismissReturned?: (index: number) => void;
}) {
  const [shown, setShown] = useState<number>(0);
  /** The row asking to confirm a removal, and what went wrong if it failed. */
  const [removing, setRemoving] = useState<number>();
  const [removeProblem, setRemoveProblem] = useState("");
  const [saving, setSaving] = useState(false);
  const removedSummary = useRef<HTMLElement>(null);
  const [focusRemoved, setFocusRemoved] = useState(false);
  const listed = owners.filter((o) => !o.archived);
  const removed = owners.filter((o) => o.archived);
  useEffect(() => {
    if (!focusRemoved) return;
    removedSummary.current?.focus();
    setFocusRemoved(false);
  }, [focusRemoved]);
  // A removed address is not offered for sharing.
  const showing = owners.some((o) => o.index === shown && o.archived)
    ? 0
    : shown;
  const current =
    showing === 0 ? main : owners.find((o) => o.index === showing)?.address;
  const currentLabel =
    showing === 0
      ? t("Main address")
      : owners.find((o) => o.index === showing)?.label;
  const run = (action: () => Promise<void>, done?: () => void) => {
    setRemoveProblem("");
    setSaving(true);
    void action()
      .then(() => done?.())
      .catch((error) => setRemoveProblem((error as Error).message))
      .finally(() => setSaving(false));
  };
  // With one address, the share card already identifies it. Keep the
  // picker whenever there are additional or archived addresses.
  let picker;
  if (owners.length > 0 || returned.length > 0) {
    picker = (
      <section
        className="receive-owners"
        aria-labelledby="receive-owners-title"
      >
        <div className="receive-owners-head">
          <h3 id="receive-owners-title">{t("Your addresses")}</h3>
          <p>
            {t(
              "Share your address as often as you like: each payment to it is private.",
            )}
          </p>
        </div>
        {returned.map((item) => (
          <p key={item.index} className="receive-returned" role="status">
            <span>
              {t(
                "A payment arrived at {label}, which you’d removed. It’s back in your list.",
                { label: item.label },
              )}
            </span>
            {dismissReturned && (
              <button
                type="button"
                className="icon-button"
                aria-label={t("Dismiss")}
                onClick={() => dismissReturned(item.index)}
              >
                <CloseLabel size={14} dismiss />
              </button>
            )}
          </p>
        ))}
        <ul>
          <li className={showing === 0 ? "is-shown" : undefined}>
            <AddressAvatar address={avatarSeed(main)} size={30} seal />
            <span className="receive-owner-main">
              <strong>{t("Main address")}</strong>
              <small>
                {t("SEAL {main} · spending, swaps and withdrawals", {
                  main: sealFingerprint(main) ?? "",
                })}
              </small>
            </span>
            <button
              type="button"
              className="icon-button"
              aria-label={t("Show main address")}
              aria-pressed={showing === 0}
              onClick={() => setShown(0)}
            >
              <QrCode size={16} />
            </button>
          </li>
          {listed.map((owner) => {
            const summary = ownerSummary(owner, positions, hidden);
            const holds = summary !== "Empty";
            const confirming = removing === owner.index;
            const blocker = removeBlocker(owner);
            return (
              <li
                key={owner.index}
                className={
                  [
                    showing === owner.index && "is-shown",
                    confirming && "is-confirming",
                  ]
                    .filter(Boolean)
                    .join(" ") || undefined
                }
              >
                {owner.address ? (
                  <AddressAvatar
                    address={avatarSeed(owner.address)}
                    size={30}
                    seal
                  />
                ) : (
                  <span className="receive-owner-icon" aria-hidden="true">
                    {owner.label.slice(0, 1).toUpperCase()}
                  </span>
                )}
                <span className="receive-owner-main">
                  <strong>{owner.label}</strong>
                  <small>
                    {owner.error
                      ? t("Couldn’t sync. It retries on the next refresh.")
                      : t("SEAL {address} · {summary}", {
                          address: sealFingerprint(owner.address) ?? "",
                          summary: say(summary),
                        })}
                  </small>
                </span>
                <span className="receive-owner-actions">
                  {holds && (
                    <button
                      type="button"
                      className="button secondary small-button"
                      disabled={busy || !!moving}
                      onClick={() => move(owner.index)}
                    >
                      <ArrowDownToLine size={14} aria-hidden="true" />{" "}
                      {t("Move to main balance")}
                    </button>
                  )}
                  <button
                    type="button"
                    className="icon-button"
                    aria-label={t("Show {label}", { label: owner.label })}
                    aria-pressed={showing === owner.index}
                    disabled={!owner.address}
                    onClick={() => setShown(owner.index)}
                  >
                    <QrCode size={16} />
                  </button>
                  <button
                    type="button"
                    className="icon-button"
                    aria-label={t("Remove {label}", { label: owner.label })}
                    aria-expanded={confirming}
                    title={t("Remove from list")}
                    disabled={saving}
                    onClick={() => {
                      setRemoveProblem("");
                      setRemoving(confirming ? undefined : owner.index);
                    }}
                  >
                    <Trash2 size={16} />
                  </button>
                </span>
                {confirming && (
                  <div
                    className="receive-owner-confirm"
                    role="group"
                    aria-label={t("Remove {label}", { label: owner.label })}
                  >
                    {blocker ? (
                      <p>{say(blocker)}</p>
                    ) : (
                      <p>
                        {t(
                          "Remove {label} from your list? Payments sent to it still reach your balance, and it comes back if one does. To stop people paying you there, stop sharing it.",
                          { label: owner.label },
                        )}
                      </p>
                    )}
                    {removeProblem && (
                      <p className="form-error" role="alert">
                        {say(removeProblem)}
                      </p>
                    )}
                    <span className="receive-owner-confirm-actions">
                      {!blocker && (
                        <button
                          type="button"
                          className="button secondary small-button"
                          disabled={saving || busy}
                          onClick={() =>
                            run(
                              () => archive(owner.index),
                              () => {
                                setRemoving(undefined);
                                if (shown === owner.index) setShown(0);
                                setFocusRemoved(true);
                              },
                            )
                          }
                        >
                          {t("Remove")}
                        </button>
                      )}
                      <button
                        type="button"
                        className="text-button"
                        onClick={() => {
                          setRemoving(undefined);
                          setRemoveProblem("");
                        }}
                      >
                        {blocker ? t("OK") : t("Cancel")}
                      </button>
                    </span>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
        {removed.length > 0 && (
          <details className="receive-removed">
            <summary ref={removedSummary}>
              {t("Removed ({count})", { count: removed.length })}
            </summary>
            <p>
              {t(
                "SEAL still watches these and brings one back if a payment arrives.",
              )}
            </p>
            <ul aria-label={t("Removed addresses")}>
              {removed.map((owner) => (
                <li key={owner.index}>
                  {owner.address ? (
                    <AddressAvatar
                      address={avatarSeed(owner.address)}
                      size={30}
                      seal
                    />
                  ) : (
                    <span className="receive-owner-icon" aria-hidden="true">
                      {owner.label.slice(0, 1).toUpperCase()}
                    </span>
                  )}
                  <span className="receive-owner-main">
                    <strong>{owner.label}</strong>
                    <small>
                      {t("SEAL {address} · {summary}", {
                        address: sealFingerprint(owner.address) ?? "",
                        summary: say(ownerSummary(owner, positions, hidden)),
                      })}
                    </small>
                  </span>
                  <span className="receive-owner-actions">
                    <button
                      type="button"
                      className="button secondary small-button"
                      aria-label={t("Restore {label}", { label: owner.label })}
                      disabled={saving || busy}
                      onClick={() => run(() => restore(owner.index))}
                    >
                      {t("Restore")}
                    </button>
                  </span>
                </li>
              ))}
            </ul>
            {removing === undefined && removeProblem && (
              <p className="form-error" role="alert">
                {say(removeProblem)}
              </p>
            )}
          </details>
        )}
      </section>
    );
  }
  return (
    <div className="receive-addresses">
      {picker}
      <section className="receive-share" aria-label={t("Share an address")}>
        <div className="receive-share-head">
          {current && (
            <SealAddressChip address={current} name={currentLabel} size={32} />
          )}
          <span>
            {showing === 0
              ? t(
                  "Share it to get paid. Takes reclaimable and direct payments.",
                )
              : t(
                  "Only for this payer. Nothing links it to your other addresses.",
                )}
          </span>
        </div>
        {current && <AddressQr address={current} />}
        <textarea
          className="position-address-value"
          aria-label={t("Your private address")}
          readOnly
          value={current ?? ""}
          rows={2}
        />
        <CopyButton
          text={current ?? ""}
          label={
            showing === 0
              ? t("Copy private address")
              : t("Copy {label}", { label: currentLabel ?? "" })
          }
          className="button primary full-width"
        />
      </section>

      {owners.length > 0 && (
        <label className="receive-auto-move">
          <input
            type="checkbox"
            checked={autoMove}
            disabled={busy}
            onChange={(event) => setAutoMove(event.target.checked)}
          />
          <span>
            <strong>{t("Move arrivals to my main balance")}</strong>
            <small>
              {autoMoveAvailable
                ? t(
                    "After a random wait of 2 to 20 minutes while SEAL is open, so the money is ready to spend. It links nothing publicly.",
                  )
                : t(
                    "Needs the relayer, which isn’t available now. Use Move to main balance instead.",
                  )}
            </small>
          </span>
        </label>
      )}
      {moving && (
        <p className="receive-moving" role="status">
          {t("Moving {display} from {label} to your main balance…", {
            display: moving.display,
            label: moving.label,
          })}
        </p>
      )}
    </div>
  );
}

import { popupType } from "../../../shared/apple-webkit";
import { useEffect, useId, useRef, useState } from "react";
import { isAddress } from "ethers";
import { Check, ChevronDown, Plus } from "lucide-react";
import { AddressAvatar, shortAddress } from "./AddressAvatar";
import { say, t } from "../../../shared/i18n/core";
import "./withdraw-destination.css";

export interface Destination {
  address: string;
  /** What the address is: a wallet's name, or "Recently used". */
  label: string;
}

/** Choose the wallet a withdrawal goes to. Each is shown with its avatar. */
export function WithdrawDestination({
  value,
  onChange,
  options,
  recent = [],
  remember,
  disabled = false,
  label = t("To"),
}: {
  value: string;
  onChange: (address: string) => void;
  options: readonly Destination[];
  /** Addresses the account withdrew to lately, newest first: `withdraw-destinations.ts`. */
  recent?: readonly string[];
  /** Keeps a chosen address with the account, to offer it first next time. */
  remember?: (address: string) => void;
  disabled?: boolean;
  label?: string;
}) {
  const id = useId();
  const root = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [custom, setCustom] = useState(false);
  const [draft, setDraft] = useState("");
  const known = [
    ...options,
    ...recent
      .filter(
        (address) =>
          !options.some(
            (option) => option.address.toLowerCase() === address.toLowerCase(),
          ),
      )
      .map((address) => ({ address, label: t("Recently used") })),
  ];
  const selected = known.find(
    (option) => option.address.toLowerCase() === value.toLowerCase(),
  );
  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) {
        setOpen(false);
        setCustom(false);
      }
    };
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [open]);
  const valid = isAddress(draft.trim());
  function choose(address: string) {
    onChange(address);
    remember?.(address);
    setOpen(false);
    setCustom(false);
    setDraft("");
  }
  return (
    <div className="withdraw-destination" ref={root}>
      <span className="withdraw-destination-label" id={`${id}-label`}>
        {label}
      </span>
      <button
        type="button"
        className="withdraw-destination-trigger"
        aria-haspopup={popupType("listbox")}
        aria-expanded={open}
        aria-labelledby={`${id}-label ${id}-value`}
        disabled={disabled}
        onClick={() => setOpen(!open)}
      >
        {value ? (
          <>
            <AddressAvatar address={value} wallet />
            <span className="withdraw-destination-value" id={`${id}-value`}>
              <strong>
                {selected ? say(selected.label) : t("Wallet address")}
              </strong>
              <small>{shortAddress(value)}</small>
            </span>
          </>
        ) : (
          <span className="withdraw-destination-value" id={`${id}-value`}>
            <strong>{t("Choose a wallet")}</strong>
          </span>
        )}
        <ChevronDown size={16} aria-hidden="true" />
      </button>
      {open && (
        <div className="withdraw-destination-menu">
          <div role="listbox" aria-label={t("Choose a wallet")}>
            {known.map((option) => (
              <button
                type="button"
                role="option"
                key={option.address}
                aria-selected={
                  option.address.toLowerCase() === value.toLowerCase()
                }
                onClick={() => choose(option.address)}
              >
                <AddressAvatar address={option.address} wallet />
                <span className="withdraw-destination-value">
                  <strong>{say(option.label)}</strong>
                  <small>{shortAddress(option.address)}</small>
                </span>
                {option.address.toLowerCase() === value.toLowerCase() && (
                  <Check size={15} aria-hidden="true" />
                )}
              </button>
            ))}
          </div>
          {custom ? (
            // Not a form: this sits inside the withdraw form, and a nested form's submit never
            // reaches React. Enter and "Use" choose the address here instead.
            <div className="withdraw-destination-custom">
              {valid ? (
                <AddressAvatar address={draft.trim()} wallet />
              ) : (
                <span className="address-avatar-empty" aria-hidden="true" />
              )}
              <input
                autoFocus
                className="input"
                aria-label={t("Wallet address")}
                placeholder="0x…"
                spellCheck={false}
                autoComplete="off"
                value={draft}
                onChange={(event) => setDraft(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key !== "Enter") return;
                  event.preventDefault();
                  if (valid) choose(draft.trim());
                }}
              />
              <button
                type="button"
                className="text-button"
                disabled={!valid}
                onClick={() => choose(draft.trim())}
              >
                {t("Use")}
              </button>
            </div>
          ) : (
            <button
              type="button"
              className="withdraw-destination-add"
              onClick={() => setCustom(true)}
            >
              <Plus size={15} aria-hidden="true" /> {t("Another address")}
            </button>
          )}
          {custom && draft.trim() && !valid && (
            <p className="withdraw-destination-error" role="alert">
              {t("Enter a full 0x wallet address.")}
            </p>
          )}
        </div>
      )}
    </div>
  );
}

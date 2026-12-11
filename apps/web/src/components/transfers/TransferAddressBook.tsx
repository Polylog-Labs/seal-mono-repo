import { lazy, Suspense, useId, useState } from "react";
import { Camera, Plus } from "lucide-react";
import {
  canonicalContactAddress,
  contactAddressProblem,
  type Contact,
} from "../../contacts";
import { pasteText } from "../../clipboard";
import { scanAddress } from "../../address-link";
import { ContactEditor } from "../Contacts";
import { CopyButton } from "../CopyButton";
import { SealAddressChip } from "../SealAddressChip";
import { en, say, t } from "../../../../shared/i18n/core";

/** The camera scanner, loaded only when someone opens it (it brings the QR decoder). */
const AddressScanner = lazy(() => import("../AddressScanner"));

export interface TransferAddressBookData {
  contacts: Contact[];
  recent: readonly string[];
  chainId: number;
  onSave: (address: string, name: string) => Promise<void>;
}

export function TransferAddressBook({
  contacts,
  recent,
  chainId,
  onSave,
  onSelect,
  disabled,
}: TransferAddressBookData & {
  onSelect: (address: string) => void;
  disabled: boolean;
}) {
  const [adding, setAdding] = useState(false);
  const live = contacts.filter((contact) => !contact.deletedAt);
  const names = new Map(live.map(({ address, name }) => [address, name]));
  const addresses = [
    ...new Set([
      ...recent,
      ...live
        .slice()
        .sort((a, b) => a.name.localeCompare(b.name))
        .map(({ address }) => address),
    ]),
  ];
  return (
    <section
      className="panel shield-panel transfer-address-book"
      aria-label={t("Address book")}
    >
      <header className="shield-panel-head">
        <h3>{t("Address book")}</h3>
        {!adding && (
          <button
            type="button"
            className="text-button transfer-address-book-add-button"
            disabled={disabled}
            onClick={() => setAdding(true)}
          >
            <Plus size={14} aria-hidden="true" /> {t("Add contact")}
          </button>
        )}
      </header>
      {adding && (
        <NewContactForm
          chainId={chainId}
          disabled={disabled}
          onSave={onSave}
          close={() => setAdding(false)}
        />
      )}
      {addresses.length ? (
        // One grid for the whole list (each row a subgrid), so Copy address and the contact
        // button line up in every row; editing a name opens on its own line under the address.
        <ul className="transfer-address-book-list">
          {addresses.map((address) => (
            <li key={address} className="transfer-address-book-row">
              <button
                type="button"
                className="transfer-address-book-recipient"
                disabled={disabled}
                onClick={() => onSelect(address)}
              >
                <SealAddressChip address={address} name={names.get(address)} />
              </button>
              <CopyButton
                text={address}
                label={t("Copy address")}
                className="text-button"
              />
              <ContactEditor
                address={address}
                chainId={chainId}
                contacts={contacts}
                disabled={disabled}
                onSave={onSave}
                compact
              />
            </li>
          ))}
        </ul>
      ) : (
        !adding && (
          <p className="shield-empty">
            {t("People you pay, and contacts you add, appear here.")}
          </p>
        )
      )}
    </section>
  );
}

/**
 * A new contact by address, at the top of the list: the same address rules and message as the
 * send card's recipient, and its Paste and QR scan. Saving an address already in the book renames
 * that contact.
 */
function NewContactForm({
  chainId,
  disabled,
  onSave,
  close,
}: {
  chainId: number;
  disabled: boolean;
  onSave: (address: string, name: string) => Promise<void>;
  close: () => void;
}) {
  const id = useId();
  const [address, setAddress] = useState("");
  const [name, setName] = useState("");
  /** A save's or the clipboard's problem; the address's own shows as soon as one is entered. */
  const [problem, setProblem] = useState("");
  const [saving, setSaving] = useState(false);
  const [scanning, setScanning] = useState(false);
  const addressError = address
    ? contactAddressProblem(address, chainId)
    : undefined;
  const shown = problem || addressError;
  /** A pasted or scanned address: links and QR text become the bare address. */
  const take = (text: string) => {
    setProblem("");
    try {
      setAddress(scanAddress(text));
    } catch {
      setAddress(text.trim());
    }
  };
  return (
    <form
      className="transfer-address-book-new"
      aria-label={t("New contact")}
      onSubmit={(event) => {
        event.preventDefault();
        setProblem("");
        if (!address || addressError || !name.trim()) return;
        setSaving(true);
        void onSave(canonicalContactAddress(address, chainId), name.trim())
          .then(close)
          .catch((error) =>
            setProblem(
              error instanceof Error
                ? error.message
                : en("Contact could not be saved."),
            ),
          )
          .finally(() => setSaving(false));
      }}
    >
      <label className="form-label" htmlFor={`${id}-address`}>
        {t("SEAL address")}
      </label>
      <div className="transfer-recipient-entry">
        <input
          id={`${id}-address`}
          value={address}
          placeholder="seal…"
          spellCheck={false}
          autoComplete="off"
          autoFocus
          disabled={disabled || saving}
          aria-invalid={Boolean(shown)}
          aria-describedby={shown ? `${id}-error` : undefined}
          onPaste={(event) => {
            event.preventDefault();
            take(event.clipboardData.getData("text/plain"));
          }}
          onChange={(event) => {
            setProblem("");
            setAddress(event.target.value.trim());
          }}
        />
        <button
          type="button"
          className="button secondary"
          disabled={disabled || saving}
          onClick={() =>
            void pasteText()
              .then(take)
              .catch((error) => setProblem((error as Error).message))
          }
        >
          {t("Paste")}
        </button>
        <button
          type="button"
          className="button secondary icon-only"
          disabled={disabled || saving}
          aria-label={t("Scan SEAL address QR code")}
          title={t("Scan a QR code")}
          onClick={() => setScanning(true)}
        >
          <Camera size={18} aria-hidden="true" />
        </button>
      </div>
      {scanning && !disabled && (
        <Suspense
          fallback={<p className="fine-print">{t("Opening camera…")}</p>}
        >
          <AddressScanner
            close={() => setScanning(false)}
            onScan={(scanned) => {
              setScanning(false);
              take(scanned);
            }}
          />
        </Suspense>
      )}
      {shown && (
        <small id={`${id}-error`} className="transfer-error" role="alert">
          {say(shown)}
        </small>
      )}
      <label className="form-label" htmlFor={`${id}-name`}>
        {t("Name")}
      </label>
      <input
        id={`${id}-name`}
        maxLength={80}
        value={name}
        placeholder={t("e.g. Alex")}
        autoComplete="off"
        disabled={disabled || saving}
        onChange={(event) => setName(event.target.value)}
      />
      <div className="transfer-address-book-new-actions">
        <button
          className="button primary"
          disabled={disabled || saving || !address || !name.trim()}
        >
          {t("Save")}
        </button>
        <button
          type="button"
          className="text-button"
          disabled={saving}
          onClick={close}
        >
          {t("Cancel")}
        </button>
      </div>
    </form>
  );
}

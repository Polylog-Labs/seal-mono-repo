import { SealAddressChip } from "./SealAddressChip";
import { useId, useState } from "react";
import type { Contact } from "../contacts";
import { canonicalContactAddress } from "../contacts";
import { en, say, t } from "../../../shared/i18n/core";

export function ContactEditor({
  address,
  chainId,
  contacts,
  disabled,
  onSave,
  compact = false,
}: {
  address: string;
  chainId: number;
  contacts: Contact[];
  disabled?: boolean;
  onSave: (address: string, name: string) => Promise<void>;
  /** In a list that already shows the name: "Edit contact" / "Add to contacts" on screen. */
  compact?: boolean;
}) {
  const id = useId();
  let canonical = address;
  try {
    canonical = canonicalContactAddress(address, chainId);
  } catch {
    /* Save validates the entered address. */
  }
  const existing = contacts.find(
    (contact) => contact.address === canonical && !contact.deletedAt,
  );
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState(existing?.name || "");
  const [error, setError] = useState("");
  return (
    <div className="contact-editor">
      {editing ? (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            setError("");
            void onSave(address, name)
              .then(() => setEditing(false))
              .catch((error) =>
                setError(
                  error instanceof Error
                    ? error.message
                    : en("Contact could not be saved."),
                ),
              );
          }}
        >
          <label className="form-label" htmlFor={id}>
            {t("Contact name")}
          </label>
          <div className="contact-save-row">
            <input
              id={id}
              maxLength={80}
              value={name}
              placeholder={t("e.g. Alex")}
              autoComplete="off"
              disabled={disabled}
              onChange={(event) => setName(event.target.value)}
            />
            <button
              className="button primary"
              disabled={disabled || !name.trim()}
            >
              {t("Save contact")}
            </button>
            <button
              className="text-button"
              type="button"
              disabled={disabled}
              onClick={() => setEditing(false)}
            >
              {t("Cancel")}
            </button>
          </div>
          {error && (
            <p className="form-error" role="alert">
              {say(error)}
            </p>
          )}
        </form>
      ) : (
        <button
          className="text-button"
          type="button"
          disabled={disabled}
          aria-label={
            compact
              ? existing
                ? t("Edit contact · {name}", { name: existing.name })
                : t("Add address to contacts")
              : undefined
          }
          onClick={() => {
            setName(existing?.name || "");
            setEditing(true);
          }}
        >
          {compact
            ? existing
              ? t("Edit contact")
              : t("Add to contacts")
            : existing
              ? t("Edit contact · {name}", { name: existing.name })
              : t("Add address to contacts")}
        </button>
      )}
    </div>
  );
}

export function ContactBook({
  contacts,
  chainId,
  disabled,
  onSave,
  onRemove,
}: {
  contacts: Contact[];
  chainId: number;
  disabled?: boolean;
  onSave: (address: string, name: string) => Promise<void>;
  onRemove: (id: string) => Promise<void>;
}) {
  const [address, setAddress] = useState("");
  const [error, setError] = useState("");
  return (
    <section className="panel settings-panel contact-book">
      <h2>{t("Contacts")}</h2>
      <p>
        {t(
          "Names and SEAL addresses are encrypted on this device and included in your account file.",
        )}
      </p>
      <label className="form-label" htmlFor="new-contact-address">
        {t("SEAL address on this network")}
      </label>
      <textarea
        id="new-contact-address"
        value={address}
        disabled={disabled}
        onChange={(event) => setAddress(event.target.value)}
        placeholder="0x…"
        rows={2}
      />
      {address && (
        <ContactEditor
          key={address}
          address={address}
          chainId={chainId}
          contacts={contacts}
          disabled={disabled}
          onSave={async (value, name) => {
            await onSave(value, name);
            setAddress("");
          }}
        />
      )}
      <ul className="contact-list">
        {contacts
          .filter(
            (contact) => !contact.deletedAt && contact.chainId === chainId,
          )
          .map((contact) => (
            <li key={contact.id}>
              <SealAddressChip
                address={contact.address}
                name={contact.name}
                copy
              />
              <div className="contact-actions">
                <ContactEditor
                  address={contact.address}
                  chainId={chainId}
                  contacts={contacts}
                  disabled={disabled}
                  onSave={onSave}
                />
                <button
                  className="text-button"
                  disabled={disabled}
                  onClick={() => {
                    setError("");
                    void onRemove(contact.id).catch((error) =>
                      setError(
                        error instanceof Error
                          ? error.message
                          : en("Contact could not be removed."),
                      ),
                    );
                  }}
                >
                  {t("Remove")}
                </button>
              </div>
            </li>
          ))}
      </ul>
      {error && (
        <p className="form-error" role="alert">
          {say(error)}
        </p>
      )}
    </section>
  );
}

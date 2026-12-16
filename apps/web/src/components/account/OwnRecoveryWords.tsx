/**
 * The SEAL app's advanced signup: an account from 24 recovery words the person brings instead of
 * fresh ones. They are standard BIP39 words (English list, checksum included), read by
 * `normalizeRootPhrase` exactly as a restore reads them. Words that already have a SEAL account
 * go to Restore, which merges its saved copies: a new account from them would start without the
 * payments and history those copies hold.
 */
import { useId, useState } from "react";
import { ChevronDown, ChevronUp } from "lucide-react";
import { deriveBackupKeys } from "../../account-backup-crypto";
import { backupRelayers, fetchAllBackups } from "../../account-backup-relayer";
import { normalizeRootPhrase, vaultKeysFromPhrase } from "../../account-root";
import { secretInput } from "./PasswordFields";
import type { Config } from "../../types";
import { say, t } from "../../../../shared/i18n/core";

/** The words typed, read: nothing typed, a valid phrase, or why it isn't one. */
export function broughtWords(text: string): {
  phrase?: string;
  error?: string;
} {
  if (!text.trim()) return {};
  try {
    return { phrase: normalizeRootPhrase(text) };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * A SEAL account already keeps copies under these words: in this app's folder or on a backup
 * relayer. Relayers that can't be reached count as having none; the chain still gives back every
 * note the words made, on the first sync.
 */
export async function savedAccountFor(config: Config, phrase: string) {
  const { root, keys } = await vaultKeysFromPhrase(phrase);
  if (import.meta.env.VITE_SHELL === "app") {
    const copies = await (await import("../../platform/native"))
      .readAccountCopies(keys.accountId!, 1)
      .catch(() => []);
    if (copies.length) return true;
  }
  try {
    const found = await fetchAllBackups(
      await deriveBackupKeys(root.backupSecret),
      await backupRelayers(config),
    );
    return found.copies.length > 0;
  } catch {
    return false;
  }
}

export function OwnRecoveryWords({
  value,
  onChange,
  disabled,
}: {
  value: string;
  onChange: (value: string) => void;
  disabled: boolean;
}) {
  const id = useId();
  const [expanded, setExpanded] = useState(!!value);
  const { error } = broughtWords(value);
  const label = t("24 recovery words (BIP39), in order");
  const Chevron = expanded ? ChevronUp : ChevronDown;
  return (
    <div className="own-recovery-words">
      <button
        type="button"
        aria-expanded={expanded}
        aria-controls={id}
        onClick={() => setExpanded(!expanded)}
      >
        {t("Advanced: use my own recovery words")}
        <Chevron size={16} aria-hidden="true" />
      </button>
      <div id={id} hidden={!expanded}>
        <label>
          <span>{label}</span>
          <textarea
            rows={3}
            value={value}
            onChange={(event) => onChange(event.target.value)}
            disabled={disabled}
            autoComplete="off"
            dir="ltr"
            {...secretInput}
          />
        </label>
      </div>
      {/* Closing the disclosure conceals the entry, but it still applies. */}
      {(expanded || value.trim()) && (
        <p className={error ? "form-error" : "field-note"} role="status">
          {error
            ? say(error)
            : expanded
              ? t(
                  "Use words a wallet generated, never ones you made up: chosen words can be guessed. Leave this empty to get fresh words.",
                )
              : label}
        </p>
      )}
    </div>
  );
}

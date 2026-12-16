import type { ReactNode } from "react";
import { KeyRound, Plus } from "lucide-react";
import { t } from "../../../../shared/i18n/core";
import { FileButton } from "./AccountFlowParts";
import { PasskeyIcon, unlockWithPasskeyLabel } from "./PasskeyUnlock";
import "./mobile-unlock.css";

/** Only mount the password input once the phone knows which method to offer. */
export function MobileUnlockMethods({
  ready,
  passkey,
  usePassword,
  busy,
  onPasskey,
  onPassword,
  children,
}: {
  ready: boolean;
  passkey: boolean;
  usePassword: boolean;
  busy: boolean;
  onPasskey: () => void;
  onPassword: () => void;
  children: ReactNode;
}) {
  const primary = passkey && !usePassword;
  return (
    <div className="mobile-unlock-methods" aria-busy={!ready || busy}>
      {ready && !primary && children}
      {ready && passkey && (
        <button
          type="button"
          className={primary ? "button primary full-width" : "text-button"}
          disabled={busy}
          onClick={onPasskey}
        >
          {busy && primary ? (
            <span className="spinner" aria-hidden="true" />
          ) : (
            <PasskeyIcon size={primary ? 24 : 19} />
          )}{" "}
          {unlockWithPasskeyLabel()}
        </button>
      )}
      {ready && primary && (
        <button
          type="button"
          className="text-button"
          disabled={busy}
          onClick={onPassword}
        >
          <KeyRound size={17} aria-hidden="true" /> {t("Use device password")}
        </button>
      )}
    </div>
  );
}

/** Keep recovery and creation available as full-width rows below the unlock action. */
export function MobileUnlockOptions({
  busy,
  restore,
  create,
}: {
  busy: boolean;
  restore: (file?: File) => void;
  create: () => void;
}) {
  return (
    <div className="mobile-unlock-options">
      <FileButton
        className="unlock-option"
        label={t("Restore from recovery file")}
        disabled={busy}
        onFile={restore}
      />
      <button
        type="button"
        className="unlock-option"
        disabled={busy}
        onClick={() => restore()}
      >
        <KeyRound aria-hidden="true" />{" "}
        <span>{t("Restore with recovery words")}</span>
      </button>
      <button
        type="button"
        className="unlock-option"
        disabled={busy}
        onClick={create}
      >
        <Plus aria-hidden="true" /> <span>{t("Create a new account")}</span>
      </button>
    </div>
  );
}

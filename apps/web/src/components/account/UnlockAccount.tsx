import { useEffect, useRef, useState } from "react";
import { appShell } from "../../platform/shell";
import { FileUp, KeyRound, Plus } from "lucide-react";
import {
  adoptDeviceKey,
  openPrivateAccount,
  readAccessRecord,
  sameKdf,
  shareDevicePassword,
  unlockPrivateAccount,
  type AccountUnlock,
} from "../../private-account";
import { heldDeviceKey, type DeviceKey } from "../../account-session";
import type { SavedAccount } from "../../account-profile";
import { headerAccount } from "../../saved-accounts";
import { sealAddressLabel } from "../SealAddressChip";
import { AccountAvatar } from "./AccountAvatar";
import { WrongPasswordError, importVaultKey } from "../../account-file";
import {
  PasskeyCancelledError,
  PasskeyMismatchError,
  PasskeyUnsupportedError,
  passkeyVaultKey,
} from "../../passkey-unlock";
import {
  PasskeyIcon,
  unlockWithPasskeyLabel,
  useSavedPasskey,
  usePasskeySupport,
} from "./PasskeyUnlock";
import { MobileUnlockMethods, MobileUnlockOptions } from "./MobileUnlock";
import { normalizePassword } from "../../account-argon2";
import { recordPasswordCheck } from "../../account-backup-status";
import { SecretField } from "./PasswordFields";
import {
  heldKeyIsWeaker,
  noteDevicePassword,
} from "../../weak-device-password";
import { accountError } from "./account-actions";
import { FileButton, Working } from "./AccountFlowParts";
import type { Config, Session } from "../../types";
import { dateLocale, en, plural, say, t } from "../../../../shared/i18n/core";
import { Rich } from "../../../../shared/i18n/Rich";

/** First visit: the ways in. None needs an email or an account with us. */
export function AccountWelcomeChoices({
  create,
  restore,
}: {
  create: () => void;
  restore: () => void;
  restoreBackup?: () => void;
}) {
  return (
    <div className="account-flow">
      <p className="account-lede">
        {t(
          "A SEAL account is 24 recovery words that you keep. No email, no sign-in, and it keeps working without us.",
        )}
      </p>
      <div className="account-choices">
        <button
          type="button"
          className="account-choice primary"
          onClick={create}
        >
          <Plus size={20} aria-hidden="true" />
          <span>
            <strong>{t("Create a new account")}</strong>
            <small>
              {t(
                "No email or wallet needed. You can save your recovery file now or later.",
              )}
            </small>
          </span>
        </button>
        <button type="button" className="account-choice" onClick={restore}>
          <FileUp size={20} aria-hidden="true" />
          <span>
            <strong>{t("Restore with recovery words")}</strong>
            <small>
              {t("Drop your recovery file in, or type the 24 words.")}
            </small>
          </span>
        </button>
      </div>
    </div>
  );
}

export function UnlockAccount({
  phone,
  config,
  accounts,
  preferred,
  onBusy,
  claim,
  onUnlocked,
  create,
  restore,
}: {
  phone: boolean;
  config: Config;
  accounts: SavedAccount[];
  preferred?: string;
  onBusy: (busy: boolean) => void;
  /** Asks another tab holding the account to release it. */
  claim: (address: string) => Promise<boolean>;
  /** `device` is absent after a passkey unlock: other accounts then ask their password. */
  onUnlocked: (
    session: Session,
    vaultKey: Uint8Array,
    device?: DeviceKey,
  ) => Promise<void>;
  create: () => void;
  /** Opens the restore steps, with the file the person just picked, if any. */
  restore: (file?: File) => void;
  restoreBackup?: () => void;
}) {
  // The account asked for, else the newest.
  const [selected, setSelected] = useState(
    () => headerAccount(accounts, undefined, preferred)?.id,
  );
  const [password, setPassword] = useState("");
  const [working, setWorking] = useState("");
  const [error, setError] = useState("");
  /** Only after a wrong password: what was checked, to tell a typo from a mismatched saved entry. */
  const [mismatch, setMismatch] = useState<{
    characters: number;
    createdAt?: number;
    unusual: boolean;
  }>();
  const account = accounts.find((entry) => entry.id === selected);
  const passkeyOnly = account?.passkeyOnly === true;
  // Earlier Mac development builds may have an existing Touch ID unlock.
  const supported = usePasskeySupport(true);
  const saved = useSavedPasskey(account?.id);
  /** Passkey unlock is on and this browser can do it: it comes first, the password below. */
  const passkey = Boolean(supported && saved);
  /** Both answers are in: until then the password field doesn't take the focus. */
  const known = supported !== undefined && (!account || saved !== undefined);
  /** Password requested, or the passkey was cancelled: the password field takes focus. */
  const [fallback, setFallback] = useState(false);
  /** Asks another tab holding the account to release it, once, as the password unlock does. */
  async function claimed<T>(id: string, attempt: () => Promise<T>) {
    try {
      return await attempt();
    } catch (failure) {
      if (
        !(
          failure instanceof Error && failure.message.includes("another tab")
        ) ||
        !(await claim(id))
      )
        throw failure;
      return attempt();
    }
  }
  // The SEAL app asks for Face ID or Touch ID as soon as this screen shows (once each time): a
  // native prompt needs no tap first, unlike a passkey in Safari. Cancelled, the buttons stay.
  // The screen shows only when asked for (Unlock, a deposit, a payment link), never at launch:
  // the app opens on the locked overview.
  const prompted = useRef(false);
  useEffect(() => {
    if (!appShell || prompted.current || !passkey || !account || working)
      return;
    prompted.current = true;
    void unlockWithPasskey();
    // unlockWithPasskey reads the current account and passkey: once both are known, ask once.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [passkey, account?.id]);
  async function unlockWithPasskey() {
    if (!account || !saved || working) return;
    setWorking(
      appShell
        ? en("Waiting for Face ID or Touch ID…")
        : en("Waiting for your passkey…"),
    );
    setError("");
    setMismatch(undefined);
    onBusy(true);
    let raw: Uint8Array | undefined;
    try {
      // The prompt first, straight from the tap: Safari shows it only then.
      raw = await passkeyVaultKey(account.id, saved);
      setWorking(en("Opening your account…"));
      const record = await readAccessRecord(account.id);
      if (!record?.passkey)
        throw new Error(
          en(
            "Passkey unlock is off for this account. Enter your device password.",
          ),
        );
      const key = await importVaultKey(raw);
      const session = await claimed(account.id, () =>
        openPrivateAccount(config, record, key),
      );
      // Zeroed by `onUnlocked` once held, as after a password unlock.
      const vaultKey = raw;
      raw = undefined;
      await onUnlocked(session, vaultKey);
    } catch (failure) {
      setFallback(!passkeyOnly);
      setError(
        passkeyOnly &&
          (failure instanceof PasskeyCancelledError ||
            failure instanceof PasskeyUnsupportedError ||
            failure instanceof PasskeyMismatchError)
          ? appShell
            ? failure instanceof PasskeyCancelledError
              ? en(
                  "Try Face ID or Touch ID again, or restore with your 24 recovery words.",
                )
              : accountError(failure)
            : en(
                "Try your passkey again or restore with your 24 recovery words.",
              )
          : failure instanceof PasskeyCancelledError
            ? appShell
              ? en(
                  "Face ID or Touch ID was cancelled. Enter your password instead.",
                )
              : en(
                  "Passkey unlock was cancelled. Enter your device password instead.",
                )
            : accountError(failure),
      );
    } finally {
      raw?.fill(0);
      setWorking("");
      onBusy(false);
    }
  }
  async function unlock(method: AccountUnlock) {
    if (!account || working) return;
    setWorking(en("Checking your device password…"));
    setError("");
    setMismatch(undefined);
    onBusy(true);
    try {
      // Open here instead of in another tab, as the existing handoff does.
      const result = await claimed(account.id, () =>
        unlockPrivateAccount(config, account.id, method),
      );
      recordPasswordCheck(account.id);
      setPassword("");
      // Switching to an account that kept a password of its own: from now on the device
      // password opens it. Unless that would put it behind a weaker password: then its key is
      // the one held, and the weak password's accounts move to it as each one opens.
      const held = heldDeviceKey();
      let device = result.device;
      if (
        held &&
        !sameKdf(held.kdf, device.kdf) &&
        !heldKeyIsWeaker(method.password)
      ) {
        await adoptDeviceKey(account.id, result.vaultKey, held).catch(() => {});
        device = held;
      }
      await onUnlocked(result.session, result.vaultKey, device);
      // A device password chosen before the strength check: offer to change it.
      if (device === result.device)
        noteDevicePassword(method.password, device.kdf);
      // Other accounts this password opens, saved before accounts shared one, share it now.
      void shareDevicePassword(method.password, device).catch(() => 0);
    } catch (failure) {
      setError(accountError(failure));
      if (failure instanceof WrongPasswordError) {
        const typed = normalizePassword(method.password);
        const record = await readAccessRecord(account.id).catch(() => null);
        setMismatch({
          characters: [...typed].length,
          createdAt: record?.createdAt,
          // Smart quotes and dashes, or letters from another keyboard, that look alike.
          unusual: /[^\x20-\x7e]/.test(typed),
        });
      }
    } finally {
      setWorking("");
      onBusy(false);
    }
  }
  const characters = mismatch
    ? plural(mismatch.characters, "# characters", "# characters")
    : "";
  const strong = { strong: (text: string) => <strong>{text}</strong> };
  const passwordForm = (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        void unlock({ password });
      }}
    >
      <SecretField
        key={fallback ? "fallback" : known ? "known" : "pending"}
        label={t("Device password")}
        show={t("Show device password")}
        hide={t("Hide device password")}
        value={password}
        onChange={setPassword}
        autoComplete="current-password"
        disabled={!!working}
        // A phone's keyboard would cover the passkey button: the field waits to be tapped.
        autoFocus={fallback || (!phone && known && !passkey)}
      />
      <button
        className={`button full-width ${!phone && passkey ? "secondary" : "primary"}`}
        disabled={!password || !!working}
      >
        {phone && working ? (
          <span className="spinner" aria-hidden="true" />
        ) : (
          <KeyRound size={16} />
        )}{" "}
        {t("Unlock")}
      </button>
    </form>
  );
  return (
    <div className="account-flow">
      {accounts.length > 1 && (
        <fieldset className="account-picker">
          <legend>{t("Account")}</legend>
          {accounts.map((entry) => (
            <label key={entry.id}>
              <input
                type="radio"
                name="account"
                checked={entry.id === selected}
                disabled={!!working}
                onChange={() => {
                  setSelected(entry.id);
                  setPassword("");
                  setError("");
                  setMismatch(undefined);
                  setFallback(false);
                }}
              />
              <AccountAvatar account={entry} size={phone ? 36 : 28} />
              <span className="account-picker-entry">
                <strong>{entry.label}</strong>
                {entry.address && (
                  <small>{sealAddressLabel(entry.address)}</small>
                )}
              </span>
            </label>
          ))}
        </fieldset>
      )}
      {accounts.length === 1 && account && (
        <p className="account-picker-one">
          <AccountAvatar
            account={account}
            size={phone ? 60 : 28}
            lock={phone}
          />
          <span className="account-picker-entry">
            <strong>{account.label}</strong>
            {account.address && (
              <small>{sealAddressLabel(account.address)}</small>
            )}
          </span>
        </p>
      )}
      {passkeyOnly ? (
        !known || passkey ? (
          <button
            type="button"
            className={`button primary full-width${known ? "" : " unlock-pending"}`}
            disabled={!known || !!working}
            onClick={() => void unlockWithPasskey()}
          >
            {phone && working ? (
              <span className="spinner" aria-hidden="true" />
            ) : (
              <PasskeyIcon size={22} />
            )}{" "}
            {unlockWithPasskeyLabel()}
          </button>
        ) : (
          <p role="alert">
            {appShell
              ? t(
                  "Face ID or Touch ID isn’t available right now. Turn it on in the device’s settings, or restore with your 24 recovery words.",
                )
              : t(
                  "Try your passkey again or restore with your 24 recovery words.",
                )}
          </p>
        )
      ) : phone ? (
        <MobileUnlockMethods
          ready={known}
          passkey={passkey}
          usePassword={fallback}
          busy={!!working}
          onPasskey={() => void unlockWithPasskey()}
          onPassword={() => setFallback(true)}
        >
          {passwordForm}
        </MobileUnlockMethods>
      ) : (
        <>
          {passkey && (
            <>
              <button
                type="button"
                className="button full-width primary"
                disabled={!!working}
                onClick={() => void unlockWithPasskey()}
              >
                <PasskeyIcon size={16} /> {unlockWithPasskeyLabel()}
              </button>
              <p className="unlock-or">{t("or enter your device password")}</p>
            </>
          )}
          {passwordForm}
        </>
      )}
      {phone ? (
        <span className="visually-hidden" role="status">
          {working && say(working)}
        </span>
      ) : (
        working && <Working label={working} />
      )}
      {error && (
        <p className="form-error" role="alert">
          {say(error)}
        </p>
      )}
      {mismatch && (
        <details className="unlock-help" open>
          <summary>{t("Sure it’s the right password?")}</summary>
          <ul>
            <li>
              {mismatch.unusual ? (
                <Rich
                  text="You entered <strong>{characters}</strong>, some of them not plain letters, digits or symbols (a curly quote or long dash, say). The check runs on this device only."
                  values={{ characters }}
                  tags={strong}
                />
              ) : (
                <Rich
                  text="You entered <strong>{characters}</strong>. The check runs on this device only."
                  values={{ characters }}
                  tags={strong}
                />
              )}
            </li>
            <li>
              {mismatch.createdAt ? (
                <Rich
                  text="If Safari or a password manager filled it in, it may hold more than one password for this site, from another account or an earlier try. Look in the Passwords app (Settings › Passwords on older iPhones) for <strong>{site}</strong>, and use the one saved on {date}, when this account was created here."
                  values={{
                    site: location.hostname,
                    date: new Date(mismatch.createdAt).toLocaleDateString(
                      dateLocale(),
                      { dateStyle: "medium" },
                    ),
                  }}
                  tags={strong}
                />
              ) : (
                <Rich
                  text="If Safari or a password manager filled it in, it may hold more than one password for this site, from another account or an earlier try. Look in the Passwords app (Settings › Passwords on older iPhones) for <strong>{site}</strong>."
                  values={{ site: location.hostname }}
                  tags={strong}
                />
              )}
            </li>
            <li>
              {t(
                "Your recovery file always gets you back in: restoring keeps everything saved on this device and sets a new device password.",
              )}
            </li>
          </ul>
        </details>
      )}
      {phone ? (
        <MobileUnlockOptions
          busy={!!working}
          restore={restore}
          create={create}
        />
      ) : (
        <>
          <p className="unlock-or">{t("or")}</p>
          <FileButton
            label={t("Restore from recovery file")}
            disabled={!!working}
            onFile={(file) => restore(file)}
          />
          <div className="account-links">
            <button
              type="button"
              className="text-button"
              onClick={() => restore()}
            >
              <KeyRound size={15} />{" "}
              {passkeyOnly
                ? t("Restore with recovery words")
                : t("Forgot it? Use your recovery words")}
            </button>
            <button type="button" className="text-button" onClick={create}>
              <Plus size={15} /> {t("Create a new account")}
            </button>
          </div>
        </>
      )}
    </div>
  );
}

import { useEffect, useRef, useState } from "react";
import { PinPad } from "./PinPad";
import { appShell } from "../../platform/shell";
import { FileUp, KeyRound, Plus } from "lucide-react";
import {
  adoptDeviceKey,
  openWithPasskey,
  openWithPin,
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
import { WrongPasswordError } from "../../account-file";
import {
  PasskeyCancelledError,
  PasskeyMismatchError,
  PasskeyUnsupportedError,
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

/** The password check's message, so the card's password button can show it while it runs. */
const CHECKING_PASSWORD = en("Checking your device password…");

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
  card = false,
  phone,
  config,
  accounts,
  preferred,
  skipPrompt = false,
  onBusy,
  claim,
  onUnlocked,
  create,
  restore,
}: {
  /** On the locked Overview (LockedAccount): the card around it names the account. */
  card?: boolean;
  phone: boolean;
  config: Config;
  accounts: SavedAccount[];
  preferred?: string;
  skipPrompt?: boolean;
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
  // Launch verification on iPhone runs separately, before the overview is visible.
  // The locked Overview shows at launch and after every lock: there it waits for the button.
  const prompted = useRef(skipPrompt || card);
  useEffect(() => {
    if (!appShell || prompted.current || !passkey || !account || working)
      return;
    prompted.current = true;
    void unlockWithPasskey();
    // unlockWithPasskey reads the current account and passkey: once both are known, ask once.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [passkey, account?.id]);
  async function unlockWithPin(pin: string) {
    if (!account?.hasPin || working) return;
    setWorking(en("Opening your account…"));
    setError("");
    onBusy(true);
    try {
      const result = await openWithPin(config, account.id, pin, (open) =>
        claimed(account.id, open),
      );
      await onUnlocked(result.session, result.vaultKey);
    } catch (failure) {
      setError(accountError(failure));
    } finally {
      setWorking("");
      onBusy(false);
    }
  }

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
    try {
      const { session, vaultKey } = await openWithPasskey(
        config,
        account.id,
        saved,
        (open) => {
          setWorking(en("Opening your account…"));
          return claimed(account.id, open);
        },
      );
      await onUnlocked(session, vaultKey);
    } catch (failure) {
      // The PIN pad is already visible underneath the system prompt.
      if (account.hasPin) return;
      // Cancelling the system sheet leaves this account locked. Keep the same
      // retry button and recovery options in place without inserting an error.
      if (appShell && passkeyOnly && failure instanceof PasskeyCancelledError)
        return;
      setFallback(!passkeyOnly);
      setError(
        !appShell &&
          passkeyOnly &&
          (failure instanceof PasskeyCancelledError ||
            failure instanceof PasskeyUnsupportedError ||
            failure instanceof PasskeyMismatchError)
          ? en("Try your passkey again or restore with your 24 recovery words.")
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
      setWorking("");
      onBusy(false);
    }
  }
  async function unlock(method: AccountUnlock) {
    if (!account || working) return;
    setWorking(CHECKING_PASSWORD);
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
  const passwordField = useRef<HTMLInputElement>(null);
  // The field is disabled while the password is checked: on the card, a wrong one is ready to
  // be typed over.
  useEffect(() => {
    if (card && mismatch && !working) passwordField.current?.select();
  }, [card, mismatch, working]);
  const characters = mismatch
    ? plural(mismatch.characters, "# characters", "# characters")
    : "";
  const strong = { strong: (text: string) => <strong>{text}</strong> };
  /** The card keeps its height while it works: the button pressed says what is happening. */
  const checking = card && working === CHECKING_PASSWORD;
  const opening = card && !!working && !checking;
  const passwordForm = (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        void unlock({ password });
      }}
    >
      <SecretField
        key={fallback ? "fallback" : known ? "known" : "pending"}
        ref={passwordField}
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
        {(phone && working) || checking ? (
          <span className="spinner" aria-hidden="true" />
        ) : (
          <KeyRound size={16} />
        )}{" "}
        {checking ? say(working) : t("Unlock")}
      </button>
    </form>
  );
  return (
    <div className="account-flow">
      {!card && accounts.length > 1 && (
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
      {!card && accounts.length === 1 && account && (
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
      {account?.hasPin ? (
        <div className="pin-setup">
          <PinPad
            key={account.id}
            title={t("Enter your PIN")}
            disabled={!!working}
            error={say(error)}
            onComplete={(pin) => void unlockWithPin(pin)}
            alternate={
              passkey ? (
                <button
                  type="button"
                  aria-label={unlockWithPasskeyLabel()}
                  disabled={!!working}
                  onClick={() => void unlockWithPasskey()}
                >
                  <PasskeyIcon size={28} />
                </button>
              ) : undefined
            }
          />
          <button
            type="button"
            className="text-button"
            disabled={!!working}
            onClick={() => restore()}
          >
            {t("Forgot PIN? Restore account")}
          </button>
        </div>
      ) : passkeyOnly ? (
        !known || passkey ? (
          <button
            type="button"
            className={`button primary full-width${known ? "" : " unlock-pending"}`}
            disabled={!known || !!working}
            onClick={() => void unlockWithPasskey()}
          >
            {(phone || card) && working ? (
              <span className="spinner" aria-hidden="true" />
            ) : (
              <PasskeyIcon size={22} />
            )}{" "}
            {opening ? say(working) : unlockWithPasskeyLabel()}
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
                {opening ? (
                  <span className="spinner" aria-hidden="true" />
                ) : (
                  <PasskeyIcon size={16} />
                )}{" "}
                {opening ? say(working) : unlockWithPasskeyLabel()}
              </button>
              <p className="unlock-or">{t("or enter your device password")}</p>
            </>
          )}
          {passwordForm}
        </>
      )}
      {phone || card ? (
        <span className="visually-hidden" role="status">
          {working && say(working)}
        </span>
      ) : (
        working && <Working label={working} />
      )}
      {error && !account?.hasPin && (
        <p className="form-error" role="alert">
          {say(error)}
        </p>
      )}
      {mismatch && (
        // On the card it opens on request, so a typo doesn't move the page.
        <details className="unlock-help" open={!card}>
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
      {account?.hasPin ? (
        <button
          type="button"
          className="text-button"
          disabled={!!working}
          onClick={create}
        >
          <Plus size={15} /> {t("Create a new account")}
        </button>
      ) : card ? (
        <div className="account-links">
          <button
            type="button"
            className="text-button"
            disabled={!!working}
            onClick={() => restore()}
          >
            {t("Use recovery words")}
          </button>
          <button
            type="button"
            className="text-button"
            disabled={!!working}
            onClick={create}
          >
            {t("Create a new account")}
          </button>
        </div>
      ) : phone ? (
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

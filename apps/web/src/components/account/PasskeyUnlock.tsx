import { useEffect, useRef, useState } from "react";
import { Check, Fingerprint, ScanFace } from "lucide-react";
import {
  checkedDeviceKey,
  disablePasskeyUnlock,
  onAccessRecordChange,
  readAccessRecord,
  savePasskeyUnlock,
} from "../../private-account";
import { heldDeviceKey, type DeviceKey } from "../../account-session";
import {
  PasskeyCancelledError,
  PasskeyUnsupportedError,
  createPasskey,
  forgetPasskeyCredential,
  newPasskeyPrf,
  passkeyMethod,
  passkeySupported,
  type NewPasskey,
  type PasskeyUnlock,
} from "../../passkey-unlock";
import { appShell } from "../../platform/shell";
import { SecretField } from "./PasswordFields";
import { accountError } from "./account-actions";
import { Working } from "./AccountFlowParts";
import type { Session } from "../../types";
import { en, say, t } from "../../../../shared/i18n/core";

/** True where this browser can unlock with a passkey; undefined while it is asked. */
export function usePasskeySupport(existing = false) {
  const [supported, setSupported] = useState<boolean>();
  useEffect(() => {
    let live = true;
    const refresh = () => {
      void passkeySupported(existing).then(
        (value) => live && setSupported(value),
      );
    };
    refresh();
    if (appShell) window.addEventListener("focus", refresh);
    return () => {
      live = false;
      if (appShell) window.removeEventListener("focus", refresh);
    };
  }, [existing]);
  return supported;
}

/**
 * Account `id`'s saved passkey in this browser, null if passkey unlock is off, undefined while
 * it is read. Read ahead, so a tap can start the passkey prompt at once.
 */
export function useSavedPasskey(id: string | undefined) {
  const [saved, setSaved] = useState<{
    id: string;
    passkey: PasskeyUnlock | null;
  }>();
  useEffect(() => {
    if (!id) return setSaved(undefined);
    let live = true;
    const read = () =>
      void readAccessRecord(id)
        .then(
          (record) =>
            live && setSaved({ id, passkey: record?.passkey ?? null }),
        )
        .catch(() => live && setSaved({ id, passkey: null }));
    read();
    const stop = onAccessRecordChange((changed) => changed === id && read());
    return () => {
      live = false;
      stop();
    };
  }, [id]);
  // Never offer the previous account's passkey while reading the new selection.
  return saved && saved.id === id ? saved.passkey : undefined;
}

export function PasskeyIcon({ size = 18 }: { size?: number }) {
  const Icon = passkeyMethod() === "Face ID" ? ScanFace : Fingerprint;
  return <Icon size={size} aria-hidden="true" />;
}

/** "Unlock with Face ID", or with a passkey where the platform's name isn't known. */
export function unlockWithPasskeyLabel() {
  const method = passkeyMethod();
  return method
    ? t("Unlock with {method}", { method })
    : t("Unlock with passkey");
}
export function passkeyUnlockTitle() {
  const method = passkeyMethod();
  return method ? t("{method} unlock", { method }) : t("Passkey unlock");
}
function turnOnLabel() {
  const method = passkeyMethod();
  return method
    ? t("Turn on {method}", { method })
    : t("Turn on passkey unlock");
}

const offeredKey = (id: string) => `seal:passkey-unlock-offered:${id}`;
/** Offered once per account, after it is created or restored here. */
export function passkeyOffered(id: string) {
  try {
    return localStorage.getItem(offeredKey(id)) !== null;
  } catch {
    return true;
  }
}
export function notePasskeyOffered(id: string) {
  try {
    localStorage.setItem(offeredKey(id), String(Date.now()));
  } catch {
    /* Offered again next time. */
  }
}

const passkeyError = (failure: unknown) =>
  failure instanceof PasskeyCancelledError ||
  failure instanceof PasskeyUnsupportedError
    ? failure.message
    : accountError(failure);

/**
 * Turns passkey unlock on. First the device password is checked (except in the one offer right
 * after the account was created or restored here, when its key is still held from being typed);
 * then a tap makes the passkey. Safari shows the passkey prompt only straight after a tap, so
 * nothing slow runs between the two, and a passkey that gives its key only on a sign-in gets a
 * tap of its own when the browser wouldn't show the second prompt at once.
 */
export function PasskeySetup({
  session,
  offer = false,
  onBusy,
  done,
}: {
  session: Session;
  offer?: boolean;
  onBusy: (busy: boolean) => void;
  done: () => void;
}) {
  const [password, setPassword] = useState("");
  const [device, setDevice] = useState<DeviceKey | null>(() =>
    offer ? heldDeviceKey() : null,
  );
  /** Made, but its key comes from a sign-in still to be tapped. */
  const [pending, setPending] = useState<NewPasskey>();
  const unsaved = useRef<NewPasskey | undefined>(undefined);
  const [working, setWorking] = useState("");
  const [error, setError] = useState("");
  const [enabled, setEnabled] = useState(false);
  const method = passkeyMethod();
  // A passkey made and then left (the panel closed): the platform may drop it.
  useEffect(
    () => () => {
      if (unsaved.current)
        void forgetPasskeyCredential(unsaved.current.credentialId);
    },
    [],
  );
  async function run(label: string, action: () => Promise<void>) {
    if (working) return;
    setWorking(label);
    setError("");
    onBusy(true);
    try {
      await action();
    } catch (failure) {
      setError(passkeyError(failure));
    } finally {
      setWorking("");
      onBusy(false);
    }
  }
  async function save(made: NewPasskey, prf: Uint8Array) {
    try {
      unsaved.current = undefined;
      setPending(undefined);
      await savePasskeyUnlock(session, device!, made, prf);
      setEnabled(true);
    } finally {
      prf.fill(0);
    }
  }
  const create = () =>
    run(
      appShell
        ? en("Waiting for Face ID or Touch ID…")
        : en("Waiting for your passkey…"),
      async () => {
        // The prompt first: nothing may be awaited before it.
        const made = await createPasskey({
          id: session.address,
          name: session.name,
        });
        unsaved.current = made;
        let prf: Uint8Array;
        try {
          prf = await newPasskeyPrf(made);
        } catch (failure) {
          if (!(failure instanceof PasskeyCancelledError)) {
            unsaved.current = undefined;
            void forgetPasskeyCredential(made.credentialId);
            throw failure;
          }
          setPending(made);
          return;
        }
        await save(made, prf);
      },
    );
  const confirm = (made: NewPasskey) =>
    run(
      appShell
        ? en("Waiting for Face ID or Touch ID…")
        : en("Waiting for your passkey…"),
      async () => {
        await save(made, await newPasskeyPrf(made));
      },
    );
  if (enabled)
    return (
      <div className="account-flow">
        <p className="account-success" role="status">
          <Check size={16} />{" "}
          {method
            ? t("{method} unlock is on.", { method })
            : t("Passkey unlock is on.")}
        </p>
        <p>
          {appShell
            ? t(
                "Your device password still works. Keep your 24 recovery words to restore SEAL on another device.",
              )
            : t(
                "Next time, unlock this browser’s copy with it. Your device password still works, and your 24 recovery words remain the backup.",
              )}
        </p>
        <button
          type="button"
          className="button primary full-width"
          onClick={done}
        >
          {t("Done")}
        </button>
      </div>
    );
  return (
    <form
      className="account-flow"
      onSubmit={(event) => {
        event.preventDefault();
        if (device) return;
        void run(en("Checking your device password…"), async () => {
          setDevice(await checkedDeviceKey(session.address, password));
          setPassword("");
        });
      }}
    >
      <p className="account-lede">
        {appShell
          ? t("Unlock SEAL on this device without entering your password.")
          : method
            ? t(
                "Unlock this browser’s copy of the account with {method} instead of typing your device password. The device password keeps working.",
                { method },
              )
            : t(
                "Unlock this browser’s copy of the account with a passkey instead of typing your device password. The device password keeps working.",
              )}
      </p>
      <p className="account-note" role="note">
        {appShell
          ? t(
              "Changing the faces or fingerprints enrolled on this device disables biometric unlock. Keep your 24 recovery words somewhere safe.",
            )
          : t(
              "The passkey may sync to your other devices through your password manager or keychain; the account doesn’t. It opens this browser’s copy only. Keep your 24 recovery words: they are the real backup.",
            )}
      </p>
      {!device ? (
        <>
          <SecretField
            label={t("Device password")}
            show={t("Show device password")}
            hide={t("Hide device password")}
            value={password}
            onChange={setPassword}
            autoComplete="current-password"
            disabled={!!working}
            autoFocus
          />
          <button
            className="button primary full-width"
            disabled={!password || !!working}
          >
            {t("Continue")}
          </button>
        </>
      ) : pending ? (
        <>
          <p>{t("One more check: confirm the new passkey.")}</p>
          <button
            type="button"
            className="button primary full-width"
            disabled={!!working}
            onClick={() => void confirm(pending)}
          >
            <PasskeyIcon size={16} /> {t("Confirm")}
          </button>
        </>
      ) : (
        <button
          type="button"
          className="button primary full-width"
          disabled={!!working}
          onClick={() => void create()}
        >
          <PasskeyIcon size={16} /> {turnOnLabel()}
        </button>
      )}
      <button
        type="button"
        className="text-button account-back"
        disabled={!!working}
        onClick={done}
      >
        {offer ? t("Not now") : t("Cancel")}
      </button>
      {working && <Working label={working} />}
      {error && (
        <p className="form-error" role="alert">
          {say(error)}
        </p>
      )}
    </form>
  );
}

/** Settings → Account and backup: passkey unlock's state, turn on, turn off. */
export function PasskeySettingRow({
  session,
  turnOn,
  disabled,
}: {
  session: Session;
  turnOn: () => void;
  disabled: boolean;
}) {
  const supported = usePasskeySupport();
  const saved = useSavedPasskey(session.address);
  const enabled = saved === undefined ? undefined : saved !== null;
  const [working, setWorking] = useState(false);
  const [error, setError] = useState("");
  // Hidden where the browser can't, unless it is on (set up in a browser that could).
  if (enabled === undefined || (!enabled && !supported)) return null;
  return (
    <div className="setting-row">
      <div>
        <strong>{passkeyUnlockTitle()}</strong>
        <p>
          {enabled
            ? appShell
              ? t("Enabled on this device. Your device password still works.")
              : t(
                  "On in this browser. Your device password still unlocks it, and is needed to set this up again.",
                )
            : appShell
              ? t("Unlock SEAL on this device without entering your password.")
              : t(
                  "Unlock this browser’s copy without typing your device password. Your recovery words remain the backup.",
                )}
        </p>
        {error && (
          <p className="form-error" role="alert">
            {say(error)}
          </p>
        )}
      </div>
      <div className="account-setting-actions">
        {enabled ? (
          <button
            type="button"
            className="button secondary"
            disabled={disabled || working}
            onClick={() => {
              setWorking(true);
              setError("");
              void disablePasskeyUnlock(session.address)
                .catch((failure) => setError(accountError(failure)))
                .finally(() => setWorking(false));
            }}
          >
            {t("Turn off")}
          </button>
        ) : (
          <button
            type="button"
            className="button secondary"
            disabled={disabled}
            onClick={turnOn}
          >
            <PasskeyIcon size={15} /> {t("Turn on")}
          </button>
        )}
        {enabled && supported && (
          <button
            type="button"
            className="text-button"
            disabled={disabled || working}
            onClick={turnOn}
          >
            {t("Set up again")}
          </button>
        )}
      </div>
    </div>
  );
}

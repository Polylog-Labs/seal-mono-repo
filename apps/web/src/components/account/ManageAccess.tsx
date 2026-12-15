import { useState } from "react";
import { Check } from "lucide-react";
import {
  changePassword,
  checkPassword,
  readAccessRecord,
} from "../../private-account";
import { noteDevicePassword } from "../../weak-device-password";
import { heldDeviceKey, holdDeviceKey } from "../../account-session";
import {
  recordPasswordCheck,
  snoozePasswordCheck,
} from "../../account-backup-status";
import {
  DevicePasswordFields,
  SecretField,
  type NewPassword,
} from "./PasswordFields";
import { accountError } from "./account-actions";
import { Working } from "./AccountFlowParts";
import type { Session } from "../../types";
import { en, say, t } from "../../../../shared/i18n/core";

function useAction(onBusy: (busy: boolean) => void) {
  const [working, setWorking] = useState("");
  const [error, setError] = useState("");
  async function act(label: string, action: () => Promise<void>) {
    if (working) return;
    setWorking(label);
    setError("");
    onBusy(true);
    try {
      await action();
    } catch (failure) {
      setError(accountError(failure));
    } finally {
      setWorking("");
      onBusy(false);
    }
  }
  return { working, error, act };
}
function Feedback({ working, error }: { working: string; error: string }) {
  return (
    <>
      {working && <Working label={working} />}
      {error && (
        <p className="form-error" role="alert">
          {say(error)}
        </p>
      )}
    </>
  );
}

/**
 * Re-wraps the vault key; the account keys stay the same. Needs the current
 * password, so an unattended unlocked screen can't be used to take the account
 * over with a password only the taker knows.
 */
export function ChangePassword({
  session,
  onBusy,
  done,
}: {
  session: Session;
  onBusy: (busy: boolean) => void;
  done: () => void;
}) {
  const [current, setCurrent] = useState("");
  const [chosen, setChosen] = useState<NewPassword>({
    password: "",
    ready: false,
  });
  const [changed, setChanged] = useState(false);
  const { working, error, act } = useAction(onBusy);
  const submit = (password: string) =>
    act(en("Changing your password…"), async () => {
      const next = await changePassword(
        session,
        { password },
        chosen.password,
        { device: heldDeviceKey() },
      );
      holdDeviceKey(next);
      noteDevicePassword(chosen.password, next.kdf);
      recordPasswordCheck(session.address);
      setCurrent("");
      setChanged(true);
    });
  if (changed)
    return (
      <div className="account-flow">
        <p className="account-success" role="status">
          <Check size={16} /> {t("Device password changed.")}
        </p>
        <p>
          {t(
            "It unlocks every account in this browser, and only here. Your recovery words, account files and backups didn’t change.",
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
        void submit(current);
      }}
    >
      <p className="account-lede">
        {t(
          "Only the lock on this browser’s copy changes. Forgot it? Restore with your recovery words to set a new one.",
        )}
      </p>
      <SecretField
        label={t("Current device password")}
        show={t("Show current device password")}
        hide={t("Hide current device password")}
        value={current}
        onChange={setCurrent}
        autoComplete="current-password"
        disabled={!!working}
      />
      <DevicePasswordFields onChange={setChosen} disabled={!!working} />
      <button
        className="button primary full-width"
        disabled={!chosen.ready || !current || !!working}
      >
        {t("Change device password")}
      </button>
      <Feedback working={working} error={error} />
    </form>
  );
}

/** The periodic check. The answer is compared on this device; nothing is sent. */
export function PasswordCheck({
  session,
  onBusy,
  done,
}: {
  session: Session;
  onBusy: (busy: boolean) => void;
  done: () => void;
}) {
  const [password, setPassword] = useState("");
  const [result, setResult] = useState<"match" | "mismatch">();
  const { working, error, act } = useAction(onBusy);
  if (result === "match")
    return (
      <div className="account-flow">
        <p className="account-success" role="status">
          <Check size={16} />{" "}
          {t("That’s the one. We’ll ask again in about a month.")}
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
        void act(en("Checking…"), async () => {
          const ok = await checkPassword(session.address, password);
          setPassword("");
          if (ok) {
            recordPasswordCheck(session.address);
            const record = await readAccessRecord(session.address);
            if (record?.password)
              noteDevicePassword(password, record.password.kdf);
          }
          setResult(ok ? "match" : "mismatch");
        });
      }}
    >
      <p className="account-lede">
        {t(
          "Your device password unlocks this browser’s copy of the account. Type it to make sure you still have it. It’s checked on this device and never sent anywhere.",
        )}
      </p>
      <SecretField
        label={t("Device password")}
        show={t("Show device password")}
        hide={t("Hide device password")}
        value={password}
        onChange={(value) => {
          setPassword(value);
          setResult(undefined);
        }}
        autoComplete="current-password"
        disabled={!!working}
        autoFocus
      />
      {result === "mismatch" && (
        <p className="form-error" role="alert">
          {t(
            "That doesn’t match. Try again. If it’s lost, restore with your 24 recovery words to set a new one.",
          )}
        </p>
      )}
      <button
        className="button primary full-width"
        disabled={!password || !!working}
      >
        {t("Check password")}
      </button>
      <button
        type="button"
        className="text-button account-back"
        disabled={!!working}
        onClick={() => {
          snoozePasswordCheck(session.address);
          done();
        }}
      >
        {t("Remind me later")}
      </button>
      <Feedback working={working} error={error} />
    </form>
  );
}

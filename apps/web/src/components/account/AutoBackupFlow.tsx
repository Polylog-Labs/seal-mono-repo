import { useEffect, useState } from "react";
import { Check, CloudUpload } from "lucide-react";
import { enableAutoBackup } from "../../account-backup-keys";
import { kickAutoBackup } from "../../account-auto-backup";
import { accountError } from "./account-actions";
import { Working } from "./AccountFlowParts";
import { relayerBackupBlocked } from "./AutoBackupSettings";
import type { Session } from "../../types";
import { en, say, t } from "../../../../shared/i18n/core";
import "./auto-backup.css";

/**
 * Turns automatic backup back on. The copy is encrypted with a key from the recovery words, so
 * the relayers can't read it and any device with the words can find and open it.
 */
export function AutoBackupFlow({
  session,
  onBusy,
  done,
}: {
  session: Session;
  onBusy: (busy: boolean) => void;
  done: () => void;
}) {
  const [blocked, setBlocked] = useState<string>();
  const [working, setWorking] = useState("");
  const [error, setError] = useState("");
  const [on, setOn] = useState(false);
  useEffect(() => {
    let active = true;
    void relayerBackupBlocked(session).then(
      (next) => active && setBlocked(next),
    );
    return () => {
      active = false;
    };
  }, [session]);
  if (on)
    return (
      <div className="account-flow">
        <p className="account-success" role="status">
          <Check size={16} />{" "}
          {t("Automatic backup is on. The first copy is on its way.")}
        </p>
        <p>
          {t(
            "A copy encrypted with your recovery words is kept with relayers and refreshed every 6 to 24 hours, and soon after a payment to you arrives. Restoring with your words on another device finds it.",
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
  if (blocked)
    return (
      <div className="account-flow">
        <p className="account-lede">{say(blocked)}</p>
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
    <div className="account-flow">
      <span className="account-step-icon">
        <CloudUpload size={22} />
      </span>
      <p className="account-lede">
        {t(
          "SEAL encrypts your account with a key from your recovery words and keeps the copy with relayers. They can’t read it, and only your words open it.",
        )}
      </p>
      <p className="field-note">
        {t(
          "The backup includes wallet keys, contacts and history. Turning it off stops new uploads on this device. Copies already sent stay with the relayers.",
        )}
      </p>
      <button
        type="button"
        className="button primary full-width"
        disabled={!!working}
        onClick={() => {
          setWorking(en("Turning on…"));
          setError("");
          onBusy(true);
          void enableAutoBackup(session)
            .then((enabled) => {
              if (!enabled) throw new Error("Automatic backup is unavailable.");
              setOn(true);
              kickAutoBackup(session, "relayer", true);
            })
            .catch((failure) => setError(accountError(failure)))
            .finally(() => {
              setWorking("");
              onBusy(false);
            });
        }}
      >
        {t("Turn on automatic backup")}
      </button>
      {working && <Working label={working} />}
      {error && (
        <p className="form-error" role="alert">
          {say(error)}
        </p>
      )}
    </div>
  );
}

import { useEffect, useState } from "react";
import { en, say, t } from "../../../../shared/i18n/core";
import type { PinSetup } from "../../pin-unlock";
import {
  changePin,
  readAccessRecord,
  type AccessRecord,
} from "../../private-account";
import type { Session } from "../../types";
import { accountError } from "./account-actions";
import { Working } from "./AccountFlowParts";
import { SecretField } from "./PasswordFields";
import { PinPad } from "./PinPad";
import { SetPin } from "./SetPin";
import { useHideOnBackground } from "./use-hide-on-background";

/** Existing installs retain their current method until a verified replacement commits. */
export function ChangePin({
  session,
  onBusy,
  done,
}: {
  session: Session;
  onBusy: (busy: boolean) => void;
  done: () => void;
}) {
  const [record, setRecord] = useState<AccessRecord>();
  const [current, setCurrent] = useState("");
  useHideOnBackground(() => setCurrent(""));
  const [working, setWorking] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    let live = true;
    void readAccessRecord(session.address).then(
      (saved) => {
        if (!live) return;
        if (saved) setRecord(saved);
        else setError(en("This account isn’t saved on this device."));
      },
      (failure) => live && setError(accountError(failure)),
    );
    return () => {
      live = false;
    };
  }, [session.address]);
  async function setPin(setup: PinSetup) {
    if (!record || working) return;
    setWorking(true);
    onBusy(true);
    setError("");
    try {
      await changePin(session, record, current, setup);
      done();
    } catch (failure) {
      setError(accountError(failure));
    } finally {
      setCurrent("");
      setWorking(false);
      onBusy(false);
    }
  }
  return (
    <div className="account-flow">
      {record?.pin && !current ? (
        <PinPad
          title={t("Enter your current PIN")}
          disabled={working}
          onComplete={(pin) => {
            setCurrent(pin);
            setError("");
          }}
          error={say(error)}
        />
      ) : record ? (
        <>
          {record.password && (
            <SecretField
              label={t("Current device password")}
              show={t("Show current device password")}
              hide={t("Hide current device password")}
              value={current}
              onChange={setCurrent}
              autoComplete="current-password"
              disabled={working}
            />
          )}
          <SetPin
            disabled={working || (!!record.password && !current)}
            enableBiometrics={!!record.passkey}
            error={say(error)}
            onConfirm={(setup) => void setPin(setup)}
          />
        </>
      ) : error ? (
        <p className="form-error" role="alert">
          {say(error)}
        </p>
      ) : null}
      {working && <Working label={en("Updating your PIN…")} />}
    </div>
  );
}

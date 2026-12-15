import { useState } from "react";
import { Download, LoaderCircle } from "lucide-react";
import type { AccountAccess } from "../../use-account-access";
import type { Config } from "../../types";
import type { AccountPanel } from "./AccountDock";
import {
  PasskeyCancelledError,
  forgetPasskeyCredential,
  passkeyMethod,
  registerPasskey,
  type RegisteredPasskey,
} from "../../passkey-unlock";
import { finishPasskeyAccount } from "../../private-account";
import { nextAccountName } from "../../account-names";
import { usePasskeySupport } from "./PasskeyUnlock";
import { accountError } from "./account-actions";
import { say, t } from "../../../../shared/i18n/core";
import "./app-welcome.css";

/**
 * The SEAL app on a phone with no account yet: its setup screen. Get started makes the account
 * at once, behind one Face ID check, and opens it; its recovery words wait in Settings, where
 * the backup reminder points. Import wallet opens the restore steps: recovery words, an account
 * file, or another SEAL app's QR codes. Without Face ID, Get started opens the usual steps, which
 * offer a password.
 */
export function AppWelcome({
  config,
  access,
  openPanel,
}: {
  config: Config;
  access: AccountAccess;
  openPanel: (panel: AccountPanel) => void;
}) {
  /** Face ID or Touch ID is set up here; undefined while asked. */
  const biometrics = usePasskeySupport();
  const [working, setWorking] = useState(false);
  /** What went wrong, in English for say(); "cancelled" when the person closed the prompt. */
  const [error, setError] = useState("");
  const method = passkeyMethod() ?? "Face ID";
  async function start() {
    if (working) return;
    if (biometrics === false) return openPanel("create");
    setWorking(true);
    setError("");
    let made: RegisteredPasskey | undefined;
    try {
      const name = nextAccountName(access.accounts);
      made = await registerPasskey(name);
      const { session, vaultKey } = await finishPasskeyAccount(
        config,
        name,
        made,
      );
      made = undefined;
      await access.opened(session, vaultKey);
    } catch (failure) {
      if (made) void forgetPasskeyCredential(made.credentialId);
      setError(
        failure instanceof PasskeyCancelledError
          ? "cancelled"
          : accountError(failure),
      );
    } finally {
      setWorking(false);
    }
  }
  return (
    <section className="app-welcome" aria-labelledby="app-welcome-title">
      <div className="app-welcome-art" aria-hidden="true">
        <img src="/illustrations/seal-privacy.webp" alt="" />
      </div>
      <div className="app-welcome-copy">
        <strong className="app-welcome-wordmark">
          {"seal"}
          <span>.</span>
        </strong>
        <h1 id="app-welcome-title">{t("Save, swap and send privately")}</h1>
        <p>
          {t("Your account lives on this device, locked with {method}.", {
            method,
          })}
        </p>
      </div>
      <div className="app-welcome-actions">
        <button
          type="button"
          className="app-welcome-start"
          disabled={working || biometrics === undefined}
          onClick={() => void start()}
        >
          {working ? (
            <>
              <LoaderCircle
                size={18}
                className="app-welcome-spin"
                aria-hidden="true"
              />
              {t("Creating your account…")}
            </>
          ) : (
            t("Get started")
          )}
        </button>
        <button
          type="button"
          className="app-welcome-import"
          disabled={working}
          onClick={() => openPanel("restore")}
        >
          <Download size={19} aria-hidden="true" />
          {t("Import wallet")}
        </button>
        {error && (
          <p className="app-welcome-error" role="alert">
            {error === "cancelled"
              ? t("{method} was cancelled. Tap Get started to try again.", {
                  method,
                })
              : say(error)}
          </p>
        )}
      </div>
    </section>
  );
}

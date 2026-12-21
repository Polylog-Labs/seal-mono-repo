import { Suspense, lazy, useEffect, useState } from "react";
import { usePhoneLayout } from "../../../../shared/use-phone-layout";
import { Modal } from "../Modal";
import { RestoreAccountButton } from "../AccountSurfaces";
import { selectedAccount } from "../../account-access";
import type { AccountAccess } from "../../use-account-access";
import type { Config, Session } from "../../types";
import { nextAccountName } from "../../account-names";
import { touchDevice, Working } from "./AccountFlowParts";
import { ChangePin } from "./ChangePin";
import { appShell, iPhoneApp } from "../../platform/shell";
import { CreateAccountFlow, RecoveryFileSteps } from "./CreateAccountFlow";
import { RestoreAccountFlow } from "./RestoreAccountFlow";
import { AccountWelcomeChoices, UnlockAccount } from "./UnlockAccount";
import { ChangePassword, PasswordCheck } from "./ManageAccess";
import { AutoBackupFlow } from "./AutoBackupFlow";
import {
  PasskeySetup,
  notePasskeyOffered,
  passkeyOffered,
  unlockWithPasskeyLabel,
  usePasskeySupport,
} from "./PasskeyUnlock";
import { readAccessRecord } from "../../private-account";
import { accountLabel } from "../../saved-accounts";
import { heldDeviceKey, type DeviceKey } from "../../account-session";
import { en, say, t } from "../../../../shared/i18n/core";
import "./account-dock.css";

/** The SEAL app's account transfer by QR codes (AccountTransfer.tsx); never in the website. */
const ShareAccountFlow =
  import.meta.env.VITE_SHELL === "app"
    ? lazy(() =>
        import("./AccountTransfer").then((module) => ({
          default: module.ShareAccountFlow,
        })),
      )
    : undefined;

export type AccountPanel =
  | "open"
  | "create"
  | "restore"
  | "change-password"
  | "pin"
  | "check-password"
  | "backup"
  | "restore-backup"
  | "recovery-file"
  | "passkey"
  | "passkey-offer"
  | "share";

const titles: Record<AccountPanel, [string, string?]> = {
  open: [en("Your private account")],
  create: [en("Create your account")],
  restore: [
    en("Restore your account"),
    en("Your recovery words, on any device or SEAL site."),
  ],
  pin: [en("Account PIN")],
  "change-password": [en("Change device password")],
  "check-password": [en("Do you still know your device password?")],
  backup: [
    en("Back up automatically"),
    en("Encrypted with your recovery words."),
  ],
  "restore-backup": [
    en("Restore your account"),
    en("Your recovery words find your backup."),
  ],
  "recovery-file": [en("Your recovery file")],
  // Named for the platform where it is known ("Unlock with Face ID").
  passkey: [en("Unlock with passkey")],
  "passkey-offer": [en("Unlock with passkey")],
  share: [en("Share to another device"), en("By QR codes, with no network.")],
};

/** Account steps share the dock, except the iPhone lock screen, which owns the page. */
export function AccountDock({
  config,
  access,
  panel,
  lockScreen = false,
  returnToClaim = false,
  setPanel,
  beforeMerge,
  onOpened,
  unlockOnPage = false,
}: {
  config: Config;
  access: AccountAccess;
  panel: AccountPanel | undefined;
  lockScreen?: boolean;
  /** Return directly to a pending Sepolia payment after creating the account. */
  returnToClaim?: boolean;
  setPanel: (panel: AccountPanel | undefined) => void;
  /** Clears in-flight reviews before a restore merges into the open account. */
  beforeMerge: () => void;
  onOpened?: (session: Session) => void;
  /** The locked Overview has the unlock form: "open" shows there, and the account picked stays. */
  unlockOnPage?: boolean;
}) {
  const [busy, setBusy] = useState(false);
  const [created, setCreated] = useState(false);
  const [editingWords, setEditingWords] = useState(false);
  useEffect(() => {
    if (panel !== "create") {
      setCreated(false);
      setEditingWords(false);
    }
  }, [panel]);
  const phone = usePhoneLayout();
  const passkeys = usePasskeySupport();
  /** A file picked on the unlock screen, carried into the restore steps. */
  const [restoreFile, setRestoreFile] = useState<File>();
  const [restoreWords, setRestoreWords] = useState<string>();
  // Used once: a restore opened later (from Settings, say) starts empty.
  useEffect(() => {
    if (panel !== "restore") {
      setRestoreFile(undefined);
      setRestoreWords(undefined);
    }
  }, [panel]);
  // An account picked in the switcher is for this unlock only.
  const { prefer } = access;
  useEffect(() => {
    if (panel !== "open" && !unlockOnPage) prefer(undefined);
  }, [panel, prefer, unlockOnPage]);
  if (!panel || (unlockOnPage && panel === "open")) return null;
  const session = access.session;
  const close = () => {
    if (busy) return;
    if (panel === "create" && editingWords) setEditingWords(false);
    else setPanel(undefined);
  };
  /**
   * The end of creating or restoring an account: where this browser can, passkey unlock is offered
   * once for it, while the device password typed for it is still held.
   */
  const finish = () => {
    const open = access.session;
    if (
      iPhoneApp() ||
      !passkeys ||
      !open?.vault.access ||
      passkeyOffered(open.address)
    )
      return setPanel(undefined);
    notePasskeyOffered(open.address);
    void readAccessRecord(open.address)
      .then((record) =>
        setPanel(record && !record.passkey ? "passkey-offer" : undefined),
      )
      .catch(() => setPanel(undefined));
  };
  const opened = async (
    next: Session,
    vaultKey: Uint8Array,
    device?: DeviceKey,
  ) => {
    await access.opened(next, vaultKey, device);
    onOpened?.(next);
  };
  /** The device password's key, while an account is unlocked: new accounts take it, no password. */
  const device = session?.vault.access ? heldDeviceKey() : null;
  // If the browser really locked while a PDF was open, ask for the
  // account again instead of leaving a disabled download on screen.
  const resumeRecovery =
    !appShell &&
    access.state === "locked" &&
    !session &&
    (panel === "recovery-file" || (panel === "create" && created));
  const needsSession =
    panel === "change-password" ||
    panel === "check-password" ||
    panel === "pin" ||
    panel === "backup" ||
    panel === "recovery-file" ||
    panel === "passkey" ||
    panel === "passkey-offer";
  if (needsSession && !session?.vault.access && !resumeRecovery) return null;
  /** Another account is open in this tab: unlocking one of the others switches to it. */
  const switching = session?.vault.access ? session.address : undefined;
  const unlockable = access.accounts.filter(
    (account) => account.id !== switching,
  );
  const openName = accountLabel(access.accounts, switching);
  const mobileUnlock = phone && panel === "open" && unlockable.length > 0;
  // Keep the same options when a phone rotates. A narrow desktop window is still a desktop. The
  // SEAL app, on a Mac too, leads with Face ID or Touch ID; a password is the person's choice.
  const mobileSignup =
    panel === "create" &&
    (appShell ||
      (touchDevice() &&
        /iPhone|iPod|Android.*Mobile/.test(navigator.userAgent)));
  const noPassword = unlockable.some(
    (account) => account.passkeyOnly || account.hasPin,
  );
  const [title, subtitle] =
    panel === "open" && !unlockable.length
      ? [
          t("Your private account"),
          t("Create one, or restore a file you saved."),
        ]
      : panel === "open" && switching && noPassword
        ? [t("Switch account"), ""]
        : panel === "open" && switching
          ? [
              t("Switch account"),
              openName === undefined
                ? t(
                    "It still has a password of its own. Enter it once; from then on your device password opens it. The open account stays one click away.",
                  )
                : t(
                    "It still has a password of its own. Enter it once; from then on your device password opens it. {account} stays one click away.",
                    { account: openName },
                  ),
            ]
          : panel === "passkey" || panel === "passkey-offer"
            ? [unlockWithPasskeyLabel(), ""]
            : panel === "open"
              ? [
                  t("Unlock your account"),
                  t(
                    "Your account is saved on this device. Enter your device password to decrypt it.",
                  ),
                ]
              : [say(titles[panel][0]), say(titles[panel][1] ?? "")];
  const saved = selectedAccount(config);
  const preferred =
    access.preferred ?? (saved?.kind === "private" ? saved.address : undefined);
  const unlock = (
    <UnlockAccount
      key={preferred}
      phone={lockScreen || phone}
      config={config}
      accounts={unlockable}
      preferred={preferred}
      lockScreen={lockScreen}
      onBusy={setBusy}
      claim={access.claim}
      onUnlocked={async (next, key, unlockedWith) => {
        await opened(next, key, unlockedWith);
        setPanel(resumeRecovery ? "recovery-file" : undefined);
      }}
      create={() => setPanel("create")}
      restore={(file) => {
        setRestoreFile(file);
        setPanel("restore");
      }}
      restoreBackup={() => setPanel("restore-backup")}
    />
  );
  if (resumeRecovery) {
    return (
      <Modal
        title={t("Unlock your account")}
        close={close}
        locked={busy}
        compact
        className="account-dock"
      >
        {unlock}
      </Modal>
    );
  }
  if (lockScreen && panel === "open") {
    return (
      <section
        className="account-lock account-dock mobile-unlock"
        data-theme="blue"
        aria-label={t("Unlock your account")}
      >
        {access.removing ? (
          <Working label={en("Removing…")} />
        ) : (
          <>
            {access.error && <p role="alert">{say(access.error)}</p>}
            {unlockable.length > 0 && unlock}
            <RestoreAccountButton
              disabled={busy}
              onClick={() => setPanel("restore")}
            />
          </>
        )}
      </section>
    );
  }
  return (
    <Modal
      key={panel}
      title={
        panel === "create" && editingWords
          ? t("Recovery words")
          : panel === "create" && created
            ? t("Your account is ready")
            : title
      }
      subtitle={
        panel === "open" && ((mobileUnlock && !switching) || noPassword)
          ? undefined
          : subtitle
      }
      close={close}
      locked={busy}
      pointerHighlight={panel === "create" || panel === "restore"}
      compact
      stable
      className={mobileUnlock ? "account-dock mobile-unlock" : "account-dock"}
    >
      {panel === "open" &&
        (unlockable.length ? (
          unlock
        ) : (
          <AccountWelcomeChoices
            create={() => setPanel("create")}
            restore={() => setPanel("restore")}
            restoreBackup={() => setPanel("restore-backup")}
          />
        ))}
      {panel === "create" && (
        <CreateAccountFlow
          config={config}
          editingWords={editingWords}
          setEditingWords={setEditingWords}
          device={device}
          hasDevicePassword={access.accounts.some(
            (account) => !account.passkeyOnly && !account.hasPin,
          )}
          mobilePasskeys={mobileSignup ? passkeys : false}
          nextName={nextAccountName(access.accounts)}
          open={session}
          restore={(words) => {
            setRestoreWords(words);
            setPanel("restore");
          }}
          onBusy={setBusy}
          onCreated={async (...args) => {
            await opened(...args);
            if (returnToClaim) setPanel(undefined);
            else setCreated(true);
          }}
          done={finish}
        />
      )}
      {panel === "recovery-file" && session && (
        <div className="account-flow">
          <RecoveryFileSteps
            key={session.address}
            config={config}
            session={session}
            onBusy={setBusy}
            done={() => setPanel(undefined)}
            start={session.vault.recoverySavedAt ? 1 : 0}
          />
        </div>
      )}
      {(panel === "restore" || panel === "restore-backup") && (
        <RestoreAccountFlow
          config={config}
          device={device}
          current={session}
          onBusy={setBusy}
          beforeMerge={beforeMerge}
          onRestored={opened}
          initialFile={panel === "restore" ? restoreFile : undefined}
          initialWords={panel === "restore" ? restoreWords : undefined}
          done={finish}
        />
      )}
      {panel === "share" && session && ShareAccountFlow && (
        <Suspense fallback={null}>
          <ShareAccountFlow
            session={session}
            onBusy={setBusy}
            done={() => setPanel(undefined)}
          />
        </Suspense>
      )}
      {panel === "backup" && session && (
        <AutoBackupFlow
          session={session}
          onBusy={setBusy}
          done={() => setPanel(undefined)}
        />
      )}
      {panel === "change-password" && session && (
        <ChangePassword
          session={session}
          onBusy={setBusy}
          done={() => setPanel(undefined)}
        />
      )}
      {(panel === "passkey" || panel === "passkey-offer") && session && (
        <PasskeySetup
          session={session}
          offer={panel === "passkey-offer"}
          onBusy={setBusy}
          done={() => setPanel(undefined)}
        />
      )}
      {panel === "pin" && session && (
        <ChangePin
          session={session}
          key={session.address}
          onBusy={setBusy}
          done={() => {
            void access.refreshAccounts();
            setPanel(undefined);
          }}
        />
      )}
      {panel === "check-password" && session && (
        <PasswordCheck
          session={session}
          onBusy={setBusy}
          done={() => setPanel(undefined)}
        />
      )}
    </Modal>
  );
}

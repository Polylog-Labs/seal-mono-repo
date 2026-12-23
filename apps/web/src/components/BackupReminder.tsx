import { CloseLabel } from "./CloseLabel";
import { useEffect, useId, useState, type ReactNode } from "react";
import { CloudUpload, FileDown, FolderOpen, Info, Share } from "lucide-react";
import {
  forgetBackupRecord,
  hasRecoveryContent,
  recoveryDigest,
} from "../account-backup-status";
import { kickAutoBackup } from "../account-auto-backup";
import {
  chooseBackupFolder,
  folderBackupSupported,
} from "../account-folder-backup";
import { appShell } from "../platform/shell";
import { useBackupNeed } from "../backup-need";
import { browserNotice, type BrowserNotice } from "../browser-support";
import { downloadAccountFile, accountError } from "./account/account-actions";
import type { Session } from "../types";
import { dateLocale, say, t } from "../../../shared/i18n/core";
import { Rich } from "../../../shared/i18n/Rich";
import "./safari-notice.css";

const TIP_DISMISSED = "seal:webkit-notice-dismissed:v1";
const LATER = "seal:backup-reminder-later:v1:";

function readStored(key: string) {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}
function store(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* Hidden for this visit only. */
  }
}

/**
 * Ask for a fresh
 * account file when the account holds something a restore from the words alone could miss and
 * no backup holds it as it is now, in any browser. "Later" hides it until the account changes
 * again. In a WebKit tab (Safari, any iPhone browser) the wording is firmer and offers the Home
 * Screen, whose app keeps its own storage; with nothing to back up there, only that tip shows.
 */
export function BackupReminder({
  session,
  openBackup,
}: {
  session: Session | null;
  /** Opens the automatic backup setup in the account dock. */
  openBackup?: () => void;
}) {
  const { backup, automaticOff, refresh } = useBackupNeed(session);
  const notice = browserNotice();
  const [later, setLater] = useState(() =>
    session ? readStored(LATER + session.address) : null,
  );
  const [tipDismissed, setTipDismissed] = useState(() =>
    Boolean(readStored(TIP_DISMISSED)),
  );
  useEffect(() => {
    setLater(session ? readStored(LATER + session.address) : null);
  }, [session?.address]);
  const vault = session?.vault;
  const digest = backup && vault ? recoveryDigest(vault) : undefined;
  const due =
    session &&
    vault &&
    backup &&
    (backup.kind === "outdated" || hasRecoveryContent(vault)) &&
    later !== digest;
  if (due)
    return (
      <BackupCard
        session={session}
        last={backup.kind === "none" ? undefined : backup.savedAt}
        notice={notice}
        openBackup={automaticOff ? openBackup : undefined}
        saved={refresh}
        later={() => {
          store(LATER + session.address, digest!);
          setLater(digest!);
        }}
      />
    );
  if (notice && !tipDismissed)
    return (
      <Reminder
        className="webkit-notice"
        label={t("Browser storage notice")}
        role="complementary"
      >
        <Info size={16} aria-hidden="true" className="webkit-notice-icon" />
        <div className="webkit-notice-body">
          {say(notice.message)} <HomeScreenSteps notice={notice} />
        </div>
        <button
          type="button"
          className="webkit-notice-close"
          aria-label={t("Dismiss browser storage notice")}
          onClick={() => {
            setTipDismissed(true);
            store(TIP_DISMISSED, String(Date.now()));
          }}
        >
          <CloseLabel size={16} dismiss />
        </button>
      </Reminder>
    );
  return null;
}

function BackupCard({
  session,
  last,
  notice,
  openBackup,
  saved,
  later,
}: {
  session: Session;
  last?: number;
  notice?: BrowserNotice;
  openBackup?: () => void;
  saved: () => void;
  later: () => void;
}) {
  const [working, setWorking] = useState(false);
  const [error, setError] = useState("");
  // App copies are automatic. Only browsers offer a folder picker.
  const folder = !appShell && folderBackupSupported();
  async function run(action: () => Promise<void>) {
    if (working) return;
    setWorking(true);
    setError("");
    try {
      await action();
      saved();
    } catch (failure) {
      if (!(failure instanceof Error && failure.name === "AbortError"))
        setError(accountError(failure));
    } finally {
      setWorking(false);
    }
  }
  const when = last
    ? t("Last backup {date}.", {
        date: new Date(last).toLocaleDateString(dateLocale(), {
          dateStyle: "medium",
        }),
      })
    : t("No backup from this device yet.");
  return (
    <Reminder
      className="backup-nudge"
      label={t("Backup reminder")}
      role="status"
    >
      <FileDown size={18} aria-hidden="true" />
      <div className="backup-nudge-text">
        <strong>{t("Back up your account file")}</strong>
        <div className="backup-nudge-message">
          {when}{" "}
          {notice ? (
            <>
              {notice.safari
                ? t(
                    "Safari can clear this site’s data after 7 days without a visit.",
                  )
                : t(
                    "This browser can clear this site’s data after 7 days without a visit.",
                  )}{" "}
              <HomeScreenSteps notice={notice} />
            </>
          ) : (
            t(
              "This encrypted copy saves payment records your 24 words alone can’t restore.",
            )
          )}
        </div>
        {error && <p className="backup-nudge-error">{say(error)}</p>}
        <div className="backup-nudge-actions">
          <button
            type="button"
            className="button primary small-button"
            disabled={working}
            onClick={() => void run(() => downloadAccountFile(session))}
          >
            {working
              ? t("Saving…")
              : appShell
                ? t("Save a copy")
                : t("Download")}
          </button>
          {folder ? (
            <button
              type="button"
              className="button secondary small-button"
              disabled={working}
              onClick={() =>
                void run(async () => {
                  await chooseBackupFolder(session.address);
                  forgetBackupRecord(session.address, "folder");
                  kickAutoBackup(session, "folder", true);
                })
              }
            >
              <FolderOpen size={15} aria-hidden="true" />{" "}
              {t("Auto-save to a folder")}
            </button>
          ) : (
            openBackup && (
              <button
                type="button"
                className="button secondary small-button"
                disabled={working}
                onClick={openBackup}
              >
                <CloudUpload size={15} aria-hidden="true" />{" "}
                {t("Turn on auto-backup")}
              </button>
            )
          )}
          <button
            type="button"
            className="text-button backup-nudge-later"
            disabled={working}
            onClick={later}
          >
            {t("Later")}
          </button>
        </div>
      </div>
    </Reminder>
  );
}

function HomeScreenSteps({ notice }: { notice: BrowserNotice }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const mac = notice.device === "mac";
  return (
    <>
      <button
        type="button"
        className="webkit-notice-link"
        aria-expanded={open}
        aria-controls={id}
        onClick={() => setOpen(!open)}
      >
        {mac ? t("Add SEAL to your Dock") : t("Add SEAL to your Home Screen")}
      </button>
      {open && (
        <ol id={id} className="webkit-notice-steps">
          {mac ? (
            <>
              <li>
                {t("In Safari’s menu bar, choose File, then Add to Dock.")}
              </li>
              <li>{t("Click Add, then open SEAL from the Dock.")}</li>
            </>
          ) : (
            <>
              <li>
                <Rich
                  text="Tap Share <icon>(the square with an arrow)</icon> in the browser’s toolbar."
                  tags={{
                    icon: (label) => <Share size={14} aria-label={label} />,
                  }}
                />
              </li>
              <li>
                {t("Choose Add to Home Screen (scroll down if it’s hidden).")}
              </li>
              <li>{t("Tap Add, then open SEAL from its new icon.")}</li>
            </>
          )}
          <li>
            {t(
              "The app uses separate storage. Restore your account there once with your 24 words or recovery PDF.",
            )}
          </li>
        </ol>
      )}
    </>
  );
}

/** In the page on phones and Mac, floating in the bottom corner on desktop web. */
function Reminder({
  className,
  label,
  role,
  children,
}: {
  className: string;
  label: string;
  role: "status" | "complementary";
  children: ReactNode;
}) {
  const Tag = role === "status" ? "div" : "aside";
  return (
    <Tag
      className={`storage-reminder ${className}`}
      role={role === "status" ? "status" : undefined}
      aria-label={label}
    >
      {children}
    </Tag>
  );
}

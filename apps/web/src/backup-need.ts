import {
  backupCurrent,
  backupState,
  useBackupState,
  type BackupState,
} from "./account-backup-status";
import {
  BACKUP_FULL_WARNING,
  useAutoBackupStatus,
  type AutoBackupStatus,
} from "./account-auto-backup";
import type { Session } from "./types";

const DAY = 86_400_000;
const running = (state: string) =>
  ["waiting", "saving", "saved"].includes(state);

/**
 * Whether the account needs a fresh backup, decided once for the bell and the
 * page reminder. No reminder while any backup holds the account as it is now
 * (file, automatic or folder), or an automatic backup is running and will
 * catch up by itself. An automatic backup the account no longer fits never
 * catches up: it is reported at once (`space`).
 */
export function backupNeed(
  session: Session | null | undefined,
  auto: AutoBackupStatus,
  now = Date.now(),
) {
  const state = backupState(session);
  const relayer = backupState(session, "relayer");
  const tooLarge = auto.relayer.state === "retrying" && !!auto.relayer.tooLarge;
  const covered =
    backupCurrent(session) ||
    running(auto.relayer.state) ||
    running(auto.folder.state) ||
    (auto.relayer.state === "retrying" &&
      !tooLarge &&
      relayer.kind !== "none" &&
      now - relayer.savedAt < DAY);
  const backup: BackupState | undefined =
    session?.vault.access &&
    !covered &&
    (state.kind === "outdated" || state.kind === "none")
      ? state
      : undefined;
  const filled =
    auto.relayer.state === "saved" ? (auto.relayer.filled ?? 0) : 0;
  return {
    backup,
    covered,
    /** Automatic relayer backup is off here, so it can be offered. */
    automaticOff: auto.relayer.state === "off",
    /**
     * The automatic backup's fixed size: `full` once the account no longer fits it, `nearly`
     * from BACKUP_FULL_WARNING of it, with how much the last copy `filled` (0 to 1).
     */
    space: tooLarge
      ? ("full" as const)
      : filled >= BACKUP_FULL_WARNING
        ? ("nearly" as const)
        : undefined,
    filled,
  };
}

export function useBackupNeed(session: Session | null | undefined) {
  // Renders again when a save or a backup changes what `backupNeed` reads.
  const { refresh } = useBackupState(session);
  const auto = useAutoBackupStatus(session);
  return { ...backupNeed(session, auto), auto, refresh };
}

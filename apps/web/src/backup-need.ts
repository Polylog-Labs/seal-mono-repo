import { useBackupState, type BackupState } from "./account-backup-status";
import { useAutoBackupStatus } from "./account-auto-backup";
import type { Session } from "./types";

const DAY = 86_400_000;
const running = (state: string) =>
  ["waiting", "saving", "saved"].includes(state);

/**
 * Whether the account needs a fresh backup, decided once for the bell and the
 * page reminder. No reminder while any backup holds the account as it is now
 * (file, automatic or folder), or an automatic backup is running and will
 * catch up by itself.
 */
export function useBackupNeed(session: Session | null | undefined) {
  const { state, relayer, current, refresh } = useBackupState(session);
  const auto = useAutoBackupStatus(session);
  const covered =
    current ||
    running(auto.relayer.state) ||
    running(auto.folder.state) ||
    (auto.relayer.state === "retrying" &&
      relayer.kind !== "none" &&
      Date.now() - relayer.savedAt < DAY);
  const backup: BackupState | undefined =
    session?.vault.access &&
    !covered &&
    (state.kind === "outdated" || state.kind === "none")
      ? state
      : undefined;
  return {
    backup,
    covered,
    auto,
    /** Automatic relayer backup is off here, so it can be offered. */
    automaticOff: auto.relayer.state === "off",
    refresh,
  };
}

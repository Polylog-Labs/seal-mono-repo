import { en } from "../../shared/i18n/core";
import { initializeAccountStorage } from "./account-storage";
import { scopeAccountKeyCache } from "./account-key-cache";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import type { Config, Session } from "./types";
import {
  openSavedAccount,
  accountLockReleased,
  breakAccountLock,
  isAccountSaving,
  onAccountLockLost,
} from "./storage";
import {
  accountStorageKey,
  isDeviceRemembered,
  watchDeviceAccess,
  deviceGeneration,
} from "./device-unlock";
import {
  rememberAccount,
  selectedAccount,
  type AccountAccessState,
} from "./account-access";
import {
  openPrivateAccount,
  openWithDeviceKey,
  openWithPasskey,
  readAccessRecord,
  renamePrivateAccount,
} from "./private-account";
import {
  listSavedAccounts,
  saveAccountProfile,
  type SavedAccount,
} from "./account-profile";
import { clearAccountData, removeAccountFromDevice } from "./account-clear";
import { iPhoneApp } from "./platform/shell";
import type { RemovalVerification } from "./account-removal";
import {
  accountLabel,
  publishAccounts,
  publishOpenAccount,
  switchBusyMessage,
} from "./saved-accounts";
import {
  forgetUnlock,
  heldDeviceKey,
  holdDeviceKey,
  lockEverywhere,
  onUnlockDropped,
  rememberUnlock,
  type DeviceKey,
  resumeUnlock,
  askForUnlock,
  unlockedAccountId,
  watchActivity,
} from "./account-session";
import { persistStorage } from "./browser-support";
import { awaitingFirstFrame } from "./platform/FirstFrame";
import { untilAborted } from "./until-aborted";

/** Identify a single saved Face ID account before revealing the interface.
 * Merely checking availability must never start a biometric prompt. */
async function launchFaceId(config: Config, accounts: SavedAccount[]) {
  if (import.meta.env.VITE_SHELL !== "app") return;
  const selected = selectedAccount(config);
  const account =
    accounts.length === 1
      ? accounts[0]
      : accounts.find(
          (entry) =>
            selected?.kind === "private" && entry.id === selected.address,
        );
  if (!account) return;
  const record = await readAccessRecord(account.id);
  if (!record?.passkey) return;
  const native = await import("./platform/native");
  if ((await native.nativeInfo()).os !== "ios") return;
  const status = await native.biometricStatus().catch(() => null);
  if (status?.ready && status.method === "Face ID")
    return { id: account.id, passkey: record.passkey };
}

/** How often an open account checks that its unlock still counts (the auto-lock delay, a Lock elsewhere). */
const UNLOCK_CHECK_MS = 15_000;
/** How long a tab holding the account has to answer "let go"; one that doesn't is frozen or gone. */
const HANDOFF_REPLY_MS = 1000;
const OPEN_ELSEWHERE = en("This account is now open in another tab.");
/** Tabs of this site tell each other when an account is added, renamed or removed. */
const DIRECTORY = "seal:account-directory";

/**
 * Local account lifetime, independent of any wallet or RPC. Private accounts
 * open with their password or passkey. The unlock lasts until the person stops
 * using SEAL (account-session): a reload, a new tab or moving around the app
 * keeps it; the auto-lock delay with no sign of the person in any tab, closing
 * every tab, quitting the browser, a new release, or Lock (in any tab) ends it.
 */
export function useAccountAccess(
  config: Config,
  canYield: () => boolean = () => true,
  beforeYield: () => void = () => {},
) {
  const [session, renderSession] = useState<Session | null>(null);
  const [state, setState] = useState<AccountAccessState>("opening-local");
  const [error, setError] = useState("");
  const [accounts, setAccounts] = useState<SavedAccount[]>([]);
  /** The account the next unlock is for, chosen in the switcher. */
  const [preferred, setPreferred] = useState<string>();
  const current = useRef<Session | null>(null);
  const generation = useRef(0);
  const opening = useRef(false);
  const launch = useRef(!location.hash && !location.search);
  const [faceIdPending, setFaceIdPending] = useState(false);
  const [removing, setRemoving] = useState(false);
  const paused = useRef(false);
  const handoffChannel = useRef<BroadcastChannel | null>(null);
  const canYieldRef = useRef(canYield);
  canYieldRef.current = canYield;
  const beforeYieldRef = useRef(beforeYield);
  beforeYieldRef.current = beforeYield;
  const suspend = useCallback(() => {
    paused.current = true;
    generation.current++;
  }, []);
  const mounted = useRef(false);
  const retryLatest = useRef<() => void>(() => {});
  const refreshAccounts = useCallback(async () => {
    const list = await listSavedAccounts().catch(() => []);
    if (mounted.current) {
      setAccounts(list);
      publishAccounts(list);
    }
    return list;
  }, []);
  const accountsRef = useRef(accounts);
  accountsRef.current = accounts;
  const directory = useRef<BroadcastChannel | null>(null);
  /** This tab changed the saved accounts: the others list them again. */
  const announce = useCallback(() => {
    try {
      directory.current?.postMessage("changed");
    } catch {
      /* A closed channel: the other tabs read the list on their next focus. */
    }
  }, []);
  useEffect(() => {
    if (typeof BroadcastChannel === "undefined") return;
    const channel = new BroadcastChannel(DIRECTORY);
    directory.current = channel;
    channel.onmessage = () => void refreshAccounts();
    return () => {
      directory.current = null;
      channel.close();
    };
  }, [refreshAccounts]);
  /**
   * Nothing in the open account is proving, submitting or saving, so another account can take its
   * place in this tab. The same rule as the auto-lock and the tab handoff.
   */
  const canSwitch = useCallback(() => {
    const open = current.current;
    return (
      !open || (canYieldRef.current() && !isAccountSaving(open.storageKey))
    );
  }, []);
  const setSession = useCallback(
    (next: Session | null) => {
      if (next && next.deviceGeneration !== deviceGeneration(next.storageKey)) {
        next.releaseLock?.();
        throw new Error(
          "Device access was revoked. Recover access explicitly.",
        );
      }
      generation.current++;
      if (current.current !== next) current.current?.releaseLock?.();
      scopeAccountKeyCache(next?.locked ? undefined : next?.vault);
      if (next?.locked) {
        // Another tab took the account over while this one was opening it.
        current.current = null;
        renderSession(null);
        paused.current = true;
        setState("in-use-elsewhere");
        setError(OPEN_ELSEWHERE);
        return;
      }
      current.current = next;
      renderSession(next);
      setState(next ? "ready" : "closed");
      setError("");
      if (next) {
        paused.current = false;
        rememberAccount(config, next);
      }
    },
    [config],
  );
  /**
   * A flow just unlocked or created an account: open it and hold its key in memory, with the
   * device password's key (`device`) that opens the other accounts too.
   */
  const opened = useCallback(
    async (next: Session, vaultKey: Uint8Array, device?: DeviceKey) => {
      try {
        // Another account is open here: it locks in this tab, unless its work isn't done.
        const open = current.current;
        if (
          open &&
          open !== next &&
          open.address !== next.address &&
          !canSwitch()
        )
          throw new Error(
            switchBusyMessage(accountLabel(accountsRef.current, open.address)),
          );
        // One resumable account per tab, which takes the last one's place; other tabs keep theirs.
        // The device password's key stays for accounts sharing that password.
        const attempt = generation.current;
        await rememberUnlock(next.address, vaultKey);
        if (
          attempt !== generation.current ||
          unlockedAccountId() !== next.address
        )
          throw new Error(
            "Account opening was interrupted. Open your account again.",
          );
        if (device) holdDeviceKey(device);
      } catch (error) {
        // Never keep a lock for a session that didn't open: it would read as "another tab".
        next.releaseLock?.();
        throw error;
      } finally {
        vaultKey.fill(0);
      }
      setSession(next);
      void refreshAccounts().then(announce);
      // An account now lives here: ask the browser not to evict it (Safari's 7-day rule spares
      // Home Screen apps; Chromium grants engaged sites). Never blocks or fails the unlock.
      void persistStorage();
    },
    [setSession, refreshAccounts, canSwitch, announce],
  );
  /**
   * Closes the open account in this tab. `everywhere` is the Lock button: every account, in every
   * tab, at once. Otherwise only this tab forgets it (its unlock already ended, or it is removed).
   */
  const close = useCallback(
    async (everywhere: boolean) => {
      const account = current.current;
      generation.current++;
      paused.current = true;
      current.current?.releaseLock?.();
      current.current = null;
      scopeAccountKeyCache();
      renderSession(null);
      if (everywhere) await lockEverywhere().catch(() => {});
      else {
        const id = account?.vault.access
          ? account.address
          : unlockedAccountId();
        if (id) await forgetUnlock(id).catch(() => {});
      }
      const list = await refreshAccounts();
      setState(list.length ? "locked" : "closed");
      setError("");
      paused.current = false;
    },
    [refreshAccounts],
  );
  const lock = useCallback(() => close(true), [close]);
  const retry = useCallback(async () => {
    if (current.current || opening.current || paused.current || config.preview)
      return;
    opening.current = true;
    const attempt = ++generation.current;
    try {
      await initializeAccountStorage();
      const list = await refreshAccounts();
      // A new or reloaded tab takes the unlock another tab or the unlock worker of this build
      // holds, if the person is still here.
      await askForUnlock();
      const resumable = unlockedAccountId();
      const record = resumable
        ? await readAccessRecord(resumable).catch(() => null)
        : null;
      const key = record ? await resumeUnlock(record.id) : null;
      if (record && key) {
        setState("opening-local");
        const next = await openPrivateAccount(config, record, key);
        if (attempt !== generation.current) {
          next.releaseLock?.();
          return;
        }
        setSession(next);
        return;
      }
      if (attempt !== generation.current) return;
      // Only the first local read can prompt. A cancellation, explicit lock,
      // focus change or return from Sandbox must never trigger a second prompt.
      const first = launch.current;
      launch.current = false;
      if (
        import.meta.env.VITE_SHELL === "app" &&
        first &&
        list.length &&
        awaitingFirstFrame()
      ) {
        // Bound device discovery, never the person's time to answer Face ID.
        const account = await untilAborted(
          launchFaceId(config, list),
          AbortSignal.timeout(1500),
        ).catch(() => undefined);
        if (attempt !== generation.current) return;
        if (account && awaitingFirstFrame() && !document.hidden) {
          setFaceIdPending(true);
          try {
            const result = await openWithPasskey(
              config,
              account.id,
              account.passkey,
            );
            if (attempt !== generation.current) {
              result.vaultKey.fill(0);
              result.session.releaseLock?.();
              return;
            }
            await opened(result.session, result.vaultKey);
            return;
          } catch {
            // The lock screen offers the PIN and a manual biometric retry.
          } finally {
            setFaceIdPending(false);
          }
        }
      }
      // Local test personas keep their device-held key (local chains only).
      const persona = config.local ? selectedAccount(config) : null;
      if (
        persona &&
        !persona.kind &&
        isDeviceRemembered(accountStorageKey(config, persona.address))
      ) {
        setState("opening-local");
        const next = await openSavedAccount(
          config,
          persona.address,
          persona.name,
        );
        if (attempt !== generation.current) {
          next.releaseLock?.();
          return;
        }
        setSession(next);
        return;
      }
      if (attempt === generation.current)
        setState(list.length ? "locked" : "closed");
    } catch (e) {
      if (attempt !== generation.current) return;
      const message =
        e instanceof Error
          ? e.message
          : en("Saved account access is unavailable.");
      setError(message);
      setState(
        message.includes("another tab") ? "in-use-elsewhere" : "storage-error",
      );
    } finally {
      opening.current = false;
      if (mounted.current && attempt !== generation.current && !current.current)
        queueMicrotask(() => retryLatest.current());
    }
  }, [config, setSession, refreshAccounts, opened]);
  useLayoutEffect(() => {
    retryLatest.current = () => void retry();
  }, [retry]);
  // A relayer answering in the background updates the configuration, even
  // after the account is on screen. Keep the local account and its lock
  // alive across discovery. Reopen only when its deployment or endpoints
  // change, and use the latest configuration on focus and on return.
  useEffect(() => {
    mounted.current = true;
    watchActivity();
    // A StrictMode remount reopens from the key still held in memory.
    paused.current = false;
    const show = () => retryLatest.current();
    show();
    const hide = (next: AccountAccessState = "closed") => {
      generation.current++;
      current.current?.releaseLock?.();
      current.current = null;
      scopeAccountKeyCache();
      renderSession(null);
      setState(next);
    };
    const leave = () => hide();
    // Leaving the page (a reload, a navigation, the back/forward cache) closes the account here
    // and drops the key from memory (account-session); the next load asks the other tabs and the
    // unlock worker for it, while the person is still around.
    window.addEventListener("pagehide", leave);
    window.addEventListener("pageshow", show);
    window.addEventListener("focus", show);
    return () => {
      mounted.current = false;
      // A remount (StrictMode's rehearsal, a new configuration) opens it again at once: until
      // then it reads as opening, never as closed or locked.
      hide("opening-local");
      window.removeEventListener("pagehide", leave);
      window.removeEventListener("pageshow", show);
      window.removeEventListener("focus", show);
    };
  }, [
    config.chainId,
    config.deploymentId,
    config.pool,
    config.local,
    config.preview,
    config.rpcUrl,
    config.relayerUrl,
  ]);
  // Every place that names an account knows which one is open here. Its profile (main address
  // and identicon) is saved for when it is locked.
  useEffect(() => {
    const open = session?.vault.access ? session : null;
    publishOpenAccount(open?.address);
    if (!open) return;
    setPreferred(undefined);
    void saveAccountProfile(open)
      .then((changed) => {
        if (changed) void refreshAccounts().then(announce);
      })
      .catch(() => {});
  }, [session, refreshAccounts, announce]);
  useEffect(
    () =>
      session
        ? watchDeviceAccess(session.storageKey, () => setSession(null))
        : undefined,
    [session, setSession],
  );
  // Auto-lock: only time with no sign of the person counts (no pointer movement, scrolling,
  // typing, touch or focus in any SEAL tab; account-session keeps that clock). An action the person
  // waits on counts as activity until it ends (`startWork`), so the delay never runs out mid-action.
  // The account stays open while its unlock is held; once the delay or a Lock in another tab ends
  // it, the account closes here. Work in progress defers that until it is done.
  useEffect(() => {
    if (!session?.vault.access) return;
    const id = session.address;
    const check = () => {
      if (current.current !== session || unlockedAccountId() === id) return;
      if (!canYieldRef.current() || isAccountSaving(session.storageKey)) return;
      void close(false);
    };
    const timer = setInterval(check, UNLOCK_CHECK_MS);
    document.addEventListener("visibilitychange", check);
    const unsubscribe = onUnlockDropped(check);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", check);
      unsubscribe();
    };
  }, [session, close]);
  /** This tab lets the account go to another one, and says so. */
  const yieldAccount = useCallback(() => {
    beforeYieldRef.current();
    paused.current = true;
    setSession(null);
    setState("in-use-elsewhere");
    setError(OPEN_ELSEWHERE);
  }, [setSession]);
  // Another tab took the account over without asking (this tab was frozen or busy elsewhere).
  useEffect(
    () =>
      onAccountLockLost((lost) => {
        if (current.current === lost) yieldAccount();
      }),
    [yieldAccount],
  );
  useEffect(() => {
    if (typeof BroadcastChannel === "undefined") return;
    const channel = new BroadcastChannel("seal:account-handoff");
    handoffChannel.current = channel;
    channel.onmessage = async ({ data }) => {
      const target = current.current;
      if (
        !target ||
        data?.type !== "request" ||
        target.storageKey !== data.account
      )
        return;
      if (!canYieldRef.current() || isAccountSaving(target.storageKey)) {
        channel.postMessage({ type: "busy", request: data.request });
        return;
      }
      const storageKey = target.storageKey;
      yieldAccount();
      await accountLockReleased(storageKey);
      if (handoffChannel.current === channel)
        channel.postMessage({ type: "released", request: data.request });
    };
    return () => {
      handoffChannel.current = null;
      channel.close();
    };
  }, [yieldAccount]);
  /**
   * Asks another tab holding this account to let go. False if it is saving or submitting. A tab
   * that doesn't answer (frozen or suspended in the background, as phones do) can't let go by
   * itself: its lock is taken over, and it learns so when it wakes.
   */
  const claim = useCallback(
    async (address: string) => {
      const account = accountStorageKey(config, address);
      const channel = handoffChannel.current;
      const response = !channel
        ? "silent"
        : await new Promise<string>((resolve) => {
            const request = crypto.randomUUID();
            const complete = (result: string) => {
              clearTimeout(timer);
              channel.removeEventListener("message", receive);
              resolve(result);
            };
            const receive = ({ data }: MessageEvent) => {
              if (data?.request === request && data.type !== "request")
                complete(data.type);
            };
            const timer = setTimeout(
              () => complete("silent"),
              HANDOFF_REPLY_MS,
            );
            channel.addEventListener("message", receive);
            channel.postMessage({ type: "request", request, account });
          });
      if (response === "busy") {
        setError(
          en(
            "The other tab is saving or submitting. Finish there, then open this account here.",
          ),
        );
        return false;
      }
      await breakAccountLock(account);
      return true;
    },
    [config],
  );
  /**
   * "Open in this tab". With this tab's unlock still held, the account moves here at once. Without
   * it (the auto-lock delay passed), nothing moves until the password is checked here: the answer
   * is "password", and the unlock asks the other tab to let go once the password opens it.
   */
  const openHere = async (): Promise<"opened" | "password" | "busy"> => {
    setError("");
    const saved = selectedAccount(config);
    const held = unlockedAccountId();
    const persona =
      config.local &&
      saved &&
      !saved.kind &&
      isDeviceRemembered(accountStorageKey(config, saved.address));
    const id = held && (await resumeUnlock(held)) ? held : undefined;
    if (!id && !persona) {
      paused.current = false;
      const list = await refreshAccounts();
      setState(list.length ? "locked" : "closed");
      return "password";
    }
    if (!(await claim(id ?? saved!.address))) return "busy";
    paused.current = false;
    await retry();
    return current.current ? "opened" : "password";
  };
  /** Renames a saved account; the open one's vault takes the name at once. */
  const rename = useCallback(
    async (id: string, name: string) => {
      await renamePrivateAccount(id, name, current.current);
      await refreshAccounts();
      announce();
    },
    [refreshAccounts, announce],
  );
  // On iPhone, locking unmounts the confirmation in Settings or the switcher.
  // Wait for storage and Keychain cleanup before offering another unlock.
  async function duringRemoval(
    scope: "one" | "all",
    action: () => Promise<void>,
  ) {
    const phone = iPhoneApp();
    if (phone) setRemoving(true);
    try {
      await action();
      // After clearing the device, keep the old account list covered until
      // the new document has read the empty store.
      if (scope === "all") return location.reload();
    } catch (failure) {
      if (phone && !current.current)
        setError(en("The account data could not be removed."));
      if (phone) setRemoving(false);
      throw failure;
    }
    if (phone) setRemoving(false);
  }
  async function clear(verification: RemovalVerification) {
    await verification.requireCurrent("all");
    await duringRemoval("all", async () => {
      await lock();
      await clearAccountData(verification);
    });
  }
  /**
   * Removes a saved account from this browser. The open one locks in this tab first; one open in
   * another tab is refused. Its recovery words bring it back.
   */
  const remove = useCallback(
    async (id: string, verification: RemovalVerification) => {
      await verification.requireCurrent(id);
      const open = current.current;
      if (open?.address === id) {
        if (!canSwitch())
          throw new Error(
            switchBusyMessage(accountLabel(accountsRef.current, id)),
          );
        await close(false);
        await accountLockReleased(open.storageKey);
      }
      await forgetUnlock(id).catch(() => {});
      await removeAccountFromDevice(id, verification);
      const list = await refreshAccounts();
      announce();
      if (!current.current) setState(list.length ? "locked" : "closed");
    },
    [canSwitch, close, refreshAccounts, announce],
  );
  /**
   * Switches to another account saved here with the device password's key held since the unlock:
   * nothing to type. False if nothing is held, or that account still has a password of its own
   * (from before accounts shared one): it is then asked for once.
   */
  const switchTo = useCallback(
    async (id: string) => {
      const device = heldDeviceKey();
      if (!device) return false;
      const open = current.current;
      if (open?.address === id) return true;
      if (open && !canSwitch())
        throw new Error(
          switchBusyMessage(accountLabel(accountsRef.current, open.address)),
        );
      const attempt = () => openWithDeviceKey(config, id, device);
      let result;
      try {
        result = await attempt();
      } catch (failure) {
        // Open here instead of in another tab, as an unlock does.
        if (
          !(
            failure instanceof Error && failure.message.includes("another tab")
          ) ||
          !(await claim(id))
        )
          throw failure;
        result = await attempt();
      }
      if (!result) return false;
      await opened(result.session, result.vaultKey, device);
      return true;
    },
    [config, canSwitch, claim, opened],
  );
  return {
    session,
    faceIdPending,
    setSession,
    opened,
    switchTo,
    lock,
    claim,
    accounts,
    refreshAccounts,
    state,
    error,
    retry,
    openHere,
    suspend,
    canSwitch,
    preferred,
    prefer: setPreferred,
    rename,
    removing,
    clear,
    remove: (id: string, verification: RemovalVerification) =>
      duringRemoval("one", () => remove(id, verification)),
  };
}
export type AccountAccess = ReturnType<typeof useAccountAccess>;

import { popupType } from "../../../../shared/apple-webkit";
import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
} from "react";
import { createPortal } from "react-dom";
import {
  Check,
  ChevronDown,
  Copy,
  Download,
  EllipsisVertical,
  FileUp,
  Pencil,
  Plus,
  Trash2,
} from "lucide-react";
import { selectedAccount } from "../../account-access";
import { MAX_ACCOUNT_NAME } from "../../account-names";
import { copyText } from "../../clipboard";
import {
  headerAccount,
  switchBusyMessage,
  switchStep,
  switcherRows,
} from "../../saved-accounts";
import type { AccountAccess } from "../../use-account-access";
import type { Config } from "../../types";
import { sealAddressLabel } from "../SealAddressChip";
import { AccountAvatar } from "./AccountAvatar";
import { accountError, downloadAccountFile } from "./account-actions";
import type { AccountPanel } from "./AccountDock";
import { RemovalConfirm } from "./RemovalConfirm";
import { en, say, t } from "../../../../shared/i18n/core";
import { Rich } from "../../../../shared/i18n/Rich";
import "./account-switcher.css";

type Notice = { text: string; alert?: boolean };

/**
 * The overview's account header, as in a wallet: the open account's picture
 * and name, its address under it, and a dropdown of every account saved on
 * this device. Each account has its own words and file; one device password
 * unlocks them all, so picking another one opens it at once and the one open
 * here locks in this tab. A dropdown anchored to the name, never a modal.
 */
export function AccountSwitcher({
  config,
  access,
  openPanel,
}: {
  config: Config;
  access: AccountAccess;
  openPanel: (panel: AccountPanel) => void;
}) {
  const session = access.session?.vault.access ? access.session : null;
  const openId = session?.address;
  const saved = selectedAccount(config);
  const header = headerAccount(
    access.accounts,
    openId,
    access.preferred ?? (saved?.kind === "private" ? saved.address : undefined),
  );
  const rows = switcherRows(access.accounts, openId);
  const [open, setOpen] = useState(false);
  const [menu, setMenu] = useState<string>();
  const [renaming, setRenaming] = useState<string>();
  const [draft, setDraft] = useState("");
  const [removing, setRemoving] = useState<string>();
  const [notice, setNotice] = useState<Notice>();
  const [working, setWorking] = useState(false);
  const [copied, setCopied] = useState(false);
  const [place, setPlace] = useState<{
    top: number;
    left: number;
    maxHeight: number;
  }>();
  const root = useRef<HTMLDivElement>(null);
  const avatar = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const copiedTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const id = useId();
  useEffect(() => () => clearTimeout(copiedTimer.current), []);

  function close(focusTrigger = false) {
    setOpen(false);
    setMenu(undefined);
    setRenaming(undefined);
    setRemoving(undefined);
    setNotice(undefined);
    if (focusTrigger) trigger.current?.focus({ preventScroll: true });
  }
  const items = () =>
    Array.from(
      panel.current?.querySelectorAll<HTMLElement>(
        "button:not(:disabled), input:not(:disabled)",
      ) ?? [],
    ).filter((element) => element.offsetParent !== null);
  function openWithKeyboard() {
    setOpen(true);
    // After the panel is shown: the open account's row, else the first.
    requestAnimationFrame(() =>
      (
        panel.current?.querySelector<HTMLElement>('[aria-current="true"]') ??
        items()[0]
      )?.focus(),
    );
  }

  // Under the header, moved left as far as needed to stay on screen.
  useLayoutEffect(() => {
    if (!open) return;
    const update = () => {
      const box = root.current?.getBoundingClientRect();
      const start = avatar.current?.getBoundingClientRect().left ?? box?.left;
      if (!box || start === undefined) return;
      const width = panel.current?.getBoundingClientRect().width ?? 340;
      const view = window.visualViewport;
      const startY = view?.offsetTop ?? 0;
      const bottom = startY + (view?.height ?? window.innerHeight);
      // Leave enough of the scrollable panel above the keyboard to confirm or cancel.
      const top = Math.round(
        Math.max(startY + 8, Math.min(box.bottom + 10, bottom - 236)),
      );
      setPlace({
        top,
        left: Math.round(
          Math.max(16, Math.min(start, window.innerWidth - 16 - width)),
        ),
        maxHeight: bottom - top - 16,
      });
    };
    update();
    window.visualViewport?.addEventListener("resize", update);
    window.visualViewport?.addEventListener("scroll", update);
    window.addEventListener("resize", update);
    window.addEventListener("scroll", update, { capture: true, passive: true });
    return () => {
      window.visualViewport?.removeEventListener("resize", update);
      window.visualViewport?.removeEventListener("scroll", update);
      window.removeEventListener("resize", update);
      window.removeEventListener("scroll", update, { capture: true });
    };
  }, [open, rows.length]);
  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => {
      const target = event.target as Node;
      if (![root, avatar, panel].some((part) => part.current?.contains(target)))
        close();
    };
    // Escape from anywhere, the name included; the panel's own keys come first.
    const escape = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      close(true);
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("keydown", escape);
    };
  }, [open]);

  function moveFocus(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === "Escape") {
      event.preventDefault();
      close(true);
      return;
    }
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
    // Editing a name or password keeps its caret keys.
    if ((event.target as HTMLElement).matches('input:not([type="checkbox"])'))
      return;
    const list = items();
    if (!list.length) return;
    let index = list.indexOf(event.target as HTMLElement);
    if (event.key === "Home") index = 0;
    else if (event.key === "End") index = list.length - 1;
    else index += event.key === "ArrowDown" ? 1 : -1;
    event.preventDefault();
    list[(index + list.length) % list.length].focus();
  }
  async function act(action: () => Promise<Notice | void>) {
    if (working) return;
    setWorking(true);
    setNotice(undefined);
    try {
      const done = await action();
      if (done) setNotice(done);
    } catch (failure) {
      setNotice({ text: accountError(failure), alert: true });
    } finally {
      setWorking(false);
    }
  }
  /** Another account, a new one or a restored one takes this tab once the open one's work is done. */
  function leave(next: () => void) {
    if (openId && !access.canSwitch()) {
      setNotice({ text: switchBusyMessage(header?.label), alert: true });
      return;
    }
    close();
    next();
  }
  function choose(target: string) {
    const step = switchStep(target, openId, access.canSwitch());
    if (step === "stay") return close(true);
    if (step === "busy")
      return setNotice({ text: switchBusyMessage(header?.label), alert: true });
    close();
    // The device password unlocked every account here: switching asks for nothing. An account
    // that kept a password of its own (from before they shared one) asks for it, once.
    const ask = () => {
      access.prefer(target);
      openPanel("open");
    };
    void access.switchTo(target).then((done) => done || ask(), ask);
  }

  if (!header) return null;
  const headerAddress = header.address;
  return (
    <>
      <div
        ref={avatar}
        className="card-account-avatar"
        onClick={() => (open ? close() : setOpen(true))}
      >
        <AccountAvatar account={header} size={39} lock={!openId} />
      </div>
      <div ref={root} className="account-switcher">
        <h2>
          <button
            ref={trigger}
            type="button"
            className="account-switcher-trigger"
            aria-expanded={open}
            aria-controls={open ? id : undefined}
            aria-haspopup={popupType("dialog")}
            aria-description={openId ? t("Open in this tab") : t("Locked")}
            onClick={(event) => {
              if (open) close(event.detail === 0);
              else if (event.detail === 0) openWithKeyboard();
              else setOpen(true);
            }}
            onKeyDown={(event) => {
              if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                event.preventDefault();
                openWithKeyboard();
              }
            }}
          >
            <span className="account-switcher-label">{header.label}</span>
            <ChevronDown size={17} aria-hidden="true" />
          </button>
        </h2>
        <span className="account-switcher-address">
          {headerAddress ? (
            <>
              <span title={headerAddress}>
                {sealAddressLabel(headerAddress)}
              </span>
              <button
                type="button"
                className="account-switcher-copy"
                aria-label={copied ? t("Address copied") : t("Copy address")}
                title={t("Copy address")}
                onClick={() =>
                  void copyText(headerAddress).then(
                    () => {
                      setCopied(true);
                      clearTimeout(copiedTimer.current);
                      copiedTimer.current = setTimeout(
                        () => setCopied(false),
                        2000,
                      );
                    },
                    () => setCopied(false),
                  )
                }
              >
                {copied ? (
                  <Check size={13} aria-hidden="true" />
                ) : (
                  <Copy size={13} aria-hidden="true" />
                )}
              </button>
              <span className="visually-hidden" role="status">
                {copied ? t("Address copied") : ""}
              </span>
            </>
          ) : (
            <span>{openId ? t("Private account") : t("Locked")}</span>
          )}
        </span>
      </div>
      {open &&
        createPortal(
          <div
            ref={panel}
            id={id}
            className="account-switcher-panel"
            role="dialog"
            aria-label={t("Accounts on this device")}
            style={
              place
                ? place
                : { visibility: "hidden", top: 0, left: 0, maxHeight: 400 }
            }
            onKeyDown={moveFocus}
          >
            <p className="account-switcher-heading" aria-hidden="true">
              {t("Accounts on this device")}
            </p>
            <ul className="account-switcher-list">
              {rows.map((row) => {
                const short = row.address
                  ? sealAddressLabel(row.address)
                  : t("Open it to show its address");
                return (
                  <li
                    key={row.id}
                    className={`account-switcher-item${row.open ? " is-open" : ""}`}
                  >
                    {renaming === row.id ? (
                      <form
                        className="account-switcher-rename"
                        onSubmit={(event) => {
                          event.preventDefault();
                          void act(async () => {
                            await access.rename(row.id, draft);
                            setRenaming(undefined);
                            // Back on the renamed account's row.
                            requestAnimationFrame(() =>
                              panel.current
                                ?.querySelector<HTMLElement>(
                                  `[data-account="${row.id}"]`,
                                )
                                ?.focus(),
                            );
                          });
                        }}
                      >
                        <AccountAvatar account={row} size={32} />
                        <input
                          type="text"
                          aria-label={t("Account name")}
                          value={draft}
                          maxLength={MAX_ACCOUNT_NAME}
                          autoComplete="off"
                          spellCheck={false}
                          autoFocus
                          disabled={working}
                          onChange={(event) => setDraft(event.target.value)}
                          onKeyDown={(event) => {
                            if (event.key !== "Escape") return;
                            event.preventDefault();
                            event.stopPropagation();
                            setRenaming(undefined);
                          }}
                        />
                        <button
                          type="submit"
                          className="button primary small-button"
                          disabled={working || !draft.trim()}
                        >
                          {t("Save")}
                        </button>
                        <button
                          type="button"
                          className="text-button"
                          disabled={working}
                          onClick={() => setRenaming(undefined)}
                        >
                          {t("Cancel")}
                        </button>
                      </form>
                    ) : (
                      <>
                        <button
                          type="button"
                          className="account-switcher-account"
                          data-account={row.id}
                          aria-current={row.open ? "true" : undefined}
                          onClick={() => choose(row.id)}
                        >
                          <AccountAvatar account={row} size={32} />
                          <span className="account-switcher-text">
                            <strong>{row.label}</strong>
                            <small>{short}</small>
                          </span>
                          {row.open && (
                            <Check
                              className="account-switcher-check"
                              size={17}
                              aria-hidden="true"
                            />
                          )}
                        </button>
                        <button
                          type="button"
                          className="account-switcher-more"
                          aria-label={t("Options for {account}", {
                            account: row.label,
                          })}
                          aria-expanded={menu === row.id}
                          onClick={() => {
                            setNotice(undefined);
                            setRemoving(undefined);
                            setMenu(menu === row.id ? undefined : row.id);
                          }}
                        >
                          <EllipsisVertical size={17} aria-hidden="true" />
                        </button>
                      </>
                    )}
                    {menu === row.id && (
                      <div
                        className="account-switcher-actions"
                        role="group"
                        aria-label={t("{account} options", {
                          account: row.label,
                        })}
                      >
                        <button
                          type="button"
                          className="account-switcher-action"
                          onClick={() => {
                            setMenu(undefined);
                            setDraft(row.label);
                            setRenaming(row.id);
                          }}
                        >
                          <Pencil size={15} aria-hidden="true" /> {t("Rename")}
                        </button>
                        {row.address && (
                          <button
                            type="button"
                            className="account-switcher-action"
                            onClick={() =>
                              void act(async () => {
                                await copyText(row.address!);
                                return {
                                  text: en`${row.label}’s address copied.`,
                                };
                              })
                            }
                          >
                            <Copy size={15} aria-hidden="true" />{" "}
                            {t("Copy address")}
                          </button>
                        )}
                        <button
                          type="button"
                          className="account-switcher-action"
                          disabled={!row.open || !session || working}
                          onClick={() =>
                            void act(async () => {
                              await downloadAccountFile(session!);
                              return { text: en("Account file saved.") };
                            })
                          }
                        >
                          <Download size={15} aria-hidden="true" />{" "}
                          {row.open
                            ? t("Download account file")
                            : t("Open it to download its file")}
                        </button>
                        <button
                          type="button"
                          className="account-switcher-action danger"
                          onClick={() => {
                            setMenu(undefined);
                            setNotice(undefined);
                            setRemoving(row.id);
                          }}
                        >
                          <Trash2 size={15} aria-hidden="true" />{" "}
                          {t("Remove from this device")}
                        </button>
                      </div>
                    )}
                    {removing === row.id && (
                      <RemovalConfirm
                        accounts={[row]}
                        className="account-switcher-remove"
                        label={t("Remove {account} from this device", {
                          account: row.label,
                        })}
                        warning={
                          <Rich
                            text="<strong>Your funds stay in the pool.</strong> This deletes {account} from this browser. Its 24 recovery words or recovery file bring it back on any device; without them, its funds are lost for good."
                            values={{ account: row.label }}
                            tags={{ strong: (text) => <strong>{text}</strong> }}
                          />
                        }
                        check={t(
                          "I have this account’s recovery words or recovery file.",
                        )}
                        saveBackup={
                          row.open && session
                            ? () => downloadAccountFile(session)
                            : undefined
                        }
                        confirm={t("Remove")}
                        working={t("Removing…")}
                        onConfirm={async (verification) => {
                          await access.remove(row.id, verification);
                          setRemoving(undefined);
                          setNotice({
                            text: en`${row.label} removed from this device.`,
                          });
                        }}
                        onCancel={() => setRemoving(undefined)}
                      />
                    )}
                  </li>
                );
              })}
            </ul>
            <div className="account-switcher-footer">
              <button
                type="button"
                className="account-switcher-action"
                onClick={() => leave(() => openPanel("create"))}
              >
                <Plus size={16} aria-hidden="true" />{" "}
                {t("Create a new account")}
              </button>
              <button
                type="button"
                className="account-switcher-action"
                onClick={() => leave(() => openPanel("restore"))}
              >
                <FileUp size={16} aria-hidden="true" />{" "}
                {t("Add an existing account")}
              </button>
            </div>
            <p
              className={`account-switcher-notice${notice?.alert ? " is-alert" : ""}`}
              role={notice?.alert ? "alert" : "status"}
            >
              {notice && say(notice.text)}
            </p>
          </div>,
          document.body,
        )}
    </>
  );
}

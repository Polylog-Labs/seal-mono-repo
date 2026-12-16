import {
  ActionTabs,
  type AccountAction,
  type ActionNavigation,
} from "../../../shared/ActionCard";
import {
  useLayoutEffect,
  useId,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { isTopModal, ModalScope, registerModal } from "../modal-state";
import { usePhonePage } from "../../../shared/use-phone-layout";
import { ChevronLeft, ShieldCheck, Minimize2, X } from "lucide-react";
import { useCardHighlight } from "../use-card-highlight";
import { useDock } from "../dock";
import { useSmoothHeight } from "../smooth-height";
import { say, t } from "../../../shared/i18n/core";
const FUNDS_ACTIONS: readonly AccountAction[] = ["deposit", "withdraw"];

export function Modal({
  title,
  subtitle,
  children,
  close,
  locked = false,
  compact = false,
  stable = true,
  smoothHeight = false,
  illustration,
  className = "",
  footer,
  active = true,
  minimizable = false,
  actions,
  previousHeight,
}: {
  title: string;
  subtitle?: string;
  children: ReactNode;
  close: () => void;
  locked?: boolean;
  compact?: boolean;
  stable?: boolean;
  /** Glide to each new content height instead of jumping (the swap page's status). */
  smoothHeight?: boolean;
  illustration?: string;
  className?: string;
  footer?: ReactNode;
  active?: boolean;
  minimizable?: boolean;
  actions?: Omit<ActionNavigation, "onChange"> & {
    onChange: (action: AccountAction, dialog?: HTMLDivElement) => void;
  };
  fitContent?: boolean;
  previousHeight?: number;
}) {
  const swap = className.split(" ").includes("swap-dialog");
  // Swapping has its own page; the funds panel switches between these.
  const tabs = actions?.actions ?? FUNDS_ACTIONS;
  const showActions =
    actions && !actions.disabled && tabs.includes(actions.value);
  const ref = useCardHighlight<HTMLDivElement>(active && swap);
  const dock = useDock();
  const phonePage = usePhonePage();
  useSmoothHeight(ref, active && smoothHeight && !phonePage, dock);
  // A phone replaces the previous screen. Keep the source form mounted and
  // its scroll position intact when going back from a nested step.
  useLayoutEffect(() => {
    if (!active || !phonePage || !dock) return;
    const before = dock.scrollTop;
    dock.scrollTop = 0;
    return () => {
      dock.scrollTop = before;
    };
  }, [active, phonePage, dock, title]);
  const [scope, setScope] = useState<HTMLElement>();
  const titleId = useId();
  const subtitleId = useId();
  const panelId = useId();
  const latest = useRef({ close, locked });
  latest.current = { close, locked };
  const opener = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    if (!active || typeof document === "undefined") return;
    const dialog = ref.current!;
    // Closing returns focus to what opened the panel. This effect can run
    // again while the panel stays open (Strict Mode, or a new dock) with focus
    // still inside it, since on narrow screens the hidden page cannot take
    // focus back in between; the earlier opener then stands.
    const focused = document.activeElement as HTMLElement | null;
    if (focused && focused !== document.body && !dialog.contains(focused))
      opener.current = focused;
    const previous = opener.current;
    const unregister = registerModal(dialog, () => {
      if (!latest.current.locked) latest.current.close();
    });
    setScope(dialog);
    const selected =
      previousHeight === undefined
        ? null
        : dialog.querySelector<HTMLElement>(
            '.action-tabs [aria-selected="true"]',
          );
    (selected ?? dialog).focus({ preventScroll: true });
    // Panels sit in the page, not over it: bring a new one into view.
    const reveal = requestAnimationFrame(() => {
      // On phones the dock scrolls independently. Scrolling the hidden
      // Overview underneath it would move the opener on return.
      if (dock && getComputedStyle(dock).position === "fixed") return;
      const top = dialog.getBoundingClientRect().top;
      const nav =
        parseFloat(
          getComputedStyle(document.documentElement).getPropertyValue(
            "--nav-height",
          ),
        ) || 68;
      if (top < nav || top > innerHeight - 120)
        window.scrollTo({
          top: Math.max(0, scrollY + top - nav - 16),
          behavior: matchMedia("(prefers-reduced-motion: reduce)").matches
            ? "auto"
            : "smooth",
        });
    });
    function key(event: KeyboardEvent) {
      if (!isTopModal(dialog) || event.defaultPrevented) return;
      if (event.key === "Escape" && !latest.current.locked) {
        event.preventDefault();
        latest.current.close();
      }
    }
    document.addEventListener("keydown", key);
    return () => {
      cancelAnimationFrame(reveal);
      const top = isTopModal(dialog);
      unregister();
      document.removeEventListener("keydown", key);
      if (top && previous?.isConnected) {
        previous.focus({ preventScroll: true });
        // On narrow screens the page stays hidden until the dock has emptied,
        // so the first attempt can land on <body>; try once more after paint.
        requestAnimationFrame(() => {
          if (document.activeElement === document.body && previous.isConnected)
            previous.focus({ preventScroll: true });
        });
      }
    };
  }, [active, previousHeight, dock]);
  return createPortal(
    <ModalScope.Provider value={scope}>
      <div
        className="dock-panel"
        data-page={phonePage || undefined}
        hidden={!active}
      >
        <section
          ref={ref}
          className={`modal ${compact ? "modal-compact" : ""} ${stable ? "modal-stable" : ""} ${className}${showActions ? " has-action-tabs" : ""}`}
          // A docked, non-modal dialog: the page beside it stays usable.
          role="dialog"
          aria-modal="false"
          aria-labelledby={titleId}
          aria-describedby={subtitle ? subtitleId : undefined}
          tabIndex={-1}
        >
          {phonePage ? (
            <header className="panel-page-bar">
              <button
                type="button"
                className="icon-button panel-back"
                aria-label={t("Back")}
                disabled={locked}
                onClick={close}
              >
                <ChevronLeft size={26} aria-hidden="true" />
              </button>
              <h2 id={titleId}>{say(title)}</h2>
            </header>
          ) : (
            <button
              className="icon-button close-modal"
              aria-label={
                minimizable ? t("Minimize transaction") : t("Close dialog")
              }
              disabled={locked}
              onClick={close}
            >
              {minimizable ? <Minimize2 size={20} /> : <X size={20} />}
            </button>
          )}
          {showActions && (
            <ActionTabs
              {...actions}
              actions={tabs}
              onChange={(action) =>
                actions.onChange(action, ref.current ?? undefined)
              }
              panelId={panelId}
            />
          )}
          <header className="modal-header">
            {!phonePage && !compact && !actions && (
              <div
                className={illustration ? "modal-illustration" : "modal-symbol"}
              >
                {illustration ? (
                  <img src={illustration} alt="" width="84" height="84" />
                ) : (
                  <ShieldCheck size={25} />
                )}
              </div>
            )}
            {!phonePage && <h2 id={titleId}>{say(title)}</h2>}
            {swap && !phonePage ? (
              <div className="swap-header-meta">
                {subtitle && (
                  <p id={subtitleId} className="modal-subtitle">
                    {say(subtitle)}
                  </p>
                )}
              </div>
            ) : (
              subtitle && (
                <p id={subtitleId} className="modal-subtitle">
                  {say(subtitle)}
                </p>
              )
            )}
          </header>
          {stable ? (
            <div
              className="modal-content"
              id={showActions ? panelId : undefined}
              role={showActions ? "tabpanel" : undefined}
              aria-labelledby={
                showActions ? `${panelId}-${actions.value}` : undefined
              }
            >
              {children}
            </div>
          ) : (
            children
          )}
          {footer && <footer className="modal-footer">{footer}</footer>}
        </section>
      </div>
    </ModalScope.Provider>,
    dock ?? document.body,
  );
}

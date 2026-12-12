import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { ArrowUpRight, ChevronDown } from "lucide-react";
import type { navigation, Page } from "./navigation";
import { currentLocale, say, t } from "../../../shared/i18n/core";
import "./nav-more.css";

type NavItem = (typeof navigation)[number];

/** Six dots, two rows of three: the bar's "more" menu. */
function SixDots() {
  return (
    <svg
      viewBox="0 0 20 20"
      width="20"
      height="20"
      aria-hidden="true"
      fill="currentColor"
    >
      {[4, 10, 16].map((x) =>
        [6.5, 13.5].map((y) => (
          <circle key={`${x}-${y}`} cx={x} cy={y} r="1.9" />
        )),
      )}
    </svg>
  );
}

const HOVER_CLOSE_MS = 180;

/**
 * The top bar's "More": its secondary pages, and pages and tools that don't fit
 * beside the others. A dropdown anchored to its trigger, never a modal. It
 * opens on hover and on click or keyboard; a click keeps a hovered menu open.
 * Escape, a click outside or moving focus away closes it.
 */
export function NavMenu({
  pages,
  page,
  incoming,
  navigate,
  onNavigateIntent,
  tools,
  links,
  footer,
  labelled = false,
}: {
  /** Pages folded out of the bar, in nav order. */
  pages: readonly NavItem[];
  page: Page;
  incoming: number;
  navigate: (page: Page) => void;
  onNavigateIntent?: (page: Page) => void;
  /** Tools folded out of the bar, such as help and settings. */
  tools?: readonly {
    key: string;
    label: string;
    icon: ReactNode;
    active?: boolean;
    select: () => void;
  }[];
  /** Pages elsewhere (the docs), opened in a new tab. */
  links?: readonly { label: string; href: string }[];
  /** The network selector and notifications, in a row at the bottom. */
  footer?: ReactNode;
  /** "More ⌄" in words, as a tab of the bar; otherwise six dots, as an icon. */
  labelled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [pinned, setPinned] = useState(false);
  /** Shift from the trigger's left edge that keeps the panel on screen. */
  const [shift, setShift] = useState(0);
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const closing = useRef<ReturnType<typeof setTimeout>>(undefined);
  const id = useId();
  const selected = pages.find((item) => item.page === page);
  const items = () =>
    Array.from(
      panel.current?.querySelectorAll<HTMLElement>(
        "button:not(:disabled), a[href]",
      ) ?? [],
    ).filter((element) => element.offsetParent !== null);
  function close(focusTrigger = false) {
    clearTimeout(closing.current);
    setOpen(false);
    setPinned(false);
    if (focusTrigger) trigger.current?.focus({ preventScroll: true });
  }
  useEffect(() => () => clearTimeout(closing.current), []);
  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) close();
    };
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [open]);
  // Open under the trigger, moved left as far as needed to stay on screen.
  useLayoutEffect(() => {
    if (!open || !trigger.current || !panel.current) return;
    const place = () => {
      const anchor = trigger.current!.getBoundingClientRect();
      const width = panel.current!.getBoundingClientRect().width;
      const left = Math.max(
        12,
        Math.min(anchor.left, window.innerWidth - 12 - width),
      );
      setShift(Math.round(left - anchor.left));
    };
    place();
    window.addEventListener("resize", place);
    return () => window.removeEventListener("resize", place);
  }, [open, pages.length]);
  function moveFocus(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === "Escape") {
      // A picker open inside the menu closes first.
      if (
        (event.target as HTMLElement).closest(
          ".network-menu, .notifications-menu",
        )
      )
        return;
      event.preventDefault();
      close(true);
      return;
    }
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
    if (!open || event.target === trigger.current) return;
    if (
      (event.target as HTMLElement).closest('[role="menu"]') // network options
    )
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
  function openWithKeyboard() {
    clearTimeout(closing.current);
    setOpen(true);
    setPinned(true);
    // After the panel is shown.
    requestAnimationFrame(() => items()[0]?.focus());
  }
  return (
    <div
      ref={root}
      className={`nav-menu${open ? " open" : ""}`}
      onPointerEnter={(event) => {
        if (event.pointerType !== "mouse") return;
        clearTimeout(closing.current);
        setOpen(true);
      }}
      onPointerLeave={(event) => {
        if (event.pointerType !== "mouse" || pinned) return;
        clearTimeout(closing.current);
        closing.current = setTimeout(() => setOpen(false), HOVER_CLOSE_MS);
      }}
      onKeyDown={moveFocus}
      onBlur={(event) => {
        // Only a known focus destination outside closes it; Safari can blur
        // to nothing on a pointer click inside.
        if (
          open &&
          event.relatedTarget &&
          !event.currentTarget.contains(event.relatedTarget as Node)
        )
          close();
      }}
    >
      <button
        ref={trigger}
        type="button"
        className={`nav-menu-trigger${labelled ? " nav-more" : " icon-button topnav-icon"}${selected || open ? " active" : ""}`}
        aria-label={t("More")}
        aria-expanded={open}
        aria-controls={id}
        aria-description={
          selected
            ? t("{label} selected", { label: say(selected.label) })
            : undefined
        }
        onClick={(event) => {
          if (event.detail === 0) {
            // Enter or Space: open and move into the menu, or close it.
            if (open && pinned) close(true);
            else openWithKeyboard();
            return;
          }
          clearTimeout(closing.current);
          if (open && pinned) close();
          else {
            setOpen(true);
            setPinned(true);
          }
        }}
        onKeyDown={(event) => {
          if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault();
            openWithKeyboard();
          }
        }}
      >
        {labelled ? (
          <>
            <span>{t("More")}</span>
            <ChevronDown size={15} aria-hidden="true" />
          </>
        ) : (
          <SixDots />
        )}
      </button>
      <div
        ref={panel}
        id={id}
        className="nav-menu-panel"
        style={{ left: shift }}
        hidden={!open}
      >
        {pages.length > 0 && (
          <nav aria-label={t("More pages")} className="nav-menu-section">
            <p className="nav-menu-heading" aria-hidden="true">
              {t("Pages")}
            </p>
            <div
              className={`nav-menu-pages${pages.length > 2 ? " two-columns" : ""}`}
            >
              {[...pages]
                .sort((a, b) =>
                  say(menuLabel(a)).localeCompare(
                    say(menuLabel(b)),
                    currentLocale(),
                  ),
                )
                .map((item) => {
                  const hasIncoming = item.page === "notes" && incoming > 0;
                  return (
                    <button
                      key={item.page}
                      data-page={item.page}
                      type="button"
                      className={`nav-menu-page${item.page === page ? " active" : ""}`}
                      aria-current={item.page === page ? "page" : undefined}
                      aria-label={
                        hasIncoming
                          ? t("{label}, {incoming} incoming", {
                              label: say(item.label),
                              incoming,
                            })
                          : say(item.label)
                      }
                      onClick={() => {
                        close();
                        navigate(item.page);
                      }}
                      onPointerEnter={() => onNavigateIntent?.(item.page)}
                      onFocus={() => onNavigateIntent?.(item.page)}
                      onTouchStart={() => onNavigateIntent?.(item.page)}
                    >
                      <span className="nav-menu-icon" aria-hidden="true">
                        <item.icon size={18} />
                      </span>
                      <span className="nav-menu-text">
                        <strong>
                          {say(menuLabel(item))}
                          {hasIncoming && (
                            <span className="nav-count" aria-hidden="true">
                              {incoming}
                            </span>
                          )}
                        </strong>
                        <small>{say(item.description)}</small>
                      </span>
                    </button>
                  );
                })}
            </div>
          </nav>
        )}
        {tools && tools.length > 0 && (
          <div className="nav-menu-section nav-menu-tools">
            {tools.map((tool) => (
              <button
                key={tool.key}
                type="button"
                className={`nav-menu-row${tool.active ? " active" : ""}`}
                aria-current={tool.active ? "page" : undefined}
                onClick={() => {
                  // Back on the trigger, so a dialog the tool opens returns here.
                  close(true);
                  tool.select();
                }}
              >
                {tool.icon}
                <span>{say(tool.label)}</span>
              </button>
            ))}
          </div>
        )}
        {links && links.length > 0 && (
          <div className="nav-menu-section nav-menu-tools">
            {links.map((link) => (
              <a
                key={link.href}
                className="nav-menu-row nav-menu-link"
                href={link.href}
                target="_blank"
                rel="noopener noreferrer"
                onClick={() => close()}
              >
                <span>{say(link.label)}</span>
                <ArrowUpRight size={14} aria-hidden="true" />
              </a>
            ))}
          </div>
        )}
        {footer && <div className="nav-menu-footer">{footer}</div>}
      </div>
    </div>
  );
}

/** The name a page shows in the menu, which also orders the menu. */
const menuLabel = (item: NavItem) =>
  "navLabel" in item && item.navLabel ? item.navLabel : item.label;

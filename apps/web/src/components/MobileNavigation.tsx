import { popupType } from "../../../shared/apple-webkit";
import { startTransition, useEffect, useRef, useState } from "react";
import { ArrowDownUp, ChevronRight, Ellipsis, History } from "lucide-react";
import { Modal } from "./Modal";
import { navigation, type Page } from "./navigation";
import { dismissModals } from "../modal-state";
import { watchKeyboard } from "../keyboard-inset";
import { iPhoneApp } from "../platform/shell";
import { currentLocale, plural, say, t } from "../../../shared/i18n/core";
import "./mobile-navigation.css";

/** The bar's tabs, in order. Swap is a tile on Home, and in More. */
const primaryPages: readonly Page[] = ["overview", "notes", "activity"];
// Keep the iPhone order stable across languages and in the sandbox.
const iPhoneMore: readonly (readonly Page[])[] = [
  ["swap", "margin", "shield", "pool", "aml"],
  ["relayers", "gas", "status", "settings"],
];
/** Icons that read better at the bar's size than the pages' own. */
const tabIcons: Partial<Record<Page, typeof History>> = {
  notes: ArrowDownUp,
  activity: History,
};
export function MobileNavigation({
  page,
  ready,
  items = navigation,
  incoming,
  locked = false,
  navigate,
  onNavigateIntent,
}: {
  page: Page;
  ready: boolean;
  items?: readonly (typeof navigation)[number][];
  incoming: number;
  /** An action is running: its panel stays open, and so does the page. */
  locked?: boolean;
  navigate: (page: Page) => void;
  onNavigateIntent?: (page: Page) => void;
}) {
  const bar = useRef<HTMLElement>(null);
  useEffect(() => {
    if (import.meta.env.VITE_SHELL !== "app" || !ready) return;
    const nav = bar.current;
    if (!nav || !iPhoneApp()) return;
    let stop: (() => void) | undefined;
    let live = true;
    void import("../platform/ios-tabs").then(({ syncIPhoneTabs }) => {
      if (live) stop = syncIPhoneTabs(nav);
    });
    return () => {
      live = false;
      stop?.();
    };
  }, [ready]);
  const [moreOpen, setMoreOpen] = useState(false);
  const inOrder = (pages: readonly Page[]) =>
    pages
      .map((page) => items.find((item) => item.page === page))
      .filter((item) => item !== undefined);
  const primary = inOrder(primaryPages);
  const secondary = items.filter((item) => !primaryPages.includes(item.page));
  const secondaryPage = secondary.find((item) => item.page === page);
  const ios = iPhoneApp();
  function moreSections() {
    if (ios) return iPhoneMore.map(inOrder).filter((items) => items.length);
    // Browsers keep the same alphabetical order as the desktop menu.
    return [
      secondary.sort((a, b) =>
        say(a.label).localeCompare(say(b.label), currentLocale()),
      ),
    ];
  }
  // An open keyboard hides this bar, and lifts a ticket's action above the keyboard.
  useEffect(() => watchKeyboard(), []);
  useEffect(() => {
    if (!moreOpen) return;
    const desktop = matchMedia("(min-width: 761px)");
    const closeOnDesktop = () => {
      if (desktop.matches) setMoreOpen(false);
    };
    desktop.addEventListener("change", closeOnDesktop);
    return () => desktop.removeEventListener("change", closeOnDesktop);
  }, [moreOpen]);
  /** The bar goes to its page with no panel left over it, as tapping each ✕ first would. */
  function go(target: Page) {
    if (moreOpen) {
      // More already dismissed the other panels. Closing it synchronously
      // exposes the previous page before the destination commits.
      startTransition(() => {
        setMoreOpen(false);
        navigate(target);
      });
      return;
    }
    if (!locked) dismissModals();
    navigate(target);
  }
  function intent(target: Page) {
    return {
      onPointerEnter: () => onNavigateIntent?.(target),
      onFocus: () => onNavigateIntent?.(target),
      onTouchStart: () => onNavigateIntent?.(target),
    };
  }
  return (
    <>
      <nav
        ref={bar}
        className="mobile-nav"
        aria-label={t("Mobile navigation")}
        data-locked={locked || undefined}
      >
        <div className="mobile-tabs">
          {primary.map((item) => {
            const label = say(
              "mobileLabel" in item ? item.mobileLabel : item.label,
            );
            const selected = !moreOpen && page === item.page;
            const hasIncoming = item.page === "notes" && incoming > 0;
            const Icon = tabIcons[item.page] ?? item.icon;
            return (
              <button
                key={item.page}
                aria-label={label}
                aria-current={selected ? "page" : undefined}
                aria-describedby={hasIncoming ? "incoming-mobile" : undefined}
                className={selected ? "active" : ""}
                onClick={() => go(item.page)}
                {...intent(item.page)}
              >
                <Icon size={23} aria-hidden="true" />
                <span className="mobile-tab-label">{label}</span>
                {hasIncoming && (
                  <>
                    <span className="nav-count" aria-hidden="true">
                      {incoming}
                    </span>
                    <span className="visually-hidden" id="incoming-mobile">
                      {plural(
                        incoming,
                        "{count} incoming transfer",
                        "{count} incoming transfers",
                        { count: incoming },
                      )}
                    </span>
                  </>
                )}
              </button>
            );
          })}
          <button
            aria-label={t("More")}
            aria-haspopup={popupType("dialog")}
            aria-expanded={moreOpen}
            aria-description={
              secondaryPage
                ? t("{page} selected", { page: say(secondaryPage.label) })
                : undefined
            }
            className={secondaryPage || moreOpen ? "active" : ""}
            onClick={(event) => {
              event.currentTarget.focus({ preventScroll: true });
              if (!locked) dismissModals();
              setMoreOpen(!moreOpen);
            }}
          >
            <Ellipsis size={23} aria-hidden="true" />
            <span className="mobile-tab-label">{t("More")}</span>
          </button>
        </div>
      </nav>
      {moreOpen && (
        <Modal
          title={t("More")}
          compact
          className="mobile-navigation-dialog"
          close={() => setMoreOpen(false)}
        >
          <nav className="mobile-more-pages" aria-label={t("More pages")}>
            {moreSections().map((section) => (
              <div
                className="mobile-more-section"
                role="group"
                key={section[0]?.page}
              >
                {section.map((item) => (
                  <button
                    key={item.page}
                    aria-label={say(item.label)}
                    className={!ios && page === item.page ? "active" : ""}
                    aria-current={page === item.page ? "page" : undefined}
                    onClick={() => go(item.page)}
                    {...intent(item.page)}
                  >
                    <item.icon size={21} aria-hidden="true" />
                    <span>
                      {say(item.label)}
                      {item.page === "relayers" && (
                        <small>{say(item.description)}</small>
                      )}
                    </span>
                    <ChevronRight size={16} aria-hidden="true" />
                  </button>
                ))}
              </div>
            ))}
          </nav>
        </Modal>
      )}
    </>
  );
}

import { useEffect, useState } from "react";
import { ChevronRight, Ellipsis } from "lucide-react";
import { Modal } from "./Modal";
import { navigation, type Page } from "./navigation";
import { dismissModals } from "../modal-state";
import { watchKeyboard } from "../keyboard-inset";
import { currentLocale, plural, say, t } from "../../../shared/i18n/core";

const primaryPages: readonly Page[] = ["overview", "swap", "notes"];
export function MobileNavigation({
  page,
  items = navigation,
  incoming,
  locked = false,
  navigate,
  onNavigateIntent,
}: {
  page: Page;
  items?: readonly (typeof navigation)[number][];
  incoming: number;
  /** An action is running: its panel stays open, and so does the page. */
  locked?: boolean;
  navigate: (page: Page) => void;
  onNavigateIntent?: (page: Page) => void;
}) {
  const [moreOpen, setMoreOpen] = useState(false);
  const primary = items.filter((item) => primaryPages.includes(item.page));
  // Alphabetical, like the desktop menu.
  const secondary = items
    .filter((item) => !primaryPages.includes(item.page))
    .sort((a, b) => say(a.label).localeCompare(say(b.label), currentLocale()));
  const secondaryPage = secondary.find((item) => item.page === page);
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
    setMoreOpen(false);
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
      <nav className="mobile-nav" aria-label={t("Mobile navigation")}>
        {primary.map((item) => {
          const label = say(
            "mobileLabel" in item ? item.mobileLabel : item.label,
          );
          const hasIncoming = item.page === "notes" && incoming > 0;
          return (
            <button
              key={item.page}
              aria-label={label}
              aria-current={page === item.page ? "page" : undefined}
              aria-describedby={hasIncoming ? "incoming-mobile" : undefined}
              className={page === item.page ? "active" : ""}
              onClick={() => go(item.page)}
              {...intent(item.page)}
            >
              <item.icon size={22} aria-hidden="true" />
              <span>{label}</span>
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
          aria-haspopup="dialog"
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
          <Ellipsis size={22} aria-hidden="true" />
          <span>{t("More")}</span>
        </button>
      </nav>
      {moreOpen && (
        <Modal
          title={t("More")}
          compact
          className="mobile-navigation-dialog"
          close={() => setMoreOpen(false)}
        >
          <nav className="mobile-more-pages" aria-label={t("More pages")}>
            {secondary.map((item) => (
              <button
                key={item.page}
                aria-label={say(item.label)}
                className={page === item.page ? "active" : ""}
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
          </nav>
        </Modal>
      )}
    </>
  );
}

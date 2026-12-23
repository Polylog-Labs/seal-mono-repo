import {
  startTransition,
  useEffect,
  useLayoutEffect,
  useOptimistic,
  useRef,
} from "react";
import { navigation, type Page } from "./navigation";
import { useNavFit } from "./use-nav-fit";

export type DepositAction = "deposit" | "unlock" | "create";
export type AssetSelection = { symbol: string; back: () => void };
export type ShellNavigation = ReturnType<typeof useShellNavigation>;

/**
 * Pages always in the top bar's "More ⌄" on wide screens (and in the bottom
 * bar's More on phones), after any tabs the bar has no room for. The sandbox
 * supplies example data for these same pages.
 */
const SECONDARY: readonly Page[] = ["gas", "aml", "status", "relayers"];

/** The sidebar, toolbar, mobile tabs and Mac commands share one destination.
 * A pending transition can select a tab without losing the old scroll offset. */
export function useShellNavigation({
  page,
  asset,
  pages,
  sidebar,
  incoming,
  environment,
  navigationLocked,
  onNavigate,
  onNavigateIntent,
  depositAction,
}: {
  page: Page;
  asset?: AssetSelection;
  pages?: readonly Page[];
  sidebar: boolean;
  incoming: number;
  environment: boolean;
  navigationLocked: boolean;
  onNavigate: (page: Page) => void;
  onNavigateIntent?: (page: Page) => void;
  depositAction: DepositAction;
}) {
  // Paint the destination immediately, independently of the account/page render.
  // React discards superseded transitions when another navigation is requested.
  const [destination, setDestination] = useOptimistic(page);
  const navigating = destination !== page;
  const heading = useRef<HTMLHeadingElement>(null);
  const scrollPositions = useRef(new Map<Page, number>());
  const activePage = useRef(page);
  const restoringScroll = useRef(false);
  // A restricted deployment may expose just the primary pages.
  const items = pages
    ? navigation.filter((item) => pages.includes(item.page))
    : navigation.filter(
        (item) =>
          !SECONDARY.includes(item.page) &&
          item.page !== "margin" &&
          item.page !== "leverage",
      );
  const title = (items.find((item) => item.page === destination) ??
    navigation.find((item) => item.page === destination))!.label;
  const settings = items.find((item) => item.page === "settings");
  const tabs = items.filter(
    (item) => item.page !== "settings" && !SECONDARY.includes(item.page),
  );
  /** "More ⌄": the bar's secondary pages, always there on wide screens. */
  const secondary = items.filter((item) => SECONDARY.includes(item.page));
  const fit = useNavFit(
    tabs.map((item) => item.page).join(),
    incoming,
    environment,
    secondary.length > 0,
    sidebar,
  );
  const more =
    fit.mobile || sidebar
      ? []
      : [
          ...tabs.filter((item) => fit.value.folded.includes(item.page)),
          ...secondary,
        ];
  useEffect(() => {
    const remember = () => {
      if (!restoringScroll.current)
        scrollPositions.current.set(activePage.current, window.scrollY);
    };
    window.addEventListener("scroll", remember, { passive: true });
    return () => window.removeEventListener("scroll", remember);
  }, []);
  useLayoutEffect(() => {
    if (navigating) return;
    if (activePage.current === page && !restoringScroll.current) return;
    activePage.current = page;
    restoringScroll.current = true;
    // Restore before paint, so the new page never appears at the old page's
    // scroll offset for a frame before jumping into place.
    window.scrollTo({
      top: scrollPositions.current.get(page) ?? 0,
      behavior: "instant",
    });
    heading.current?.focus({ preventScroll: true });
    restoringScroll.current = false;
  }, [page, navigating]);
  // The setup or unlock button may be below the fold on a small phone.
  // Once it succeeds show the newly opened account from its balance.
  const previousAction = useRef(depositAction);
  useLayoutEffect(() => {
    const opened =
      previousAction.current !== "deposit" && depositAction === "deposit";
    previousAction.current = depositAction;
    if (opened && fit.mobile && page === "overview")
      window.scrollTo({ top: 0, behavior: "instant" });
  }, [depositAction, fit.mobile, page]);

  function navigate(next: Page) {
    if (navigationLocked) return;
    if (next === destination) {
      if (asset && next === "overview") return asset.back();
      if (fit.mobile && !navigating)
        window.scrollTo({ top: 0, behavior: "instant" });
      return;
    }
    onNavigateIntent?.(next);
    if (!navigating) scrollPositions.current.set(page, window.scrollY);
    // The temporary loading pane may shorten the document. Don't overwrite
    // the previous page's saved position with that automatic scroll adjustment.
    restoringScroll.current = true;
    startTransition(() => {
      setDestination(next);
      onNavigate(next);
    });
  }

  return {
    destination,
    navigating,
    heading,
    items,
    title,
    settings,
    tabs,
    secondary,
    fit,
    more,
    navigate,
    onNavigateIntent,
    incoming,
    sidebar,
  };
}

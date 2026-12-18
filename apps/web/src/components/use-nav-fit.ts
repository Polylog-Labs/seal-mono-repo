import { useLayoutEffect, useRef, useState } from "react";
import { PHONE_QUERY } from "../../../shared/use-phone-layout";
import { fitNav, fullNav, sameFit, type NavFit } from "./nav-fit";
import type { Page } from "./navigation";

/** Rendered width of an element, or 0 when absent. */
const widthOf = (element: Element | null | undefined) =>
  element ? element.getBoundingClientRect().width : 0;

/**
 * Fold the top bar to its width: measure the links (from a hidden copy, so
 * folded ones count too), the always-shown parts and each foldable part, then
 * choose what stays. Foldable parts are measured while shown and remembered
 * while folded, so the choice is stable and never oscillates.
 */
export function useNavFit(
  pagesKey: string,
  incoming: number,
  environment: boolean,
  /** "More ⌄" is in the bar whatever fits, not only once something folds. */
  menuAlways: boolean,
  sidebar: boolean,
) {
  const bar = useRef<HTMLElement>(null);
  const measure = useRef<HTMLDivElement>(null);
  const remembered = useRef({ pill: 0, tools: 0, language: 0, network: 0 });
  const [value, setValue] = useState<NavFit>(() => fullNav());
  const [mobile, setMobile] = useState(false);
  const current = useRef(value);
  current.current = value;
  useLayoutEffect(() => {
    const header = bar.current;
    const copy = measure.current;
    if (!header || !copy || sidebar) return;
    const media = window.matchMedia(PHONE_QUERY);
    const update = () => {
      // A full-page picker hides its own toolbar. Keep its opener mounted.
      if (!header.clientWidth) return;
      const actions = header.querySelector<HTMLElement>(".topbar-actions");
      const brand = header.querySelector<HTMLElement>(".brand");
      if (!actions || !brand) return;
      const style = getComputedStyle(header);
      const barGap = parseFloat(style.columnGap) || 0;
      const actionGap = parseFloat(getComputedStyle(actions).columnGap) || 0;
      const width =
        header.clientWidth -
        (parseFloat(style.paddingLeft) || 0) -
        (parseFloat(style.paddingRight) || 0);
      // Shown foldable parts: measure and remember; folded ones: remembered.
      const part = (name: "pill" | "tools" | "network") => {
        const element = actions.querySelector(`[data-fold="${name}"]`);
        if (element) remembered.current[name] = widthOf(element) + actionGap;
        return { shown: Boolean(element), width: remembered.current[name] };
      };
      const pill = part("pill"),
        tools = part("tools"),
        network = part("network");
      // The language icon is among the tools, but folds before them.
      const language = actions.querySelector(".language-picker");
      if (language) {
        remembered.current.language =
          widthOf(language) +
          (parseFloat(getComputedStyle(language.parentElement!).columnGap) ||
            0);
        remembered.current.tools -= remembered.current.language;
      }
      const shownFolds =
        (pill.shown ? pill.width : 0) +
        (tools.shown ? tools.width : 0) +
        (network.shown ? network.width : 0);
      const brandWidth =
        widthOf(brand) + (parseFloat(getComputedStyle(brand).marginRight) || 0);
      const fixed =
        brandWidth + barGap * 2 + (widthOf(actions) - shownFolds) + 4;
      const links = Array.from(
        copy.querySelectorAll<HTMLElement>("[data-page]"),
      ).map((element) => ({
        page: element.dataset.page as Page,
        width: widthOf(element),
      }));
      const linkGap =
        parseFloat(
          getComputedStyle(header.querySelector(".topnav-tabs") ?? header)
            .columnGap,
        ) || 0;
      // Wide screens show "More ⌄" in words; phones, an icon.
      const desktop = !media.matches;
      const shown = header.querySelector(".nav-menu-trigger");
      const trigger =
        (shown && shown.classList.contains("nav-more") === desktop
          ? widthOf(shown)
          : desktop
            ? 80
            : 44) + linkGap;
      const always = menuAlways && desktop;
      // Before the first measurement of a folded part, assume its usual size.
      // A "More ⌄" that is always there is part of the bar, not of what folds.
      const next = fitNav({
        width,
        fixed: fixed + (always ? trigger : 0),
        links,
        linkGap,
        pill: environment ? pill.width || 90 : 0,
        tools: remembered.current.tools || 4 * 38 + 4 * actionGap,
        language: remembered.current.language || 38,
        network: network.width || 130 + actionGap,
        menu: always ? 0 : trigger,
        mobile: media.matches,
      });
      setMobile(media.matches);
      if (!sameFit(next, current.current)) setValue(next);
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(header);
    observer.observe(copy);
    const actions = header.querySelector(".topbar-actions");
    if (actions) observer.observe(actions);
    media.addEventListener("change", update);
    return () => {
      observer.disconnect();
      media.removeEventListener("change", update);
    };
  }, [pagesKey, incoming, environment, menuAlways, sidebar]);
  return {
    bar,
    measure,
    value: sidebar ? fullNav() : value,
    mobile: !sidebar && mobile,
  };
}

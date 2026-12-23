import type { Page } from "./navigation";

/**
 * Which pages leave the top bar first when it runs out of room: the least
 * used first, so Overview, Swap and Transfers stay in view the longest.
 */
export const FOLD_ORDER: readonly Page[] = [
  "leverage",
  "margin",
  "pool",
  "activity",
  "shield",
  "notes",
  "swap",
  "overview",
];

/** Links kept in the bar before the tool icons fold into the menu. */
export const MIN_LINKS = 4;

/**
 * What the bar shows at its width:
 * - `pill`: the environment pill (Sandbox/Testnet) is in the bar;
 * - `language`: the language icon is in the bar, which it is only where no page has to leave for it;
 * - `folded`: pages moved into the menu, in nav order;
 * - `tools`: 0 keeps settings and notifications in the bar, 1 folds
 *   them into the menu, 2 folds the network selector too.
 */
export interface NavFit {
  pill: boolean;
  language: boolean;
  folded: Page[];
  tools: 0 | 1 | 2;
}

export interface NavMeasure {
  /** Room inside the bar, padding excluded. */
  width: number;
  /** Brand, Deposit, wallet and every gap between the bar's parts. */
  fixed: number;
  links: { page: Page; width: number }[];
  linkGap: number;
  /** Each foldable part, including the gap before it; 0 when absent. */
  pill: number;
  tools: number;
  language: number;
  network: number;
  /** The menu trigger, including the gap before it. */
  menu: number;
  /** Phones: pages live in the bottom bar, so none stay in the top bar. */
  mobile: boolean;
}

export const fullNav = (pill = true): NavFit => ({
  pill,
  language: true,
  folded: [],
  tools: 0,
});

/** Pages that fit in `room`, folding by FOLD_ORDER until the rest fits. */
function foldLinks(links: NavMeasure["links"], gap: number, room: number) {
  const width = (shown: NavMeasure["links"]) =>
    shown.reduce((sum, link) => sum + link.width, 0) +
    Math.max(0, shown.length - 1) * gap;
  const folded = new Set<Page>();
  let shown = links;
  for (const page of FOLD_ORDER) {
    if (width(shown) <= room) break;
    if (!links.some((link) => link.page === page)) continue;
    folded.add(page);
    shown = links.filter((link) => !folded.has(link.page));
  }
  // Pages missing from FOLD_ORDER fold last, from the end.
  while (width(shown) > room && shown.length) {
    folded.add(shown[shown.length - 1].page);
    shown = shown.slice(0, -1);
  }
  return {
    shown: shown.length,
    folded: links.filter((link) => folded.has(link.page)).map((l) => l.page),
  };
}

/**
 * Fold the bar to its width. Order: the environment pill, then the language icon, then pages (down
 * to MIN_LINKS), then the help, settings and notification icons, then the
 * network selector, then the remaining pages. A menu trigger appears as soon
 * as anything folds into it.
 */
export function fitNav(m: NavMeasure): NavFit {
  const all = m.links.map((link) => link.page);
  if (m.mobile) {
    // Pages are in the bottom bar; the icons are hidden there already.
    const room = m.width - m.fixed - m.menu;
    return {
      pill: false,
      language: false,
      folded: all,
      tools: room >= m.network ? 1 : 2,
    };
  }
  const linksWidth =
    m.links.reduce((sum, link) => sum + link.width, 0) +
    Math.max(0, m.links.length - 1) * m.linkGap;
  const base = m.width - m.fixed;
  const tools = m.tools + m.language;
  if (linksWidth + m.pill + tools + m.network <= base) return fullNav(true);
  if (linksWidth + tools + m.network <= base) return fullNav(false);
  const minimum = Math.min(MIN_LINKS, m.links.length);
  let fit: NavFit = fullNav(false);
  for (const tools of [0, 1, 2] as const) {
    const room =
      base - m.menu - (tools < 1 ? m.tools : 0) - (tools < 2 ? m.network : 0);
    const { shown, folded } = foldLinks(m.links, m.linkGap, room);
    const language =
      tools < 1 &&
      foldLinks(m.links, m.linkGap, room - m.language).folded.length ===
        folded.length;
    fit = { pill: false, language, folded, tools };
    if (shown >= minimum) return fit;
  }
  return fit;
}

export const sameFit = (a: NavFit, b: NavFit) =>
  a.pill === b.pill &&
  a.language === b.language &&
  a.tools === b.tools &&
  a.folded.length === b.folded.length &&
  a.folded.every((page, index) => page === b.folded[index]);

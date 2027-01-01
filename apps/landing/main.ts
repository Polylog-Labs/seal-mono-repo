import { mountActionCard } from "./ActionCard";
import { illustrations } from "../shared/illustrations";
import { inject } from "@vercel/analytics";
import { sanitizeAnalyticsEvent } from "../shared/analytics";
import { mountWalletComparison } from "./wallet-comparison";
import { mountHeroBackground } from "./hero-background";
import { mountTradeCalculator } from "../shared/trade-calculator";
import { mountLandingMotion } from "./motion";
import { mountCardHighlight } from "./card-highlight";
import { mountHeroCipher } from "./hero-cipher";
import { mountFeeTicker } from "./fee-ticker";
import { inLanguage, loadLanguage } from "./language";
import { mountHeaderMenus } from "./header-menus";
import { t } from "../shared/i18n/core";
import { mountQuoteCipher, shuffleQuotes } from "./quote-cipher";

const disposeMenus = mountHeaderMenus();
import.meta.hot?.dispose(disposeMenus);

await loadLanguage();

const guide = document.querySelector<HTMLAnchorElement>(".agents-link");
const copyGuide =
  document.querySelector<HTMLButtonElement>("[data-copy-guide]");
const guideStatus = document.querySelector<HTMLElement>(".agents-status");
if (guide && copyGuide && guideStatus) {
  let reset: number | undefined;
  let copying = false;
  // Use the displayed public URL, never a preview URL or a wallet fragment.
  const url = guide.textContent.trim();
  copyGuide.hidden = false;
  copyGuide.addEventListener("click", async () => {
    if (copying) return;
    copying = true;
    // Keep the checkmark visible while a repeat copy is in progress.
    window.clearTimeout(reset);
    try {
      await navigator.clipboard.writeText(url);
      copyGuide.classList.add("copied");
      guideStatus.textContent = t("Copied");
      reset = window.setTimeout(() => {
        copyGuide.classList.remove("copied");
        guideStatus.textContent = "";
      }, 2000);
    } catch {
      copyGuide.classList.remove("copied");
      guide.focus({ preventScroll: true });
      window.getSelection()?.selectAllChildren(guide);
      guideStatus.textContent = t("Copy the selected link manually.");
    } finally {
      copying = false;
    }
  });
}

const disposeHero = mountHeroBackground(document.querySelector(".hero-flow"));
import.meta.hot?.dispose(disposeHero);
const disposeCipher = mountHeroCipher(document.querySelector("#hero-title"));
import.meta.hot?.dispose(disposeCipher);
const disposeComparison = mountWalletComparison(
  document.querySelector("#why-seal"),
);
import.meta.hot?.dispose(disposeComparison);
shuffleQuotes(document.querySelector("[data-quotes]"));
const disposeQuotes = mountQuoteCipher(document.querySelector("#quotes"));
import.meta.hot?.dispose(disposeQuotes);
const disposeCalculator = mountTradeCalculator(
  document.querySelector("[data-trade-calculator]"),
);
import.meta.hot?.dispose(disposeCalculator);
const disposeFees = mountFeeTicker(
  document.querySelector<HTMLElement>("[data-fee-ticker]"),
);
import.meta.hot?.dispose(disposeFees);

if (import.meta.env.PROD) inject({ beforeSend: sanitizeAnalyticsEvent });

document
  .querySelectorAll<HTMLImageElement>("[data-seal-art]")
  .forEach((image) => {
    const key = image.dataset.sealArt as keyof typeof illustrations;
    if (key in illustrations && image.src !== illustrations[key]) {
      // A preview of a different illustration must replace its high-density source too.
      image.removeAttribute("srcset");
      image.src = illustrations[key];
    }
  });

const appOrigin = import.meta.env.VITE_APP_URL || "https://app.sealpool.app";
const actionHost = document.querySelector<HTMLElement>("[data-action-card]");
if (actionHost) {
  const disposeAction = mountActionCard(actionHost, appOrigin);
  const disposeHighlight = mountCardHighlight(actionHost);
  import.meta.hot?.dispose(disposeAction);
  import.meta.hot?.dispose(disposeHighlight);
}
const docsOrigin =
  import.meta.env.VITE_DOCS_URL ||
  (import.meta.env.DEV ? "http://127.0.0.1:5174" : "https://docs.sealpool.app");
const docsUrl = new URL(docsOrigin);
if (!["https:", "http:"].includes(docsUrl.protocol))
  throw new Error("Invalid docs URL");
document
  .querySelectorAll<HTMLAnchorElement>("[data-docs-link]")
  .forEach((link) => {
    const target = new URL(link.href);
    link.href = new URL(
      target.pathname + target.search + target.hash,
      docsUrl,
    ).href;
  });
const themeToggle = document.querySelector<HTMLButtonElement>(".theme-toggle");
const systemTheme = matchMedia("(prefers-color-scheme: dark)");
let themePreference: string | null = null;
try {
  themePreference = localStorage.getItem("seal:landing-theme");
} catch {}
function setTheme(theme: "light" | "dark") {
  document.documentElement.dataset.theme = theme;
  document.querySelector<HTMLMetaElement>('meta[name="theme-color"]')!.content =
    theme === "dark" ? "#040910" : "#f8fafd";
  if (themeToggle) {
    themeToggle.hidden = false;
    themeToggle.setAttribute(
      "aria-label",
      theme === "dark" ? t("Switch to light mode") : t("Switch to dark mode"),
    );
    themeToggle.setAttribute("aria-pressed", String(theme === "dark"));
    themeToggle.querySelector(".theme-label")!.textContent =
      theme === "dark" ? t("Light") : t("Dark");
  }
}
setTheme(
  themePreference === "light" || themePreference === "dark"
    ? themePreference
    : systemTheme.matches
      ? "dark"
      : "light",
);
themeToggle?.addEventListener("click", () => {
  const next =
    document.documentElement.dataset.theme === "dark" ? "light" : "dark";
  themePreference = next;
  setTheme(next);
  try {
    localStorage.setItem("seal:landing-theme", next);
  } catch {}
});
systemTheme.addEventListener("change", () => {
  if (themePreference !== "light" && themePreference !== "dark")
    setTheme(systemTheme.matches ? "dark" : "light");
});
const appUrl = new URL(appOrigin);
if (!["https:", "http:"].includes(appUrl.protocol))
  throw new Error("Invalid app URL");
document
  .querySelectorAll<HTMLAnchorElement>("[data-app-link]")
  .forEach((link) => {
    const target = inLanguage(new URL("/", appUrl));
    // A page of the app, such as the Gas page (`?page=gas`) that shows what actions cost.
    if (link.dataset.appPage)
      target.searchParams.set("page", link.dataset.appPage);
    link.href = target.href;
  });
document
  .querySelectorAll<HTMLAnchorElement>("[data-sandbox-link]")
  .forEach((link) => {
    const target = inLanguage(new URL("/sandbox?network=ethereum", appUrl));
    if (link.dataset.sandboxView === "swap") target.hash = "swap";
    link.href = target.href;
  });

// Old payment links were rooted at the marketing domain. Preserve fragments
// entirely in the browser, without exposing their contents to a server.
if (/^#(?:demo-request|request)=/.test(location.hash)) {
  const target = new URL(
    location.hash.startsWith("#demo-request=") ? "/sandbox" : "/",
    appUrl,
  );
  target.hash = location.hash;
  location.replace(target.href);
}

const disposeMotion = mountLandingMotion();
import.meta.hot?.dispose(disposeMotion);

document
  .querySelector<HTMLAnchorElement>('a[href="#access-details"]')
  ?.addEventListener("click", () => {
    const details =
      document.querySelector<HTMLDetailsElement>("#access-details");
    if (details) details.open = true;
  });

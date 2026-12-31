import React from "react";
import { createRoot } from "react-dom/client";
import { followTextSize } from "./text-size";
import { Bootstrap } from "./Bootstrap";
import { applyAppearance, readAppearance } from "./use-theme";
import {
  reloadOnResumeIntoNewRelease,
  reloadOnStaleRelease,
} from "./stale-release";
import { forgetRetiredKeys } from "./account-clear";
import { appShell } from "./platform/shell";
import {
  followLanguage,
  showLanguage,
  startingLanguage,
  useLocale,
} from "./language";
import "./styles.css";
import "../../shared/languages.css";
import "./preview/preview.css";
import "./wallet-home.css";
import "./ui-polish.css";
import "./transaction-layout.css";
import "./mobile-improvements.css";
import "./info-tooltip.css";
import "./swap-dialog.css";
import "./chips.css";
import "./compact-modals.css";
import "./account-polish.css";
import "./shell.css";
import "./mobile-fit.css";
import "./text-size.css";
// Start the local balance face during boot, even when all other text uses
// the system font. A missing font can still fall back without blocking startup.
void document.fonts.load("600 1em Manrope", "$0").catch(() => {});
followTextSize();
applyAppearance(readAppearance());
// What earlier releases kept outside the account vault, where removing an account can't reach.
forgetRetiredKeys();
// A tab left open across a deploy reloads instead of silently failing to open panels.
reloadOnStaleRelease();
// A Home Screen app resumed after a while reloads into the live release (iOS keeps old pages).
// The SEAL app has no live release: it changes only when the app is updated.
if (!appShell) reloadOnResumeIntoNewRelease();
// In the SEAL app, links to other sites open in the system browser.
// (The build-time comparison itself, so a website build drops the app's code.)
if (import.meta.env.VITE_SHELL === "app")
  void import("./platform/native").then((native) => native.openLinksOutside());
// /verify checks an account statement without an account (docs/guides/STATEMENTS.md).
const VerifyStatementPage = React.lazy(
  () => import("./components/VerifyStatementPage"),
);
const verifying = /^\/verify\/?$/.test(location.pathname);
// Public pool stats and the local operator view both run outside the wallet session.
const MakerPage =
  import.meta.env.VITE_SHELL === "web" &&
  /^\/(?:relayer|maker)\/?$/.test(location.pathname)
    ? React.lazy(() => import("./dashboard/MakerPage"))
    : null;
const StatsPage =
  import.meta.env.VITE_SHELL === "web" && /^\/stats\/?$/.test(location.pathname)
    ? React.lazy(() => import("./dashboard/StatsPage"))
    : null;
// The public dispenser is a separate page. It never starts the wallet, and
// native, sandbox-only and mainnet builds omit the page and its worker.
const DispenserPage =
  import.meta.env.VITE_SHELL === "web" &&
  (import.meta.env.VITE_CONFIG_URL === "/testnet-config.json" ||
    import.meta.env.VITE_CONFIG_URL === "/networks-config.json") &&
  /^\/testnet\/?$/.test(location.pathname)
    ? React.lazy(() => import("./testnet/DispenserPage"))
    : null;
/** Renders everything again in a newly chosen language, keeping all state. */
function App() {
  useLocale();
  const Page =
    MakerPage ??
    StatsPage ??
    DispenserPage ??
    (verifying ? VerifyStatementPage : null);
  return Page ? (
    <React.Suspense fallback={null}>
      <Page />
    </React.Suspense>
  ) : (
    <Bootstrap />
  );
}
const start = () =>
  createRoot(document.getElementById("root")!).render(
    <React.StrictMode>
      <App />
    </React.StrictMode>,
  );
followLanguage();
// The chosen language loads before the first render, so English never flashes. If it can't
// load, the app starts in English.
const language = startingLanguage();
if (language === "en") start();
else void showLanguage(language).then(start, start);

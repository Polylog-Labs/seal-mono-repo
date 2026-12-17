/**
 * Where this build runs, fixed when it is built (vite.config.ts defines `VITE_SHELL` from
 * `build-web.ts --shell`):
 *
 * - "web": the website and its mirrors. Everything works as it always has.
 * - "app": the SEAL app (apps/native). The app serves this build from inside itself and never
 *   loads the website, so a change to the site can't reach an installed app. Proofs run natively
 *   (stark-prover.ts, platform/native.ts).
 *
 * A constant. Guard a dynamic import of app code with `import.meta.env.VITE_SHELL === "app"`
 * itself, not this export: the bundler drops a dead branch only within one module, so that is
 * what keeps the app's code out of the website's bundle.
 */
// Shared code also runs in Node tests and tools, where Vite's env is absent.
export const appShell: boolean = import.meta.env?.VITE_SHELL === "app";

/** The native host sets its OS before mounting the wallet. Never infer it from screen size. */
export const iPhoneApp = () =>
  appShell &&
  typeof document !== "undefined" &&
  document.documentElement.dataset.nativeOs === "ios";

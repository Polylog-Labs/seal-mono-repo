import { defineConfig, loadEnv } from "vite";
import { starkProverVersion } from "../../scripts/build/stark-prover-version.ts";
import { frontendPolicyPlugin } from "../../scripts/lib/frontend-policy.ts";
import { walletCatalog } from "../../scripts/lib/wallet-inputs.ts";
import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";
import {
  depositScreeningEnabled,
  serveDepositScreening,
} from "./server/deposit-screening.ts";
import marketHandler from "./server/market.ts";
import sepoliaRpc from "./server/sepolia-rpc.ts";
import type { Connect, Plugin } from "vite";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { cpSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
type SelectedConfig = { name: string; read: () => Buffer };
const marketMiddleware =
  (enabled: boolean, selected?: SelectedConfig): Connect.NextHandleFunction =>
  (request, response, next) => {
    if (selected && request.url?.split("?")[0] === "/" + selected.name) {
      response.setHeader("Content-Type", "application/json");
      response.setHeader("Cache-Control", "no-store");
      response.end(selected.read());
      return;
    }
    if (request.url === "/api/deposit-screening") {
      void serveDepositScreening(request, response, enabled).catch(next);
      return;
    }
    if (request.url?.split("?")[0] === "/api/sepolia-rpc") {
      void sepoliaRpc(request, response).catch(next);
      return;
    }
    if (request.url?.split("?")[0] !== "/api/market") return next();
    void marketHandler(request, response).catch(next);
  };
/** public/ files that run or configure code: workers, prover scripts, WebAssembly, runtime config. */
const RUNS_CODE = /\.(?:js|mjs|wasm|json|webmanifest)$/;
// Vite's public directory is also used by local dev servers. Only ship the
// pinned runtime, static site assets and the build's selected deployment.
const siteAssets = new Set([
  ".well-known",
  "fonts",
  "illustrations",
  "tokens",
  "prover",
  "unlock-worker.js",
  "manifest.webmanifest",
  "apple-touch-icon.png",
  "seal-app-192.png",
  "seal-app-512.png",
  "seal-brand-small.webp",
  "seal-icon.png",
  "seal-pool-social.png",
  "seal-social.png",
  "preview-config.json",
  "preview-base-config.json",
]);
/**
 * Names this build in index.html (`<meta name="seal-build">`): a hash of the page, of every file
 * Vite emitted, and of the public/ files that run or configure code, by name and content. An
 * honest new release (and a stale tab's reload into it) is not handed the unlock of an older one
 * (src/account-session.ts); code already running in the origin can still claim any build. The
 * development server writes none and reads as "development".
 */
const buildIdentity = (
  configName: string,
  selected?: SelectedConfig,
): Plugin => {
  const included = (name: string) =>
    siteAssets.has(name) || (name === configName && !selected);
  const source = sourceCommit();
  let publicDir = "";
  return {
    name: "seal-build-identity",
    configResolved(config) {
      publicDir = config.publicDir;
    },
    writeBundle(options) {
      if (!options.dir || !publicDir) return;
      if (selected)
        writeFileSync(join(options.dir, configName), selected.read());
      for (const entry of readdirSync(publicDir)) {
        if (included(entry))
          cpSync(join(publicDir, entry), join(options.dir, entry), {
            recursive: true,
          });
      }
    },
    transformIndexHtml: {
      order: "post",
      handler(html, { bundle }) {
        if (!bundle) return;
        const hash = createHash("sha256").update(html);
        for (const name of Object.keys(bundle).sort()) {
          const file = bundle[name];
          hash.update(`\0${name}\0`);
          hash.update(file.type === "chunk" ? file.code : file.source);
        }
        const publicCode = publicDir
          ? readdirSync(publicDir, { recursive: true, encoding: "utf8" })
              .filter(
                (name) =>
                  included(name.split(/[\\/]/, 1)[0]) && RUNS_CODE.test(name),
              )
              .sort()
          : [];
        if (selected) {
          hash.update(`\0public/${configName}\0`);
          hash.update(selected.read());
        }
        for (const name of publicCode) {
          hash.update(`\0public/${name}\0`);
          hash.update(readFileSync(join(publicDir, name)));
        }
        return [
          {
            tag: "meta",
            attrs: {
              name: "seal-build",
              content: hash.digest("hex").slice(0, 32),
            },
            injectTo: "head-prepend",
          },
          // After the hash: the commit names the source, not the build's files.
          ...(source
            ? [
                {
                  tag: "meta",
                  attrs: {
                    name: "seal-source",
                    content: source.commit,
                    "data-date": source.date,
                    ...(source.modified ? { "data-modified": "true" } : {}),
                  },
                  injectTo: "head-prepend" as const,
                },
              ]
            : []),
        ];
      },
    },
  };
};
const appRoot = fileURLToPath(new URL("./", import.meta.url));

/**
 * The commit a build was made from, for Settings' "About SEAL" (`<meta name="seal-source">`):
 * `SEAL_SOURCE_COMMIT` when set (a build from a source archive), else git's HEAD, with its commit
 * date, and "modified" when tracked files differ from it. Deploys build a clean worktree of the
 * pushed commit (scripts/git-hooks/pre-push). Not in `seal-build`: a commit that changes no code
 * keeps its build's identity.
 */
function sourceCommit() {
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: appRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  const given = process.env.SEAL_SOURCE_COMMIT?.trim().toLowerCase();
  try {
    const commit = given || git("rev-parse", "HEAD");
    if (!/^[0-9a-f]{40}$/.test(commit)) return undefined;
    let date = "";
    let modified = false;
    try {
      date = git("show", "-s", "--format=%cs", commit);
      modified =
        !given && git("status", "--porcelain", "--untracked-files=no") !== "";
    } catch {
      /* A commit git doesn't have here: named, undated. */
    }
    return { commit, date, modified };
  } catch {
    return undefined;
  }
}
export default defineConfig(({ command, mode, isPreview }) => {
  // An installed app must not inherit the developer's local web integrations.
  const nativeBuild = command === "build" && process.env.VITE_SHELL === "app";
  const env = nativeBuild
    ? process.env
    : { ...loadEnv(mode, appRoot, "VITE_"), ...process.env };
  const shell = env.VITE_SHELL === "app" ? "app" : "web";
  // The app reaches no Vercel function, so it screens no deposits (as the mirrors).
  const screening = shell === "web" && depositScreeningEnabled(env);
  const configName = (env.VITE_CONFIG_URL || "/local-config.json").slice(1);
  const configFile =
    configName === "mainnet-config.json"
      ? join(
          process.env.SEAL_WALLET_REHEARSAL_RUN ||
            fileURLToPath(
              new URL(
                process.env.SEAL_WALLET_BUILD_NETWORK === "base"
                  ? "../../config/base"
                  : "../../config/ethereum",
                import.meta.url,
              ),
            ),
          configName,
        )
      : configName === "testnet-config.json"
        ? join(
            process.env.SEAL_TESTNET_RUN ||
              fileURLToPath(new URL("../../config/sepolia", import.meta.url)),
            configName,
          )
        : undefined;

  const readConfig =
    configName === "networks-config.json"
      ? () =>
          walletCatalog((path) => readFileSync(join(appRoot, "../..", path)))
      : configFile
        ? () => readFileSync(configFile)
        : undefined;
  // The CSP, build identity and emitted asset all use one snapshot.
  const snapshot = command === "build" ? readConfig?.() : undefined;
  const selected = readConfig
    ? { name: configName, read: () => snapshot ?? readConfig() }
    : undefined;

  return {
    envDir: nativeBuild ? false : appRoot,
    // The Apple parity suite starts two servers with different defines.
    // Sharing optimized dependencies can invalidate an in-flight page load.
    cacheDir:
      process.env.SEAL_APPLE_TEST === "1"
        ? `node_modules/.vite-apple/${shell}`
        : undefined,
    define: {
      // Where this build serves its prover: /prover/<version>/ (scripts/build/stark-prover-version.ts).
      "import.meta.env.VITE_STARK_PROVER": JSON.stringify(starkProverVersion()),
      "import.meta.env.VITE_DEPOSIT_SCREENING": JSON.stringify(
        screening ? "true" : "false",
      ),
      // The website ("web") or the SEAL app ("app", apps/native): src/platform/shell.ts. A
      // constant, so the website's bundle drops the app's code.
      "import.meta.env.VITE_SHELL": JSON.stringify(shell),
    },
    plugins: [
      react(),
      buildIdentity(configName, selected),
      frontendPolicyPlugin({
        appRoot,
        env,
        selectedConfig: selected?.read,
        previewServer: Boolean(isPreview),
        development: command === "serve" && !isPreview,
      }),
      {
        name: "seal-market-api",
        configureServer(server) {
          server.middlewares.use(marketMiddleware(screening, selected));
        },
        configurePreviewServer(server) {
          server.middlewares.use(marketMiddleware(screening));
        },
      },
    ],
    worker: {
      rollupOptions: {
        output: {
          entryFileNames: "assets/workers/[name]-[hash].js",
          chunkFileNames: "assets/workers/[name]-[hash].js",
        },
      },
    },
    build: {
      copyPublicDir: false,
      manifest: true,
      // The app's copy of the site, beside the website's (apps/native/src-tauri/tauri.conf.json).
      outDir: shell === "app" ? "dist-app" : "dist",
    },
    server: {
      fs: { allow: [fileURLToPath(new URL("../../", import.meta.url))] },
      cors: false,
      port: 5173,
      strictPort: true,
      // Long proof qualification runs must survive unrelated source rebuilds.
      hmr: process.env.SEAL_DISABLE_HMR === "1" ? false : undefined,
      watch:
        process.env.SEAL_DISABLE_HMR === "1"
          ? null
          : {
              ignored: [
                "**/playwright-report/**",
                "**/playwright-report-*/**",
                "**/test-results/**",
                "**/test-results-*/**",
                "**/e2e/**",
                "**/*.test.ts",
              ],
            },
    },
    preview: { cors: false },
    test: {
      include: ["src/**/*.test.{ts,tsx}", "server/**/*.test.ts"],
      setupFiles: ["./src/test-storage-setup.ts"],
    },
  };
});

import type { Connect, Plugin } from "vite";
import {
  candleOrigin,
  ethereumMarketFallback,
} from "../../apps/shared/margin-markets.ts";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  hostedRelayerSettings,
  bindHostedRelayer,
} from "../../apps/web/src/hosted-relayer-config.ts";
export const PROOF_WORKER_CSP =
  "default-src 'none'; script-src 'self' blob: 'wasm-unsafe-eval'; connect-src 'self'; worker-src 'self' blob:";
/**
 * Worker scripts served with PROOF_WORKER_CSP instead of the document policy: the unlock service
 * worker, which holds an open account's key in memory and must reach no other origin.
 */
export const WORKER_SCRIPTS = ["/unlock-worker.js"];
/**
 * Directories served with PROOF_WORKER_CSP, every file in them: the hash-based prover's module
 * worker, its two WASM builds and the WASM-threads pool's workers (`/prover/**`).
 */
export const WORKER_DIRECTORIES = ["/prover/", "/assets/workers/"];

/** Whether a request path is served with PROOF_WORKER_CSP. */
export function isWorkerPath(path: string | undefined): boolean {
  const name = path?.split("?")[0] ?? "";
  return (
    WORKER_SCRIPTS.includes(name) ||
    WORKER_DIRECTORIES.some(
      (directory) => name.startsWith(directory) && !name.includes(".."),
    )
  );
}

// Keep these in sync with the hosted configuration.
// - COOP same-origin and COEP require-corp make the page cross-origin isolated, which the
//   prover's WASM threads (SharedArrayBuffer) need. A page opened by a foreign site loses its
//   opener reference, and so does a foreign page the app opens (its links are noopener anyway).
// - require-corp, not credentialless: the CSP already confines images, fonts, scripts and frames
//   to this origin (and data:/blob:), so no cross-origin no-cors resource is loaded, and Safari
//   supports require-corp only. CORS fetches (RPC, relayer, archive) are not affected.
export const FRONTEND_SECURITY_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "X-Frame-Options": "DENY",
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Embedder-Policy": "require-corp",
  "Cross-Origin-Resource-Policy": "same-origin",
  "Origin-Agent-Cluster": "?1",
  "Permissions-Policy":
    "camera=(self), microphone=(), geolocation=(), payment=(), usb=()",
};

type Endpoints = {
  kind?: undefined;
  chainId?: number;
  pool?: string;
  local?: boolean;
  preview?: boolean;
  fork?: { chainId: number };
  rpcUrl?: string;
  rpcFallbacks?: string[];
  archiveUrl?: string;
  archiveReplicas?: string[];
  relayerUrl?: string;
  relayers?: string[];
  relayerSubmissionKey?: string;
};
type Catalog =
  | Endpoints
  | { kind: "seal-deployments"; deployments: Endpoints[] };

export function frontendPolicy(
  configurations: Catalog[],
  {
    development = false,
    rehearsal = false,
    walletConnect = false,
    customRpc = false,
    relayer = undefined as string | undefined,
  } = {},
) {
  const connect = new Set(["'self'"]);
  if (customRpc) {
    // Users choose their RPC locally; its origin is not known at build time.
    // This exception grants network access only, never scripts or frames.
    // Proof workers retain their separate self-only network policy.
    connect.add("https:");
    connect.add("http://localhost:*");
    connect.add("http://127.0.0.1:*");
  }
  const relay = hostedRelayerSettings(relayer);
  if (relay) {
    bindHostedRelayer(
      configurations
        .flatMap((c) => (c.kind === "seal-deployments" ? c.deployments : [c]))
        .filter(
          (c): c is Endpoints & { chainId: number; pool: string } =>
            typeof c.chainId === "number" && typeof c.pool === "string",
        ),
      relayer,
    );
    connect.add(relay.url);
  }
  for (const catalog of configurations) {
    const deployments =
      catalog.kind === "seal-deployments" ? catalog.deployments : [catalog];
    for (const config of deployments) {
      for (const endpoint of [
        config.rpcUrl,
        ...(config.rpcFallbacks ?? []),
        config.archiveUrl,
        ...(config.archiveReplicas ?? []),
        config.relayerUrl,
        ...(config.relayers ?? []),
      ].filter((value): value is string => Boolean(value))) {
        const url = new URL(endpoint);
        if (
          !["http:", "https:"].includes(url.protocol) ||
          url.username ||
          url.password ||
          (!development &&
            (config.local || url.protocol !== "https:") &&
            !(
              rehearsal &&
              config.local &&
              (config.fork?.chainId === 1 || config.fork?.chainId === 8453) &&
              ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)
            ))
        )
          throw new Error(
            "Hosted CSP requires reviewed HTTPS deployment endpoints",
          );
        connect.add(url.origin);
      }
    }
  }
  const scripts = ["'self'", "'wasm-unsafe-eval'"];
  const frames = [],
    images = ["'self'", "data:", "blob:"],
    fonts = ["'self'"];
  if (development) {
    // Vite's refresh bootstrap is inline; ephemeral loopback endpoints are used
    // by the fork/replica drills. Neither exception appears in hosted output.
    // CSP host sources cannot express IPv6 literals: browsers drop "[::1]" with
    // a console error on every page load, so it is not listed.
    scripts.push("'unsafe-inline'");
    for (const host of ["localhost", "127.0.0.1"]) {
      connect.add(`http://${host}:*`);
      connect.add(`ws://${host}:*`);
    }
  }
  if (walletConnect) {
    // Only when the deployment enables the optional WalletConnect connector.
    for (const name of ["rpc", "relay", "keys", "notify", "echo", "push"])
      for (const suffix of ["com", "org"])
        connect.add(`https://${name}.walletconnect.${suffix}`);
    for (const suffix of ["com", "org"]) {
      connect.add(`wss://relay.walletconnect.${suffix}`);
      connect.add(`https://api.web3modal.${suffix}`);
      frames.push(`https://verify.walletconnect.${suffix}`);
      images.push(`https://api.web3modal.${suffix}`);
    }
    fonts.push("https://fonts.reown.com");
  }
  const directives = {
    "default-src": ["'none'"],
    "base-uri": ["'none'"],
    "object-src": ["'none'"],
    "script-src": scripts,
    "style-src": ["'self'", "'unsafe-inline'"],
    "connect-src": [...connect].sort(),
    "img-src": images,
    "font-src": fonts,
    "manifest-src": ["'self'"],
    "worker-src": ["'self'", "blob:"],
    "frame-src": frames.length ? frames : ["'none'"],
    "form-action": ["'none'"],
  };
  const meta = Object.entries(directives)
    .map(([name, values]) => `${name} ${values.join(" ")}`)
    .join("; ");
  return {
    meta,
    header: `${meta}; frame-ancestors 'none'`,
    worker: PROOF_WORKER_CSP,
  };
}

function securityHeaders(policy: {
  worker: string;
  header: string;
}): Connect.NextHandleFunction {
  return (request, response, next) => {
    for (const [name, value] of Object.entries(FRONTEND_SECURITY_HEADERS))
      response.setHeader(name, value);
    response.setHeader(
      "Content-Security-Policy",
      isWorkerPath(request.url) ? policy.worker : policy.header,
    );
    next();
  };
}

export function frontendPolicyPlugin({
  appRoot,
  env,
  development,
  previewServer = false,
  testnetConfig,
}: {
  appRoot: string;
  env: Record<string, string | undefined>;
  development: boolean;
  previewServer?: boolean;
  testnetConfig?: string;
}) {
  let policy: ReturnType<typeof frontendPolicy>;
  return {
    name: "seal-frontend-policy",
    async configResolved() {
      if (previewServer) return;
      const preview = JSON.parse(
        await readFile(resolve(appRoot, "public/preview-config.json"), "utf8"),
      );
      const path =
        env.VITE_CONFIG_URL ||
        (development ? "/local-config.json" : "/preview-config.json");
      if (
        !path.startsWith("/") ||
        path.includes("..") ||
        path.includes("?") ||
        path.includes("#")
      )
        throw new Error(
          "CSP generation requires a local deployment catalog file",
        );
      const file =
        (path === "/testnet-config.json" || path === "/mainnet-config.json") &&
        testnetConfig
          ? testnetConfig
          : development && path.startsWith("/@fs/")
            ? path.slice(4)
            : resolve(appRoot, "public", path.slice(1));
      let config;
      try {
        config = JSON.parse(await readFile(file, "utf8"));
      } catch (error) {
        if (
          !env.VITE_CONFIG_URL &&
          development &&
          error instanceof Error &&
          "code" in error &&
          error.code === "ENOENT"
        )
          config = preview;
        else throw error;
      }
      const basePreview = JSON.parse(
        await readFile(
          resolve(appRoot, "public/preview-base-config.json"),
          "utf8",
        ),
      );
      const customRpc = development || path === "/testnet-config.json";
      // The Gas Station also reads the public Base fee oracle. On builds
      // with pinned origins include the sandbox RPC fallback and opt-in
      // candles. Neither endpoint belongs in the proof worker policy.
      policy = frontendPolicy(
        [
          config,
          preview,
          basePreview,
          { rpcUrl: "https://mainnet.base.org" },
          ...(!customRpc
            ? [ethereumMarketFallback, candleOrigin].map((rpcUrl) => ({
                rpcUrl,
              }))
            : []),
        ],
        {
          development,
          rehearsal: Boolean(process.env.SEAL_WALLET_REHEARSAL_RUN),
          // The Sepolia settings accept a browser-local RPC. Its origin isn't
          // known at build time. Keep the mainnet and sandbox policies pinned.
          customRpc,
          walletConnect: false,
          relayer: env.VITE_SEAL_RELAYER,
        },
      );
    },
    transformIndexHtml() {
      return [
        {
          tag: "meta",
          attrs: {
            "http-equiv": "Content-Security-Policy",
            content: policy.meta,
          },
          injectTo: "head-prepend",
        },
      ];
    },
    configureServer(server) {
      server.middlewares.use(securityHeaders(policy));
    },
    async configurePreviewServer(server) {
      const file = resolve(
        server.config.root,
        server.config.build.outDir,
        "security-headers.json",
      );
      const { document, proofWorker } = JSON.parse(
        await readFile(file, "utf8"),
      );
      if (
        typeof document !== "string" ||
        !document.trim() ||
        typeof proofWorker !== "string" ||
        !proofWorker.trim()
      )
        throw new Error(
          "Built wallet document and worker security policies are required",
        );
      server.middlewares.use(
        securityHeaders({ header: document, worker: proofWorker }),
      );
    },
    generateBundle() {
      this.emitFile({
        type: "asset",
        fileName: "security-headers.json",
        source:
          JSON.stringify(
            { document: policy.header, proofWorker: policy.worker },
            null,
            2,
          ) + "\n",
      });
    },
  } satisfies Plugin;
}

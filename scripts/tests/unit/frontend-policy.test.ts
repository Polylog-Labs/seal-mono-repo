import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  frontendPolicy,
  frontendPolicyPlugin,
  PROOF_WORKER_CSP,
  WORKER_SCRIPTS,
  WORKER_DIRECTORIES,
  FRONTEND_SECURITY_HEADERS,
  isWorkerPath,
} from "../../lib/frontend-policy.ts";
import { checkedStarkProver } from "../../build/release-stark-prover.ts";
import {
  walletCatalog,
  walletHostingConfig,
  walletInputs,
} from "../../lib/wallet-inputs.ts";

for (const network of ["ethereum", "base"] as const) {
  test(`${network} wallet uses its pinned hosts and preserves the shared security headers`, async () => {
    const root = fileURLToPath(new URL("../../../", import.meta.url));
    const file = walletHostingConfig("mainnet", network);
    assert.equal(file, `apps/web/vercel.${network}.json`);
    assert.ok(walletInputs("mainnet", network).includes(file));
    const shared = JSON.parse(
      await readFile(join(root, walletHostingConfig("testnet")), "utf8"),
    );
    const config = JSON.parse(await readFile(join(root, file), "utf8"));
    const plugin = frontendPolicyPlugin({
      appRoot: join(root, "apps/web"),
      env: { VITE_CONFIG_URL: "/mainnet-config.json" },
      development: false,
      selectedConfig: () =>
        readFileSync(join(root, "config", network, "mainnet-config.json")),
    });
    await plugin.configResolved();
    const meta = plugin.transformIndexHtml()[0].attrs.content;
    const hosts = meta.split("connect-src ")[1].split(";")[0].split(" ");
    assert.ok(hosts.includes(`https://intent-${network}.sealpool.app`));
    assert.ok(!hosts.includes("https://intent.sealpool.app"));
    assert.ok(
      hosts.every(
        (host) => host === "'self'" || /^https:\/\/[a-z0-9.-]+$/.test(host),
      ),
    );
    // Hosting must use the same policy as the actual production bundle.
    // Only the build target and the document policy differ from Sepolia.
    shared.buildCommand = shared.buildCommand.replace(
      "--target testnet",
      `--target mainnet --network ${network}`,
    );
    shared.headers
      .find((route) => route.source === "/(.*)")
      .headers.find(
        (header) => header.key === "Content-Security-Policy",
      ).value = meta + "; frame-ancestors 'none'";
    assert.deepEqual(config, shared);
  });
}

test("the combined wallet pins the three live networks and keeps workers confined", async () => {
  const root = fileURLToPath(new URL("../../../", import.meta.url));
  const selectedConfig = () =>
    walletCatalog((file) => readFileSync(join(root, file)));
  const catalog = JSON.parse(selectedConfig().toString());
  assert.deepEqual(
    catalog.deployments.map((entry) => entry.chainId),
    [1, 8453, 11155111],
  );
  assert.equal(
    catalog.defaultDeploymentId,
    catalog.deployments[2].deploymentId,
  );
  const plugin = frontendPolicyPlugin({
    appRoot: join(root, "apps/web"),
    env: { VITE_CONFIG_URL: "/networks-config.json" },
    development: false,
    selectedConfig,
  });
  await plugin.configResolved();
  const meta = plugin.transformIndexHtml()[0].attrs.content;
  const hosts = meta.split("connect-src ")[1].split(";")[0].split(" ");
  assert.ok(
    hosts.every(
      (host) => host === "'self'" || /^https:\/\/[a-z0-9.-]+$/.test(host),
    ),
  );
  for (const config of catalog.deployments)
    for (const endpoint of [
      config.relayerUrl,
      config.rpcUrl,
      ...config.rpcFallbacks,
    ])
      assert.ok(hosts.includes(new URL(endpoint).origin));
  const shared = JSON.parse(
    await readFile(join(root, walletHostingConfig("testnet")), "utf8"),
  );
  shared.buildCommand = shared.buildCommand.replace(
    "--target testnet",
    "--target networks",
  );
  shared.headers
    .find((route) => route.source === "/(.*)")
    .headers.find((header) => header.key === "Content-Security-Policy").value =
    meta + "; frame-ancestors 'none'";
  const config = JSON.parse(
    await readFile(join(root, walletHostingConfig("networks")), "utf8"),
  );
  assert.deepEqual(config, shared);
});

test("custom RPC access allows HTTPS and loopback transport while keeping scripts and proof workers confined", () => {
  const policy = frontendPolicy([{ rpcUrl: "https://rpc.example" }], {
    customRpc: true,
  });
  assert.match(policy.header, /connect-src [^;]*https:/);
  assert.match(policy.header, /http:\/\/127.0.0.1:\*/);
  assert.doesNotMatch(policy.header, /connect-src [^;]*\shttp:\s/);
  assert.match(policy.header, /script-src 'self' 'wasm-unsafe-eval';/);
  assert.match(policy.header, /frame-src 'none';/);
  assert.equal(policy.worker, PROOF_WORKER_CSP);
});

test("the Sepolia page and Vercel both allow the RPC chosen in Settings", async () => {
  const appRoot = fileURLToPath(new URL("../../../apps/web/", import.meta.url));
  const testnetConfig = fileURLToPath(
    new URL("../../../config/sepolia/testnet-config.json", import.meta.url),
  );
  const builtPolicy = async (path: string) => {
    const plugin = frontendPolicyPlugin({
      appRoot,
      selectedConfig:
        path === "/preview-config.json"
          ? undefined
          : () => readFileSync(testnetConfig),
      development: false,
      env: { VITE_CONFIG_URL: path },
    });
    await plugin.configResolved();
    return plugin.transformIndexHtml()[0].attrs.content;
  };
  const meta = await builtPolicy("/testnet-config.json");
  const vercel = JSON.parse(
    await readFile(join(appRoot, "vercel.sepolia.json"), "utf8"),
  );
  const header = vercel.headers
    .find((rule) => rule.source === "/(.*)")
    .headers.find((h) => h.key === "Content-Security-Policy").value;
  assert.equal(header, meta + "; frame-ancestors 'none'");
  assert.match(meta, /manifest-src 'self';/);
  assert.match(meta, /connect-src [^;]*\shttps:(?:\s|;)/);
  assert.match(meta, /script-src 'self' 'wasm-unsafe-eval';/);
  assert.doesNotMatch(meta, /ws:|unsafe-eval' 'unsafe-inline/);
  for (const path of ["/preview-config.json", "/mainnet-config.json"]) {
    const documentPolicy = await builtPolicy(path);
    for (const origin of [
      "https://api.geckoterminal.com",
      "https://eth.drpc.org",
    ]) {
      assert.ok(
        documentPolicy
          .split("connect-src ")[1]
          .split(";")[0]
          .split(" ")
          .includes(origin),
      );
      assert.ok(!PROOF_WORKER_CSP.includes(origin));
    }
    assert.doesNotMatch(
      documentPolicy,
      /connect-src [^;]*\shttps:(?:\s|;)|localhost|127\.0\.0\.1/,
    );
  }
});

test("hosted CSP confines network access to deployment endpoints and optional connectors", () => {
  const config = {
    rpcUrl: "https://rpc.example/path?publicProjectId=1",
    rpcFallbacks: ["https://backup.example"],
    archiveUrl: "https://archive.example",
    relayerUrl: "https://relay.example",
  };
  const policy = frontendPolicy([config]);
  assert.match(
    policy.header,
    /connect-src 'self' https:\/\/archive.example https:\/\/backup.example https:\/\/relay.example https:\/\/rpc.example/,
  );
  assert.match(policy.header, /frame-ancestors 'none'/);
  assert.doesNotMatch(
    policy.header,
    /'unsafe-eval'|localhost|127\.0\.0\.1|google|walletconnect|\*|publicProjectId/,
  );
  assert.match(policy.header, /script-src 'self' 'wasm-unsafe-eval';/);
  assert.match(policy.worker, /connect-src 'self';/);
  for (const change of [
    { local: true },
    { rpcUrl: "http://remote.example" },
    { rpcUrl: "https://user:pass@rpc.example" },
  ])
    assert.throws(
      () => frontendPolicy([{ ...config, ...change }]),
      /reviewed HTTPS/,
    );
  const optional = frontendPolicy([config], { walletConnect: true });
  assert.match(optional.header, /wss:\/\/relay.walletconnect.com/);
  assert.doesNotMatch(
    optional.header,
    /pulse.walletconnect|google|\*|'unsafe-eval'/,
  );
});

test("development exceptions stay out of hosted output and worker header matches the deployment file", async () => {
  const local = frontendPolicy(
    [{ local: true, rpcUrl: "http://127.0.0.1:8546" }],
    { development: true },
  );
  assert.match(local.header, /ws:\/\/127.0.0.1:\*/);
  assert.match(
    local.header,
    /script-src 'self' 'wasm-unsafe-eval' 'unsafe-inline'/,
  );
  const config = JSON.parse(
    await readFile(
      new URL("../../../apps/web/vercel.json", import.meta.url),
      "utf8",
    ),
  );
  const headers = Object.fromEntries(
    config.headers
      .find((entry) => entry.source === "/(.*)")
      .headers.map(({ key, value }) => [key, value]),
  );
  for (const [key, value] of Object.entries(FRONTEND_SECURITY_HEADERS))
    assert.equal(
      headers[key],
      value,
      `Hosted isolation header differs: ${key}`,
    );
  assert.match(headers["Content-Security-Policy"], /frame-ancestors 'none'/);
  for (const source of [
    ...WORKER_SCRIPTS,
    ...WORKER_DIRECTORIES.map((directory) => `${directory}(.*)`),
  ])
    assert.equal(
      config.headers
        .find((entry) => entry.source === source)
        .headers.find((entry) => entry.key === "Content-Security-Policy").value,
      PROOF_WORKER_CSP,
    );
});

test("private app does not load third-party analytics in the account execution context", async () => {
  const entry = await readFile(
    new URL("../../../apps/web/src/main.tsx", import.meta.url),
    "utf8",
  );
  assert.doesNotMatch(entry, /@vercel\/analytics|<Analytics/);
});

test("published Sepolia CSP uses HTTPS relaying without environment settings", async () => {
  const config = JSON.parse(
    await readFile(
      new URL(
        "../../../apps/web/test-support/sepolia-config.json",
        import.meta.url,
      ),
      "utf8",
    ),
  );
  const policy = frontendPolicy([config]);
  assert.match(policy.header, /https:\/\/intent\.sealpool\.app/);
  for (const endpoint of [config.rpcUrl, ...config.rpcFallbacks])
    assert.ok(policy.header.includes(new URL(endpoint).origin));
  assert.doesNotMatch(policy.header, /neon\.tech|postgres/);
});

test("hosted relayer settings add only the deployment-bound HTTPS origin to CSP", () => {
  const deployment = {
    rpcUrl: "https://rpc.example",
    chainId: 11155111,
    pool: "0x" + "12".repeat(20),
  };
  const settings = {
    chainId: deployment.chainId,
    pool: deployment.pool,
    url: "https://relay.example.com",
    submissionKey: "0x" + "34".repeat(1216),
  };
  const policy = frontendPolicy(
    [
      { rpcUrl: "https://fee-oracle.example", chainId: deployment.chainId },
      { kind: "seal-deployments", deployments: [deployment] },
    ],
    {
      relayer: JSON.stringify(settings),
    },
  );
  assert.ok(policy.header.includes("https://fee-oracle.example"));
  assert.throws(
    () =>
      frontendPolicy(
        [{ rpcUrl: "https://fee-oracle.example", chainId: deployment.chainId }],
        { relayer: JSON.stringify(settings) },
      ),
    /does not match/,
  );
  assert.match(policy.header, /https:\/\/relay\.example\.com/);
  assert.throws(
    () =>
      frontendPolicy([deployment], {
        relayer: JSON.stringify({ ...settings, pool: "0x" + "56".repeat(20) }),
      }),
    /does not match/,
  );
  assert.throws(
    () =>
      frontendPolicy([deployment], {
        relayer: JSON.stringify({
          ...settings,
          url: "https://user:secret@relay.example.com",
        }),
      }),
    /Invalid VITE_SEAL_RELAYER/,
  );
});

test("SEAL deployment and environment settings allow the configured intent origin", () => {
  const config = {
    chainId: 11155111,
    pool: "0x" + "12".repeat(20),
    relayerUrl: "https://intent.sealpool.app",
    relayerSubmissionKey: "0x" + "34".repeat(1216),
  };
  for (const url of [
    undefined,
    config.relayerUrl,
    "https://intent.sealpool.app",
  ]) {
    const policy = frontendPolicy([config], {
      relayer:
        url &&
        JSON.stringify({
          chainId: config.chainId,
          pool: config.pool,
          url,
          submissionKey: config.relayerSubmissionKey,
        }),
    });
    assert.match(policy.header, /https:\/\/intent\.sealpool\.app/);
    assert.doesNotMatch(policy.header, /https:\/\/relay\.sealpool\.app/);
  }
});

test("hosted pages are cross-origin isolated and the prover directory gets the worker policy", () => {
  assert.equal(
    FRONTEND_SECURITY_HEADERS["Cross-Origin-Opener-Policy"],
    "same-origin",
  );
  assert.equal(
    FRONTEND_SECURITY_HEADERS["Cross-Origin-Embedder-Policy"],
    "require-corp",
  );
  for (const path of [
    "/unlock-worker.js",
    "/prover/0123456789abcdef/stark-prover.js",
    "/prover/0123456789abcdef/pkg-threads/snippets/wasm-bindgen-rayon-0/src/workerHelpers.js",
    "/prover/0123456789abcdef/pkg/seal_wasm_bg.wasm?x=1",
  ])
    assert.ok(isWorkerPath(path), path);
  for (const path of [
    "/",
    "/sandbox",
    "/prover",
    "/prover.js",
    "/provers/x.js",
    undefined,
  ])
    assert.ok(!isWorkerPath(path), String(path));
});

test("the pinned STARK prover the app serves under /prover/ matches its manifest and sources", async () => {
  const manifest = await checkedStarkProver();
  for (const build of ["pkg", "pkg-threads"])
    assert.ok(manifest.files[`${build}/seal_wasm_bg.wasm`].bytes > 1_000_000);
  assert.ok(
    Object.keys(manifest.files).some((path) =>
      /^pkg-threads\/snippets\/wasm-bindgen-rayon-[0-9a-f]+\/src\/workerHelpers\.js$/.test(
        path,
      ),
    ),
  );
});

test("preview serves the build's document and worker policies without a source catalog", async () => {
  const dir = await mkdtemp(join(tmpdir(), "seal-preview-policy-"));
  try {
    const built = frontendPolicy([{ rpcUrl: "https://reviewed.example" }]);
    const plugin = frontendPolicyPlugin({
      appRoot: dir,
      development: false,
      previewServer: true,
      env: {},
    });
    await plugin.configResolved();
    const records = new Map<string, string>();
    const server = {
      config: { root: dir, build: { outDir: "." } },
      middlewares: {
        use(handler) {
          for (const url of ["/", "/prover/main.js", "/unlock-worker.js"])
            handler(
              { url },
              {
                setHeader(name, value) {
                  if (name === "Content-Security-Policy")
                    records.set(url, value);
                },
              },
              () => {},
            );
        },
      },
    };
    await assert.rejects(plugin.configurePreviewServer(server), {
      code: "ENOENT",
    });
    const file = join(dir, "security-headers.json");
    await writeFile(file, JSON.stringify({ document: built.header }));
    await assert.rejects(
      plugin.configurePreviewServer(server),
      /document and worker/,
    );
    await writeFile(
      file,
      JSON.stringify({ document: built.header, proofWorker: built.worker }),
    );
    await plugin.configurePreviewServer(server);
    assert.equal(records.get("/"), built.header);
    assert.equal(records.get("/prover/main.js"), built.worker);
    assert.equal(records.get("/unlock-worker.js"), built.worker);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a wallet build emits the document and worker policies and only falls back for the default development catalog", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "seal-wallet-policy-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const catalog = { rpcUrl: "https://preview.example" };
  const base = { rpcUrl: "https://second.example" };
  await mkdir(join(root, "public"));
  await writeFile(
    join(root, "public", "preview-config.json"),
    JSON.stringify(catalog),
  );
  await writeFile(
    join(root, "public", "preview-base-config.json"),
    JSON.stringify(base),
  );
  const plugin = (development: boolean, path?: string) =>
    frontendPolicyPlugin({
      appRoot: root,
      development,
      env: { VITE_CONFIG_URL: path },
    });
  await assert.rejects(
    plugin(false, "https://catalog.example").configResolved(),
    /local deployment catalog/,
  );
  await assert.rejects(plugin(true, "/missing.json").configResolved(), {
    code: "ENOENT",
  });
  await assert.rejects(plugin(false, "/missing.json").configResolved(), {
    code: "ENOENT",
  });
  const development = plugin(true);
  await development.configResolved();
  const policy = development.transformIndexHtml()[0].attrs.content;
  assert.match(policy, /https:\/\/preview\.example/);
  assert.match(policy, /https:\/\/second\.example/);

  const hosted = plugin(false);
  await hosted.configResolved();
  const files = new Map<string, string>();
  Reflect.apply(
    hosted.generateBundle,
    {
      emitFile(asset: { type: string; fileName: string; source: string }) {
        assert.equal(asset.type, "asset");
        files.set(asset.fileName, asset.source);
      },
    },
    [],
  );
  const expected = frontendPolicy([
    catalog,
    base,
    { rpcUrl: "https://mainnet.base.org" },
    { rpcUrl: "https://eth.drpc.org" },
    { rpcUrl: "https://api.geckoterminal.com" },
  ]);
  assert.deepEqual(JSON.parse(files.get("security-headers.json")!), {
    document: expected.header,
    proofWorker: expected.worker,
  });
});

test("loopback catalogs are confined to Ethereum and Base rehearsals", () => {
  const local = {
    local: true,
    fork: { chainId: 1 },
    rpcUrl: "http://localhost:8545",
  };
  for (const chainId of [1, 8453]) {
    const catalog = { ...local, fork: { chainId } };
    const policy = frontendPolicy([catalog], { rehearsal: true });
    assert.match(policy.header, /http:\/\/localhost:8545/);
    assert.throws(() => frontendPolicy([catalog]), /requires reviewed HTTPS/);
  }
  assert.throws(
    () =>
      frontendPolicy([{ ...local, fork: { chainId: 10 } }], {
        rehearsal: true,
      }),
    /requires reviewed HTTPS/,
  );
});

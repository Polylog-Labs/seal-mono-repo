import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import {
  frontendPolicy,
  PROOF_WORKER_CSP,
  WORKER_SCRIPTS,
  WORKER_DIRECTORIES,
  FRONTEND_SECURITY_HEADERS,
  isWorkerPath,
} from "../../lib/frontend-policy.ts";
import { checkedStarkProver } from "../../build/release-stark-prover.ts";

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
  const rootConfig = JSON.parse(
    await readFile(new URL("../../../vercel.json", import.meta.url), "utf8"),
  );
  assert.deepEqual(
    rootConfig.headers,
    config.headers,
    "Root and apps/web hosting must enforce the same response policy",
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
  const policy = frontendPolicy([deployment], {
    relayer: JSON.stringify(settings),
  });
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

import { afterEach, expect, it, vi } from "vitest";
import deployed from "../test-support/sepolia-config.json";
import sandbox from "../public/preview-config.json";
import {
  discoverRelayer,
  onionRelayerCatalog,
  validateCatalog,
  validateConfig,
} from "./config";
import { UNSOUND_XWING_KEY, testXWingKey } from "../test-support/xwing-key";

// The hosted Sepolia configuration, as a mirror package serves it.
const sepolia = validateConfig({
  ...deployed,
  relayerUrl: "https://intent.sealpool.app",
  relayerTransport: "private-queue",
  relayerDiscoverKey: true,
});
const catalog = validateCatalog({
  version: 1,
  kind: "seal-deployments",
  defaultDeploymentId: sepolia.deploymentId,
  deployments: [sepolia, validateConfig(sandbox)],
});
const onion =
  "http://mirror2u5bpdqr7nkbezxnwcmh5p5s64cnohmn2gerzwxgb5frsbhyd.onion";
const key = testXWingKey("ab");
/** The page as a relayer's onion service serves it. */
const openedAt = (origin: string) =>
  vi.stubGlobal("location", {
    origin,
    hostname: new URL(origin).hostname,
  });

afterEach(() => vi.unstubAllGlobals());

it("relays through the onion origin that served the app", () => {
  openedAt(onion);
  const mirrored = onionRelayerCatalog(catalog, onion);
  expect(mirrored.deployments[0].relayerUrl).toBe(onion);
  expect(mirrored.deployments[0].relayerDiscoverKey).toBe(true);
  expect(mirrored.deployments[0].relayerSubmissionKey).toBeUndefined();
  // The sandbox relays nothing and is left alone.
  expect(mirrored.deployments[1]).toEqual(catalog.deployments[1]);
});

it("keeps the packaged relayer on every other host", () => {
  for (const origin of [
    undefined,
    "https://app.sealpool.app",
    "https://bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi.ipfs.dweb.link",
    "https://sealpool.eth.limo",
    "https://mirror.onion.example",
    // An onion over HTTPS would need a certificate the mirror does not have.
    "https://mirror2u5bpdqr7nkbezxnwcmh5p5s64cnohmn2gerzwxgb5frsbhyd.onion",
  ])
    expect(onionRelayerCatalog(catalog, origin)).toBe(catalog);
  // A deployment that pins its key, rather than discovering it, keeps its relayer.
  const pinned = validateCatalog({
    ...catalog,
    deployments: [
      { ...sepolia, relayerDiscoverKey: undefined, relayerSubmissionKey: key },
    ],
  });
  openedAt(onion);
  expect(onionRelayerCatalog(pinned, onion).deployments[0].relayerUrl).toBe(
    "https://intent.sealpool.app",
  );
});

it("accepts a plain-HTTP relayer only at the page's own onion origin", () => {
  expect(() => validateConfig({ ...sepolia, relayerUrl: onion })).toThrow();
  openedAt(onion);
  expect(validateConfig({ ...sepolia, relayerUrl: onion }).relayerUrl).toBe(
    onion,
  );
  expect(() =>
    validateConfig({
      ...sepolia,
      relayerUrl:
        "http://otherrelayer5bpdqr7nkbezxnwcmh5p5s64cnohmn2gerzwxgb5frs.onion",
    }),
  ).toThrow();
  expect(() =>
    validateConfig({ ...sepolia, relayerUrl: "http://intent.sealpool.app" }),
  ).toThrow();
});

it("discovers the onion relayer's own key and checks its deployment", async () => {
  openedAt(onion);
  const config = onionRelayerCatalog(catalog, onion).deployments[0];
  const info = (submissionKey: string, pool = config.pool) =>
    (async (url: string) => {
      expect(url).toBe(`${onion}/relay/info`);
      return new Response(
        JSON.stringify({
          transport: "private-queue",
          chainId: String(config.chainId),
          pool,
          submissionKey,
        }),
      );
    }) as unknown as typeof fetch;
  const signal = new AbortController().signal;
  const discovered = await discoverRelayer(config, signal, info(key));
  expect(discovered.relayerSubmissionKey).toBe(key);
  await expect(
    discoverRelayer(config, signal, info(UNSOUND_XWING_KEY)),
  ).rejects.toThrow();
  await expect(
    discoverRelayer(config, signal, info(key, `0x${"11".repeat(20)}`)),
  ).rejects.toThrow("identity does not match");
});

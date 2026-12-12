import { afterEach, beforeEach, expect, it, vi } from "vitest";
import sepolia from "../test-support/sepolia-config.json";
import type { Config } from "./types";
import { discoverAccountRelayer, validateConfig } from "./config";
import {
  normalizeRelayerUrl,
  relayerPreferenceKey,
  savedRelayerUrl,
  saveRelayerUrl,
  testRelayerConnection,
  withCustomRelayer,
} from "./relayer-preferences";
import { isMirrorHost } from "./mirror-host";
import { UNSOUND_XWING_KEY, testXWingKey } from "../test-support/xwing-key";

const config = validateConfig(sepolia) as Config;
const key = testXWingKey("cd");
const info = {
  transport: "private-queue",
  mode: "test-subsidy",
  chainId: String(config.chainId),
  pool: config.pool,
  submissionKey: key,
  operations: ["transfer", "withdraw"],
};
let storage: Map<string, string>;
beforeEach(() => {
  storage = new Map();
  vi.stubGlobal("localStorage", {
    getItem: (name: string) => storage.get(name) ?? null,
    setItem: (name: string, value: string) => storage.set(name, value),
    removeItem: (name: string) => storage.delete(name),
  });
});
afterEach(() => vi.unstubAllGlobals());

it("keeps the default relayer and its pinned key until a custom one is saved", () => {
  expect(withCustomRelayer(config)).toBe(config);
  saveRelayerUrl(config, " https://relay.example/ ");
  expect(savedRelayerUrl(config)).toBe("https://relay.example");
  const custom = withCustomRelayer(config);
  expect(custom).toMatchObject({
    relayerUrl: "https://relay.example",
    relayerTransport: "private-queue",
    relayerDiscoverKey: true,
  });
  // The production key belongs to the default relayer, never to this one.
  expect("relayerSubmissionKey" in custom).toBe(false);
  expect(config.relayerSubmissionKey).toBe(sepolia.relayerSubmissionKey);
  expect(() => validateConfig(custom)).not.toThrow();
  // Saved per chain and pool.
  expect(
    savedRelayerUrl({ ...config, pool: "0x" + "12".repeat(20) }),
  ).toBeUndefined();
  expect(savedRelayerUrl({ ...config, chainId: 1 })).toBeUndefined();
  expect(withCustomRelayer({ ...config, preview: true }).relayerUrl).toBe(
    config.relayerUrl,
  );
  saveRelayerUrl(config);
  expect(withCustomRelayer(config)).toBe(config);
});

it("never falls back to the default relayer for a corrupt saved value", () => {
  storage.set(relayerPreferenceKey(config), "javascript:alert(1)");
  const custom = withCustomRelayer(config);
  expect(custom.relayerUrl).toBe("https://invalid.invalid");
  expect(custom.relayerSubmissionKey).toBeUndefined();
});

it.each([
  "http://relay.example",
  "https://relay.example/relay",
  "https://relay.example/?key=1",
  "https://relay.example/#x",
  "https://user:secret@relay.example",
  "ftp://relay.example",
  "relay.example",
  "http://127.0.0.1:8787",
  "https://relay.example/" + "a".repeat(2050),
])("rejects %s for a public deployment", (url) => {
  expect(() =>
    normalizeRelayerUrl(url, config, "https://app.example"),
  ).toThrow();
});

it("accepts plain HTTP only for a mirror's own origin", () => {
  const onion = "http://" + "a".repeat(56) + ".onion";
  expect(normalizeRelayerUrl(onion + "/", config, onion)).toBe(onion);
  expect(() =>
    normalizeRelayerUrl(onion, config, "https://app.example"),
  ).toThrow(/HTTPS/);
  expect(() =>
    normalizeRelayerUrl("http://other.example", config, "http://other.example"),
  ).toThrow(/HTTPS/);
  expect(isMirrorHost("bafybeigdyrzt.ipfs.dweb.link")).toBe(true);
  expect(isMirrorHost("seal.eth.limo")).toBe(true);
  expect(isMirrorHost("app.sealpool.app")).toBe(false);
  // The whole config accepts the mirror origin only on that mirror.
  vi.stubGlobal("location", {
    origin: onion,
    hostname: new URL(onion).hostname,
  });
  saveRelayerUrl(config, onion);
  expect(() => validateConfig(withCustomRelayer(config))).not.toThrow();
  vi.stubGlobal("location", {
    origin: "https://app.example",
    hostname: "app.example",
  });
  expect(() =>
    validateConfig({ ...withCustomRelayer(config), relayerUrl: onion }),
  ).toThrow();
});

it("discovers the custom relayer's own key and checks its chain and pool", async () => {
  saveRelayerUrl(config, "https://relay.example");
  const custom = withCustomRelayer(config);
  const urls: string[] = [];
  const request = (body: unknown) =>
    (async (url: string | URL | Request) => {
      urls.push(String(url));
      return Response.json(body);
    }) as typeof fetch;
  const found = await discoverAccountRelayer(
    custom,
    new AbortController().signal,
    request(info),
  );
  expect(urls).toEqual(["https://relay.example/relay/info"]);
  expect(found.relayerSubmissionKey).toBe(key);
  for (const wrong of [
    { ...info, chainId: "1" },
    { ...info, pool: "0x" + "ab".repeat(20) },
    { ...info, submissionKey: UNSOUND_XWING_KEY },
  ]) {
    const result = await discoverAccountRelayer(
      custom,
      new AbortController().signal,
      request(wrong),
    );
    expect(result.relayerUrl).toBe("https://relay.example");
    expect(result.relayerSubmissionKey).toBeUndefined();
  }
});

it("tests a relayer before saving and explains what is wrong", async () => {
  const reply = (body: unknown, status = 200) =>
    (async () => Response.json(body, { status })) as typeof fetch;
  const signal = new AbortController().signal;
  await expect(
    testRelayerConnection(
      config,
      "https://r.example",
      signal,
      reply({ ...info, submissionKey: UNSOUND_XWING_KEY }),
    ),
  ).rejects.toThrow("incomplete or unsupported");
  await expect(
    testRelayerConnection(config, "https://r.example", signal, reply(info)),
  ).resolves.toMatchObject({
    mode: "test-subsidy",
    operations: info.operations,
  });
  await expect(
    testRelayerConnection(
      config,
      "https://r.example",
      signal,
      reply({ ...info, chainId: "1" }),
    ),
  ).rejects.toThrow(/Wrong network/);
  await expect(
    testRelayerConnection(
      config,
      "https://r.example",
      signal,
      reply({ ...info, pool: "0x" + "ab".repeat(20) }),
    ),
  ).rejects.toThrow(/different SEAL deployment/);
  await expect(
    testRelayerConnection(config, "https://r.example", signal, reply({}, 404)),
  ).rejects.toThrow(/404/);
  await expect(
    testRelayerConnection(config, "https://r.example", signal, (async () => {
      throw new TypeError("Failed to fetch");
    }) as typeof fetch),
  ).rejects.toThrow(/Couldn’t reach/);
});

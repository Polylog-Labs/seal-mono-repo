import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  backupState,
  recordBackup,
  recoveryDigest,
} from "./account-backup-status";
import { readAccountStorage } from "./account-storage";
import {
  VALUATION_REFRESH_MS,
  fromSavedValuation,
  readSavedValuation,
  toSavedValuation,
  valuationWriteDue,
  type SavedValuation,
} from "./account-valuation";
import { portfolioValuation, type ValuedPosition } from "./portfolio-valuation";
import {
  decryptVault,
  encryptVault,
  mergeAccountVault,
  saveVault,
} from "./storage";
import type { AccountVault, Session } from "./types";
import { sampleState } from "../test-support/pool-state";
import { createRootPhrase, vaultKeysFromPhrase } from "./account-root";

const NOW = Date.UTC(2026, 10, 28, 12);
const ACCOUNT = "11155111:positions-test:account-a";
const DEPLOYMENT = { chainId: 11155111, deploymentId: "positions-test" };
const USDC = "0x8e29DBa407b7A92333F10E77b3B09111fd7a6997";
const WETH = "0x3B0E149eCadE14c01C225aa25529247eF9c8Ddc9";
const WBTC = "0xC591DBcB1bf71fe4b5964C7aaBf17601Ac46d79C";
const META = [
  { id: USDC, symbol: "USDC", decimals: 6 },
  { id: WETH, symbol: "WETH", decimals: 18 },
  { id: WBTC, symbol: "WBTC", decimals: 8 },
];
const storageKey = `seal:account:v1:11155111:positions-test:0x${"22".repeat(20)}`;

/** $1,000 of USDC and 0.5 WETH at $2,000: $2,000 in all, as the account file keeps it. */
const saved = (patch: Partial<SavedValuation> = {}): SavedValuation => ({
  savedAt: NOW,
  ...DEPLOYMENT,
  totalUsd: 2000,
  apr: 0.02,
  apy: 0.0202,
  dailyUsd: 0.11,
  assets: [
    {
      position: USDC,
      symbol: "USDC",
      amount: 1000_000000n,
      usdPrice: 1,
      valueUsd: 1000,
      apr: 0.04,
    },
    {
      position: WETH,
      symbol: "WETH",
      amount: 5n * 10n ** 17n,
      usdPrice: 2000,
      valueUsd: 1000,
      apr: 0,
    },
  ],
  ...patch,
});

async function vault(lastValuation?: SavedValuation) {
  const { keys } = await vaultKeysFromPhrase(createRootPhrase());
  const v = {
    version: 1,
    keyFormat: 1,
    keys,
    access: {
      kind: "private",
      id: keys.accountId!,
      name: "Test",
    },
    notes: [
      { scope: 1n, asset: 2n, commitment: 3n, nullifier: 4n, value: 500n },
    ],
    activity: [],
    transactions: [],
    recovery: { records: [], outbox: [] },
    relayJobs: [],
    ...(lastValuation && { lastValuation }),
  } as unknown as AccountVault;
  return v;
}
const key = () =>
  crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, true, [
    "encrypt",
    "decrypt",
  ]);

let storage: Map<string, string>;
beforeEach(() => {
  storage = new Map();
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => storage.set(k, v),
    removeItem: (k: string) => storage.delete(k),
    key: (i: number) => [...storage.keys()][i] ?? null,
    get length() {
      return storage.size;
    },
  });
});
afterEach(() => vi.unstubAllGlobals());

describe("the account file's last valuation", () => {
  it("is encrypted with the account and read back as saved", async () => {
    const encryptionKey = await key();
    const encrypted = await encryptVault(await vault(saved()), encryptionKey);
    expect(encrypted).not.toContain("2000");
    expect(
      (await decryptVault(encrypted, encryptionKey)).lastValuation,
    ).toEqual(saved());
  });

  it("is dropped when it doesn't hold together, never refusing the file", async () => {
    const encryptionKey = await key();
    for (const broken of [
      { ...saved(), totalUsd: Number.NaN },
      { ...saved(), savedAt: -1 },
      saved({ assets: [{ ...saved().assets[0], amount: -1n }] }),
      saved({
        assets: [{ ...saved().assets[0], symbol: "DOGE" as "USDC" }],
      }),
      saved({ assets: [{ ...saved().assets[0], usdPrice: 0 }] }),
      "not a valuation",
    ]) {
      const v = await vault();
      (v as { lastValuation?: unknown }).lastValuation = broken;
      const opened = await decryptVault(
        await encryptVault(v, encryptionKey),
        encryptionKey,
      );
      expect(opened.lastValuation).toBeUndefined();
      expect(opened.keys.accountId).toBe(v.keys.accountId);
    }
    expect(readSavedValuation(saved())).toEqual(saved());
  });

  it("merges across copies of the account: the newest wins", async () => {
    const older = saved({ savedAt: NOW - 60_000, totalUsd: 1900 });
    const newer = saved({ savedAt: NOW, totalUsd: 2100 });
    const a = await vault(older);
    const b = structuredClone(a);
    b.lastValuation = newer;
    expect(mergeAccountVault(a, b).lastValuation).toEqual(newer);
    expect(mergeAccountVault(b, a).lastValuation).toEqual(newer);
    // A copy without one keeps the other's.
    const none = structuredClone(a);
    delete none.lastValuation;
    expect(mergeAccountVault(none, a).lastValuation).toEqual(older);
    expect(mergeAccountVault(a, none).lastValuation).toEqual(older);
  });

  it("is kept out of the account's history: writing it never makes a backup outdated", async () => {
    const v = await vault();
    const session = {
      address: v.access!.id,
      vault: v,
      encryptionKey: await key(),
      storageKey,
      locked: false,
    } as unknown as Session;
    await saveVault(session);
    recordBackup(session, NOW, "folder");
    recordBackup(session, NOW, "relayer");
    const digest = recoveryDigest(session.vault);
    // A valuation refresh: saved to the account file, nothing else changes.
    session.vault.lastValuation = saved();
    await saveVault(session);
    expect(recoveryDigest(session.vault)).toBe(digest);
    expect(backupState(session, "folder").kind).toBe("current");
    expect(backupState(session, "relayer").kind).toBe("current");
    // It is in the saved file all the same.
    const stored = await decryptVault(
      (await readAccountStorage(storageKey))!,
      session.encryptionKey,
    );
    expect(stored.lastValuation).toEqual(saved());
    // A real change does make it outdated.
    session.vault.sealWallet = sampleState();
    await saveVault(session);
    expect(backupState(session, "folder").kind).toBe("outdated");
  });
});

describe("writing it", () => {
  const next = (patch: Partial<SavedValuation> = {}) =>
    saved({ savedAt: NOW + 60_000, ...patch });
  it("writes the first one, a balance change, a move over half a percent, or after ten minutes", () => {
    expect(valuationWriteDue(undefined, next())).toBe(true);
    // Another deployment's is replaced.
    expect(valuationWriteDue(saved({ deploymentId: "other" }), next())).toBe(
      true,
    );
    // Unchanged a minute later: nothing to write.
    expect(valuationWriteDue(saved(), next(), NOW + 60_000)).toBe(false);
    // A 0.4% move is not meaningful yet; 0.6% is.
    expect(
      valuationWriteDue(saved(), next({ totalUsd: 2008 }), NOW + 60_000),
    ).toBe(false);
    expect(
      valuationWriteDue(saved(), next({ totalUsd: 2012 }), NOW + 60_000),
    ).toBe(true);
    // The balances changed: always.
    const paid = next({
      assets: [
        { ...saved().assets[0], amount: 1001_000000n },
        saved().assets[1],
      ],
    });
    expect(valuationWriteDue(saved(), paid, NOW + 60_000)).toBe(true);
    // Ten minutes on, a small price move is written; an identical one still isn't.
    const moved = next({
      totalUsd: 2002,
      assets: [saved().assets[0], { ...saved().assets[1], usdPrice: 2004 }],
    });
    expect(valuationWriteDue(saved(), moved, NOW + 5 * 60_000)).toBe(false);
    expect(valuationWriteDue(saved(), moved, NOW + VALUATION_REFRESH_MS)).toBe(
      true,
    );
    expect(
      valuationWriteDue(saved(), next(), NOW + 2 * VALUATION_REFRESH_MS),
    ).toBe(false);
  });

  it("keeps each position's amount, price and value from a live valuation", () => {
    const positions: ValuedPosition[] = [
      {
        id: USDC,
        token: { symbol: "USDC", decimals: 6, mode: "idle" },
        balance: 1000_000000n,
        apr: 0,
        feeBPS: 0,
      },
      {
        id: WETH,
        token: { symbol: "WETH", decimals: 18, mode: "idle" },
        balance: 5n * 10n ** 17n,
        apr: 0,
        feeBPS: 0,
      },
    ];
    const live = portfolioValuation({
      account: ACCOUNT,
      positions,
      prices: {
        USDC: { usd: 1, updatedAt: NOW },
        WETH: { usd: 2000, updatedAt: NOW },
      },
      now: NOW,
    });
    const kept = toSavedValuation(live.snapshot!, META, DEPLOYMENT, NOW);
    expect(kept).toMatchObject({ savedAt: NOW, totalUsd: 2000, ...DEPLOYMENT });
    expect(kept.assets).toEqual([
      {
        position: USDC,
        symbol: "USDC",
        amount: 1000_000000n,
        usdPrice: 1,
        valueUsd: 1000,
        apr: 0,
      },
      {
        position: WETH,
        symbol: "WETH",
        amount: 5n * 10n ** 17n,
        usdPrice: 2000,
        valueUsd: 1000,
        apr: 0,
      },
    ]);
  });
});

describe("the first figure after unlock", () => {
  const position = (
    id: string,
    symbol: "USDC" | "WETH" | "WBTC",
    decimals: number,
    balance: bigint,
  ): ValuedPosition => ({
    id,
    token: { symbol, decimals, mode: "idle" },
    balance,
    apr: null,
    feeBPS: 0,
  });
  const last = fromSavedValuation(saved(), ACCOUNT, DEPLOYMENT)!;
  const later = NOW + 30 * 86_400_000;

  it("is the stored prices times the current balances, before any price is read", () => {
    const same = portfolioValuation({
      account: ACCOUNT,
      positions: [
        position(USDC, "USDC", 6, 1000_000000n),
        position(WETH, "WETH", 18, 5n * 10n ** 17n),
      ],
      prices: {},
      last,
      now: later,
    });
    expect(same).toMatchObject({ kind: "estimate", totalUsd: 2000 });
    // The stored yield until live rates arrive.
    expect(same.ratesKnown).toBe(true);
    // A balance that changed since moves the figure: 0.25 WETH more at its stored price.
    const grew = portfolioValuation({
      account: ACCOUNT,
      positions: [
        position(USDC, "USDC", 6, 1000_000000n),
        position(WETH, "WETH", 18, 75n * 10n ** 16n),
      ],
      prices: {},
      last,
      now: later,
    });
    expect(grew.totalUsd).toBe(2500);
  });

  it("is the stored total when a held asset has no stored price", () => {
    const swapped = portfolioValuation({
      account: ACCOUNT,
      positions: [
        position(USDC, "USDC", 6, 0n),
        position(WETH, "WETH", 18, 5n * 10n ** 17n),
        position(WBTC, "WBTC", 8, 10n ** 6n),
      ],
      prices: {},
      last,
      now: later,
    });
    expect(swapped).toMatchObject({ kind: "estimate", totalUsd: 2000 });
  });

  it("is never another deployment's", () => {
    expect(
      fromSavedValuation(saved(), ACCOUNT, { ...DEPLOYMENT, chainId: 1 }),
    ).toBeUndefined();
    expect(
      fromSavedValuation(saved(), ACCOUNT, {
        ...DEPLOYMENT,
        deploymentId: "x",
      }),
    ).toBeUndefined();
  });
});

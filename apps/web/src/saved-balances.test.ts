import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  readRates,
  saveRates,
  savedBalances,
  type SavedRates,
} from "./saved-balances";

const idle = "0x8e29DBa407b7A92333F10E77b3B09111fd7a6997";
const aave = "0xE152E125Fb31Badc3703ce8893C1a6122C66d8B4";
const positions = [
  { id: idle, decimals: 6 },
  { id: aave, decimals: 6 },
];
describe("savedBalances", () => {
  // 1,000 tokens for 1,000 shares of 12 decimals (plus the vault's virtual share and asset).
  const totals = {
    totalAssets: 1000_000000n - 1n,
    totalSupply: 10n ** 15n - 10n ** 6n,
    poolShares: 10n ** 15n,
    virtualShares: 10n ** 6n,
  };
  const decimalsOf = (p: { decimals: number }) => p.decimals;

  it("values the saved shares at the saved totals", () => {
    const rates: SavedRates = {
      totals: { [aave.toLowerCase()]: totals },
      decimals: { [aave.toLowerCase()]: 12 },
      shares: { [aave.toLowerCase()]: 25n * 10n ** 12n },
    };
    expect(savedBalances(positions, rates, decimalsOf)).toEqual({
      [idle]: { shares: 0n, assets: 0n, shareDecimals: 6 },
      [aave]: {
        shares: 25n * 10n ** 12n,
        assets: 25_000000n,
        shareDecimals: 12,
      },
    });
  });

  it("is unknown without saved shares, or a held position's totals", () => {
    expect(savedBalances(positions, undefined, decimalsOf)).toBeUndefined();
    expect(
      savedBalances(
        positions,
        { totals: { [aave.toLowerCase()]: totals }, decimals: {} },
        decimalsOf,
      ),
    ).toBeUndefined();
    expect(
      savedBalances(
        positions,
        { totals: {}, decimals: {}, shares: { [idle.toLowerCase()]: 5n } },
        decimalsOf,
      ),
    ).toBeUndefined();
    expect(
      savedBalances(
        positions,
        {
          totals: { [aave.toLowerCase()]: totals },
          decimals: {},
          shares: { [aave.toLowerCase()]: 10n ** 16n },
        },
        decimalsOf,
      ),
    ).toBeUndefined();
  });
});

describe("saved rates", () => {
  const values = new Map<string, string>();
  beforeEach(() => {
    values.clear();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
    });
  });
  afterEach(() => vi.unstubAllGlobals());
  const key = () =>
    crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, [
      "encrypt",
      "decrypt",
    ]);
  const rates: SavedRates = {
    totals: {
      [aave.toLowerCase()]: {
        totalAssets: 1234n,
        totalSupply: 5678n,
        poolShares: 5000n,
        virtualShares: 10n ** 6n,
      },
    },
    decimals: { [aave.toLowerCase()]: 12 },
  };

  it("come back only with the account's own key, and never in the clear", async () => {
    const session = {
      storageKey: "seal:account:v1:1:test:abc",
      encryptionKey: await key(),
    };
    expect(await readRates(session)).toBeUndefined();
    await saveRates(session, rates);
    expect(await readRates(session)).toEqual(rates);
    const [stored] = values.values();
    // Which vaults the account holds is private.
    expect(stored).not.toContain(aave.toLowerCase().slice(2));
    expect(
      await readRates({ ...session, encryptionKey: await key() }),
    ).toBeUndefined();
    expect(
      await readRates({
        ...session,
        storageKey: "seal:account:v1:1:test:other",
      }),
    ).toBeUndefined();
  });

  it("keep the pool's note count for the privacy card, and drop only a malformed one", async () => {
    const session = {
      storageKey: "seal:account:v1:1:test:abc",
      encryptionKey: await key(),
    };
    const counted = { ...rates, notes: { total: 266, since: 12 } };
    await saveRates(session, counted);
    expect(await readRates(session)).toEqual(counted);
    // A deposit the logs no longer reach: the total alone.
    await saveRates(session, { ...rates, notes: { total: 266 } });
    expect((await readRates(session))?.notes).toEqual({ total: 266 });
    // Which deposit came when is private: the count after it is encrypted too. (Not a bare "266":
    // the ciphertext is random text and contains those digits by chance about half the time.)
    const stored = [...values.values()][0];
    expect(stored).not.toContain('"total":266');
    expect(stored).not.toContain('"notes"');
    for (const notes of [
      { total: -1 },
      { total: 1.5 },
      { total: 266, since: "12" },
      { since: 12 },
    ])
      expect(
        await saveRates(session, {
          ...rates,
          notes: notes as SavedRates["notes"],
        }).then(() => readRates(session)),
      ).toEqual(rates);
  });

  it("keep the saved shares, encrypted, and drop only malformed ones", async () => {
    const session = {
      storageKey: "seal:account:v1:1:test:abc",
      encryptionKey: await key(),
    };
    const held = {
      ...rates,
      shares: { [aave.toLowerCase()]: 25n * 10n ** 12n },
    };
    await saveRates(session, held);
    expect(await readRates(session)).toEqual(held);
    expect([...values.values()][0]).not.toContain('"shares"');
    for (const shares of [
      { [aave.toLowerCase()]: -1n },
      { [aave.toLowerCase()]: 25 },
    ])
      expect(
        await saveRates(session, {
          ...rates,
          shares: shares as SavedRates["shares"],
        }).then(() => readRates(session)),
      ).toEqual(rates);
  });

  it("are dropped when malformed", async () => {
    const session = {
      storageKey: "seal:account:v1:1:test:abc",
      encryptionKey: await key(),
    };
    await saveRates(session, {
      ...rates,
      totals: {
        [aave.toLowerCase()]: {
          ...rates.totals[aave.toLowerCase()],
          virtualShares: 0n,
        },
      },
    });
    expect(await readRates(session)).toBeUndefined();
  });
});

import assert from "node:assert/strict";
import test from "node:test";
import { getAddress, keccak256 } from "ethers";
import {
  assertListingCodeHashes,
  listingCodeHash,
  listingCodeHashProblems,
  type ListingProfile,
} from "../../lib/listing-code-hash.ts";

const USDC = getAddress("0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48");
const WETH = getAddress("0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2");
const usdcCode = "0x6080604052";
const wethCode = "0x6060604052";

/** A provider that serves fixed code and records the block it was asked at. */
function fakeProvider(code: Record<string, string>) {
  const calls: { address: string; blockTag?: number | string }[] = [];
  return {
    calls,
    async getCode(address: string, blockTag?: number | string) {
      calls.push({ address, blockTag });
      return code[getAddress(address)] ?? "0x";
    },
  };
}

const profile = (changes: Partial<ListingProfile> = {}): ListingProfile => ({
  assets: [
    { symbol: "USDC", address: USDC, codeHash: keccak256(usdcCode) },
    { symbol: "WETH", address: WETH },
  ],
  deployment: {
    codeHashes: {
      contracts: { [WETH]: { name: "WETH", codeHash: keccak256(wethCode) } },
    },
  },
  ...changes,
});

test("the pin comes from the asset's codeHash, else the profile's dependency pins", () => {
  const p = profile();
  assert.deepEqual(listingCodeHash(p, p.assets[0]), {
    token: USDC,
    codeHash: keccak256(usdcCode),
    field: "assets[USDC].codeHash",
  });
  assert.deepEqual(listingCodeHash(p, p.assets[1]), {
    token: WETH,
    codeHash: keccak256(wethCode),
    field: `deployment.codeHashes.contracts["${WETH}"].codeHash`,
  });
});

test("matching live code passes, read at the given block", async () => {
  const provider = fakeProvider({ [USDC]: usdcCode, [WETH]: wethCode });
  const p = profile();
  assert.deepEqual(
    await listingCodeHashProblems(provider, p, p.assets, 123),
    [],
  );
  await assertListingCodeHashes(provider, p, p.assets, 123);
  assert.ok(provider.calls.every((call) => call.blockTag === 123));
});

test("a token whose code differs from its pin is refused", async () => {
  const provider = fakeProvider({ [USDC]: "0x6080604053", [WETH]: wethCode });
  const p = profile();
  const problems = await listingCodeHashProblems(provider, p, p.assets, 1);
  assert.equal(problems.length, 1);
  assert.match(
    problems[0],
    /USDC .* has code 0x[0-9a-f]{64}, not the .* pinned in assets\[USDC\]\.codeHash/,
  );
  await assert.rejects(
    assertListingCodeHashes(provider, p, p.assets, 1),
    /Refusing to build listing transactions/,
  );
});

test("a token with no code, or no pin, is refused", async () => {
  const p = profile({
    assets: [
      { symbol: "USDC", address: USDC, codeHash: keccak256(usdcCode) },
      {
        symbol: "DAI",
        address: getAddress("0x6b175474e89094c44da98b954eedeac495271d0f"),
      },
    ],
  });
  const problems = await listingCodeHashProblems(
    fakeProvider({ [WETH]: wethCode }),
    p,
    p.assets,
    1,
  );
  assert.equal(problems.length, 2);
  assert.match(problems[0], /USDC .* has no code/);
  assert.match(problems[1], /DAI .* has no pinned code hash/);
});

test("an asset pin that disagrees with the profile's dependency pin is refused", () => {
  const p = profile();
  p.assets[1].codeHash = keccak256(usdcCode);
  assert.throws(() => listingCodeHash(p, p.assets[1]), /disagrees with/);
});

/**
 * The token whitelist for position listings. A Safe listing transaction is built only for a token
 * whose live runtime code hashes to the value the profile pins for it, so a listing cannot register
 * a token whose code changed (or was never reviewed) since the profile was written.
 *
 * The pin is read from the asset's own `codeHash`, else from
 * `deployment.codeHashes.contracts[<token address>].codeHash`, the profile's dependency pins. When
 * both are present they must agree. A token with no pin is refused.
 */
import assert from "node:assert/strict";
import { getAddress, keccak256 } from "ethers";

export type ListingProfile = {
  assets: { symbol: string; address: string; codeHash?: string }[];
  deployment?: {
    codeHashes?: {
      contracts?: Record<string, { name?: string; codeHash: string }>;
    };
  };
};

export type CodeReader = {
  getCode(address: string, blockTag?: number | string): Promise<string>;
};

const HASH = /^0x[0-9a-f]{64}$/;

/** The code hash the profile pins for a listed asset, and the field it came from. Throws when there is none. */
export function listingCodeHash(
  profile: ListingProfile,
  asset: ListingProfile["assets"][number],
) {
  const token = getAddress(asset.address);
  const contracts = profile.deployment?.codeHashes?.contracts ?? {};
  const key = Object.keys(contracts).find(
    (address) => getAddress(address) === token,
  );
  const own = asset.codeHash?.toLowerCase();
  const pinned = key ? contracts[key].codeHash?.toLowerCase() : undefined;
  if (own !== undefined && pinned !== undefined)
    assert.equal(
      own,
      pinned,
      `${asset.symbol}: the asset's codeHash ${own} disagrees with deployment.codeHashes.contracts ${pinned}`,
    );
  const codeHash = own ?? pinned;
  assert.ok(
    codeHash !== undefined,
    `${asset.symbol} ${token} has no pinned code hash: set the asset's codeHash or deployment.codeHashes.contracts["${token}"] before listing it`,
  );
  assert.match(
    codeHash,
    HASH,
    `${asset.symbol}: invalid code hash ${codeHash}`,
  );
  return {
    token,
    codeHash,
    field:
      own !== undefined
        ? `assets[${asset.symbol}].codeHash`
        : `deployment.codeHashes.contracts["${key}"].codeHash`,
  };
}

/**
 * Problems with listing `assets` at `blockTag`: a missing pin, or live code that is absent or hashes
 * differently. Empty means every asset may be listed.
 */
export async function listingCodeHashProblems(
  provider: CodeReader,
  profile: ListingProfile,
  assets: ListingProfile["assets"],
  blockTag: number | string,
) {
  const problems: string[] = [];
  for (const asset of assets) {
    let pin: ReturnType<typeof listingCodeHash>;
    try {
      pin = listingCodeHash(profile, asset);
    } catch (error) {
      problems.push((error as Error).message);
      continue;
    }
    const code = await provider.getCode(pin.token, blockTag);
    if (code === "0x") {
      problems.push(`${asset.symbol} ${pin.token} has no code`);
      continue;
    }
    const live = keccak256(code);
    if (live !== pin.codeHash)
      problems.push(
        `${asset.symbol} ${pin.token} has code ${live}, not the ${pin.codeHash} pinned in ${pin.field}`,
      );
  }
  return problems;
}

/** Refuses unless every asset's live code matches its pin. */
export async function assertListingCodeHashes(
  provider: CodeReader,
  profile: ListingProfile,
  assets: ListingProfile["assets"],
  blockTag: number | string,
) {
  const problems = await listingCodeHashProblems(
    provider,
    profile,
    assets,
    blockTag,
  );
  assert.equal(
    problems.length,
    0,
    `Refusing to build listing transactions:\n  ${problems.join("\n  ")}`,
  );
}

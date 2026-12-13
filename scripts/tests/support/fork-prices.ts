import { Contract, type ContractRunner } from "ethers";
import { ethereumRelayOracles } from "../../lib/ethereum-relay-oracles.ts";

// The recovery drill pays fees in USDC. Use the wallet's ordinary limits,
// even when the relayer on the fork allows older rounds for a longer run.
const { nativeUsd, assets } = ethereumRelayOracles();
const usdc = Object.values(assets).find((asset) => asset.symbol === "USDC");
if (!usdc?.usd.length) throw new Error("Missing USDC price for wallet drills");
const feeds = [...nativeUsd, ...usdc.usd];

export function minimumPriceWindow(raw: string | undefined) {
  if (raw === undefined) return 0;
  const limit = Math.min(...feeds.map((feed) => feed.maxAgeSeconds));
  if (!/^[1-9][0-9]*$/.test(raw) || Number(raw) > limit)
    throw new Error(`SEAL_FORK_MIN_PRICE_SECONDS must be from 1 to ${limit}`);
  return Number(raw);
}

type Feed = (typeof feeds)[number];
type Round = readonly [bigint, bigint, bigint, bigint, bigint];

export function priceSecondsLeft(
  feed: Feed,
  [round, answer, , updated, answered]: Round,
  timestamp: number,
  now: number,
) {
  if (
    answer <= 0n ||
    updated <= 0n ||
    updated > BigInt(timestamp) ||
    answered < round
  )
    throw new Error(
      `Invalid price round for ${feed.address} at the fork block`,
    );
  // The feed freezes at the selected block. Anvil's mixed mining advances
  // towards wall time even if the fork originated at an older timestamp.
  return Number(updated) + feed.maxAgeSeconds - Math.max(now, timestamp);
}

type ForkSource = ContractRunner & {
  getBlock(tag: "finalized" | number): Promise<{
    hash: string | null;
    number: number;
    timestamp: number;
  } | null>;
};

/** Resolve a single block before starting Anvil or clearing the previous run. */
export async function selectForkBlock(
  source: ForkSource,
  pinned: string | undefined,
  window: string | undefined,
) {
  const seconds = minimumPriceWindow(window);
  const tag = pinned ? Number(pinned) : "finalized";
  if (tag !== "finalized") {
    if (!Number.isSafeInteger(tag) || tag <= 0)
      throw new Error("SEAL_FORK_BLOCK must be a mainnet block number.");
    if (!seconds) return tag;
  }
  const header = await source.getBlock(tag);
  if (!header?.hash || (tag !== "finalized" && header.number !== tag))
    throw new Error(`Missing Ethereum fork block ${tag}`);
  const block = header.number;
  if (!Number.isSafeInteger(block) || block <= 0)
    throw new Error("Ethereum RPC returned an invalid fork block number.");
  if (!seconds) return block;

  const rounds = await Promise.all(
    feeds.map(async (feed) => {
      const oracle = new Contract(
        feed.address,
        [
          "function latestRoundData() view returns(uint80,int256,uint256,uint256,uint80)",
        ],
        source,
      );
      const round: Round = await oracle.latestRoundData({ blockTag: block });
      return { feed, round };
    }),
  );
  const now = Math.floor(Date.now() / 1000);
  for (const { feed, round } of rounds) {
    const left = priceSecondsLeft(feed, round, header.timestamp, now);
    if (left < seconds)
      throw new Error(
        `Price feed ${feed.address} at Ethereum block ${block} has ${Math.max(0, left)} s left. ` +
          `The wallet run needs ${seconds} s. Choose a newer finalized block after the next price update.`,
      );
    console.log(
      `Price feed ${feed.address} at block ${block} has ${left} s left.`,
    );
  }
  return block;
}

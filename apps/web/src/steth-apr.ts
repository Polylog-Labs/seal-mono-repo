import { publicLogs, publicRpc } from "./public-rates.js";

const STETH = "0xae7ab96520de3a18e5e111b5eaab095312d7fe84";
// TokenRebased(uint256 indexed reportTimestamp, uint256 timeElapsed,
//   uint256 preShares, uint256 preEther, uint256 postShares, uint256 postEther, uint256 fees)
const REBASE =
  "0xff08c3ef606d198e316ef5b822193c489965899eb4e3c248cea1a4626c3eda50";
const DAY = 86_400_000;
export interface StakingRate {
  apr: number;
  reportedAt: number;
}

export function currentStakingRate(rate?: StakingRate, now = Date.now()) {
  return rate &&
    Number.isFinite(rate.apr) &&
    Number.isSafeInteger(rate.reportedAt) &&
    rate.reportedAt <= now + 30_000 &&
    now - rate.reportedAt < 2 * DAY
    ? rate
    : undefined;
}

/** Annualized change in stETH per share after fees, per Lido's TokenRebased
 * calculation. This is the same L1 share behind wstETH on both chains.
 * https://docs.lido.fi/integrations/api/#last-lido-apr-for-steth */
export async function readStakingRate(
  rpcUrl: string,
  signal: AbortSignal,
): Promise<StakingRate> {
  const rpc = publicRpc(rpcUrl, signal);
  if (BigInt(await rpc("eth_chainId", [])) !== 1n)
    throw new Error("Expected Ethereum mainnet.");
  const head = BigInt(await rpc("eth_blockNumber", []));
  const logs = await publicLogs(rpcUrl, signal, {
    address: STETH,
    topics: [REBASE],
    fromBlock: "0x" + (head - 9_900n).toString(16),
    toBlock: "0x" + head.toString(16),
  });
  let latest: StakingRate | undefined;
  for (const entry of logs) {
    const log = entry as {
      address?: string;
      removed?: boolean;
      topics?: string[];
      data?: string;
    };
    if (
      log?.removed ||
      log?.address?.toLowerCase() !== STETH ||
      log.topics?.length !== 2 ||
      log.topics[0] !== REBASE ||
      !/^0x[0-9a-f]{64}$/i.test(log.topics[1]) ||
      !log.data ||
      !/^0x[0-9a-f]{384}$/i.test(log.data)
    )
      continue;
    const reportedAt = Number(BigInt(log.topics[1])) * 1000;
    const [elapsed, preShares, preEth, postShares, postEth] = log.data
      .slice(2)
      .match(/.{64}/g)!
      .map((word) => BigInt("0x" + word));
    if (!elapsed || !preShares || !postShares || !preEth || !postEth) continue;
    const before = preEth * postShares;
    const apr =
      Number(
        ((postEth * preShares - before) * 31_536_000n * 10n ** 12n) /
          (before * elapsed),
      ) / 1e12;
    const rate = currentStakingRate({ reportedAt, apr });
    if (rate && (!latest || rate.reportedAt > latest.reportedAt)) latest = rate;
  }
  if (!latest) throw new Error("No recent Ethereum stETH report.");
  return latest;
}

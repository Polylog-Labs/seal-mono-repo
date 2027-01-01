import {
  Contract,
  Interface,
  ZeroAddress,
  getAddress,
  hexlify,
  keccak256,
  randomBytes,
  zeroPadValue,
  type Provider,
  type Signer,
  type TransactionReceipt,
} from "ethers";
import {
  marginAccount,
  marginAction,
  marginController,
  POOL_MARGIN,
  PUBLIC_MARGIN,
  marginSigningData,
  type MarginOpen,
  type MarginClose,
  type MarginSponsor,
} from "@seal-pool/sdk/stark";
import {
  type MarginDeployment,
  type MarginFunding,
  type MarginNetwork,
} from "../../../shared/margin-markets.ts";
import type { MarginMarket, MarginPosition } from "./quotes.ts";
import {
  openingPages,
  unusedController,
  type OpeningHistory,
} from "./openings.ts";
export { readMarket } from "./market.ts";

const accountAbi = [
  ...[
    "AAVE",
    "ADAPTER",
    "FACTORY",
    "WETH",
    "WSTETH",
    "STAKING",
    "controller",
    "collateral",
    "debt",
  ].map((name) => "function " + name + "() view returns (address)"),
  ...["nonce", "purpose", "poolFee", "debtBalance", "healthFactor"].map(
    (name) => "function " + name + "() view returns (uint256)",
  ),
];
const tokenAbi = new Interface([
  "function balanceOf(address) view returns (uint256)",
  "function allowance(address,address) view returns (uint256)",
  "function approve(address,uint256) returns (bool)",
  "event Transfer(address indexed from,address indexed to,uint256 value)",
]);
const same = (a: string, b: string) => getAddress(a) === getAddress(b);

/** Config selects the adapters. An RPC, URL or relayer cannot introduce one. */
export async function verifyMarginRoute(
  rpc: Provider,
  network: MarginNetwork,
  pool: string,
  deployment: MarginDeployment,
  funding: MarginFunding,
  blockTag: number,
) {
  const wallet = funding === "wallet";
  const address = wallet ? deployment.walletAdapter : deployment.poolAdapter;
  const contract = new Contract(
    address,
    wallet ? PUBLIC_MARGIN : POOL_MARGIN,
    rpc,
  );
  const at = { blockTag };
  const pinned = async (target: string) => {
    const hash = deployment.codeHashes[getAddress(target)];
    if (!hash || keccak256(await rpc.getCode(target, blockTag)) !== hash)
      throw new Error("The margin contract does not match this deployment.");
  };
  await Promise.all([pinned(address), pinned(deployment.fees)]);
  const [owner, fees, implementation] = await Promise.all([
    contract.POOL(at),
    contract.FEES(at),
    contract.IMPLEMENTATION(at),
  ]);
  if (!same(pool, owner) || !same(fees, deployment.fees))
    throw new Error("The margin adapter belongs to another pool.");
  await pinned(implementation);
  const account = new Contract(implementation, accountAbi, rpc);
  const [adapter, aave, factory, weth, wsteth, staking] = await Promise.all([
    account.ADAPTER(at),
    account.AAVE(at),
    account.FACTORY(at),
    account.WETH(at),
    account.WSTETH(at),
    account.STAKING(at),
  ]);
  if (
    !same(address, adapter) ||
    !same(network.aave, aave) ||
    !same(network.factory, factory) ||
    !same(network.stake ? network.WETH : ZeroAddress, weth) ||
    !same(network.stake ? network.wstETH : ZeroAddress, wsteth) ||
    network.stake !== (staking !== ZeroAddress)
  )
    throw new Error("The margin adapter uses a different market.");
  if (network.stake) await pinned(staking);
  return { address, implementation: String(implementation) };
}

export async function closingRate(
  rpc: Provider,
  deployment: MarginDeployment,
  funding: MarginFunding,
  blockTag: number,
): Promise<bigint> {
  const method = funding === "wallet" ? "publicFeeBps" : "privateFeeBps";
  const contract = new Contract(
    deployment.fees,
    ["function " + method + "() view returns(uint256)"],
    rpc,
  );
  return contract[method]({ blockTag });
}

export async function tokenBalance(
  rpc: Provider,
  token: string,
  owner: string,
  blockTag: number,
): Promise<bigint> {
  return new Contract(token, tokenAbi, rpc).balanceOf(owner, { blockTag });
}

/** Scan the public opening events, including on older adapters. For SEAL
 * funding, compare derived controllers locally. No key goes into a filter. */
export async function readPositions(
  rpc: Provider,
  chainId: bigint,
  pool: string,
  market: MarginMarket,
  deployment: MarginDeployment,
  owner: { wallet: string } | { key: Uint8Array },
  blockTag: number,
  signal?: AbortSignal,
  history?: OpeningHistory,
): Promise<MarginPosition[]> {
  const funding = "wallet" in owner ? "wallet" : "seal";
  const { address, implementation } = await verifyMarginRoute(
    rpc,
    market.network,
    pool,
    deployment,
    funding,
    blockTag,
  );
  signal?.throwIfAborted();
  if (
    "wallet" in owner &&
    (await unusedController(rpc, address, owner.wallet, blockTag))
  )
    return [];
  const events = funding === "wallet" ? PUBLIC_MARGIN : POOL_MARGIN;
  const topics = events.encodeFilterTopics(
    "PositionOpened",
    "wallet" in owner ? [null, owner.wallet] : [],
  );
  const found: MarginPosition[] = [];
  for await (const logs of openingPages(
    rpc,
    { address, topics },
    deployment.fromBlock,
    blockTag,
    { chainId, signal, history },
  )) {
    for (const log of logs) {
      signal?.throwIfAborted();
      const [account, controller, salt] = events.decodeEventLog(
        "PositionOpened",
        log.data,
        log.topics,
      );
      const expected =
        "wallet" in owner
          ? owner.wallet
          : marginController(owner.key, chainId, address, salt).address;
      if (
        !same(expected, controller) ||
        !same(account, marginAccount(address, implementation, controller, salt))
      )
        continue;
      const at = { blockTag };
      const clone = new Contract(account, accountAbi, rpc);
      const [collateral, debt, purpose, fee, nonce] = await Promise.all([
        clone.collateral(at),
        clone.debt(at),
        clone.purpose(at),
        clone.poolFee(at),
        clone.nonce(at),
      ]);
      const symbols = Object.keys(market.reserves);
      const c = symbols.find((s) =>
        same(market.reserves[s].address, collateral),
      );
      const d = symbols.find((s) => same(market.reserves[s].address, debt));
      if (!c || !d || c === d) continue;
      // Aave stores collateral and debt. The equivalent long and short are
      // the same position. Prefer a stablecoin or WETH as the quote on restore.
      const rank = [
        "USDC",
        "USDT",
        "DAI",
        "EURC",
        "PYUSD",
        "GHO",
        "USDS",
        "WETH",
      ];
      const short =
        rank.includes(c) &&
        (!rank.includes(d) || rank.indexOf(c) < rank.indexOf(d));
      const loop =
        c === "wstETH" &&
        d === "WETH" &&
        purpose === (market.network.stake ? 2n : 1n);
      if (!loop && purpose !== 1n) continue;
      const instrument =
        !loop && short ? { base: d, quote: c } : { base: c, quote: d };
      const side = loop ? "loop" : short ? "short" : "long";
      const [amount, borrowed, health] = await Promise.all([
        tokenBalance(rpc, market.reserves[c].aToken, account, blockTag),
        clone.debtBalance(at),
        clone.healthFactor(at),
      ]);
      if (amount || borrowed)
        found.push({
          funding,
          deployment,
          side,
          instrument,
          account,
          salt,
          nonce,
          collateral: amount,
          debt: borrowed,
          health,
          poolFee: Number(fee),
        });
    }
  }
  return found;
}

/** The close receipt's exact incoming collateral transfer is the most the
 * optional second step can deposit. Never use the wallet's entire balance. */
export function walletProceeds(
  receipt: Pick<TransactionReceipt, "logs">,
  token: string,
  adapter: string,
  owner: string,
) {
  const topic = tokenAbi.getEvent("Transfer")!.topicHash;
  for (const log of receipt.logs) {
    if (!same(log.address, token) || log.topics[0] !== topic) continue;
    const [from, to, amount] = tokenAbi.decodeEventLog(
      "Transfer",
      log.data,
      log.topics,
    );
    if (same(from, adapter) && same(to, owner)) return BigInt(amount);
  }
  return 0n;
}

/** The public adapter takes ERC-20s only. Approve the exact ticket amount.
 * Recheck the signer after approval, which is a separate wallet prompt. */
export async function executeWalletMargin(
  rpc: Provider,
  getSigner: () => Promise<Signer>,
  owner: string,
  network: MarginNetwork,
  pool: string,
  deployment: MarginDeployment,
  order: MarginOpen | MarginClose,
  sponsor?: MarginSponsor,
) {
  const opening = "margin" in order;
  if (opening && !deployment.open)
    throw new Error("This adapter is only available for closing positions.");
  const blockTag = await rpc.getBlockNumber();
  const { address, implementation } = await verifyMarginRoute(
    rpc,
    network,
    pool,
    deployment,
    "wallet",
    blockTag,
  );
  const salt = opening ? hexlify(randomBytes(32)) : order.salt;
  const account = marginAccount(address, implementation, owner, salt);
  if (sponsor && (!opening || !same(sponsor.address, deployment.sponsor)))
    throw new Error("Unknown margin sponsor.");
  const action = marginAction(
    order,
    owner,
    account,
    salt,
    undefined,
    sponsor?.address,
  );
  async function checkedSigner() {
    const signer = await getSigner();
    if (!same(await signer.getAddress(), owner))
      throw new Error("Reconnect the wallet used for the review.");
    const block = await rpc.getBlock("latest");
    if (!block || block.timestamp >= order.deadline)
      throw new Error("This quote expired. Review the position again.");
    return signer;
  }
  if (opening) {
    const input = order.operation === 7 ? order.debt : order.collateral;
    const token = new Contract(input, tokenAbi, rpc);
    if ((await token.allowance(owner, address)) < order.margin) {
      const tx = await (
        await checkedSigner()
      ).sendTransaction({
        to: input,
        data: tokenAbi.encodeFunctionData("approve", [address, order.margin]),
      });
      if ((await tx.wait())?.status !== 1)
        throw new Error("Token approval was not confirmed.");
    }
  }
  const signer = await checkedSigner();
  if (sponsor) {
    const { domain, types } = marginSigningData(
      (await rpc.getNetwork()).chainId,
      address,
      "wallet",
    );
    const signature = await signer.signTypedData(domain, types, action);
    const data = PUBLIC_MARGIN.encodeFunctionData("execute", [
      action,
      signature,
      "0x",
    ]);
    const send = await sponsor.prepare({ to: address, data });
    const { transactionHash } = await send();
    const receipt = await rpc.waitForTransaction(transactionHash, 1, 300_000);
    if (
      receipt?.status !== 1 ||
      !receipt.logs.some(
        (log) =>
          same(log.address, address) &&
          log.topics[0] ===
            PUBLIC_MARGIN.getEvent("PositionOpened")!.topicHash &&
          log.topics[1]?.toLowerCase() ===
            zeroPadValue(account, 32).toLowerCase(),
      )
    )
      throw new Error("The sponsored margin transaction was not confirmed.");
    return { hash: receipt.hash, account, proceeds: 0n };
  }
  const call = {
    to: address,
    data: PUBLIC_MARGIN.encodeFunctionData("execute", [action, "0x", "0x"]),
  };
  const gas = await signer.estimateGas(call);
  const receipt = await (
    await signer.sendTransaction({ ...call, gasLimit: (gas * 12n) / 10n })
  ).wait();
  if (receipt?.status !== 1)
    throw new Error("The margin transaction was not confirmed.");
  return {
    hash: receipt.hash,
    account,
    proceeds: opening
      ? 0n
      : walletProceeds(receipt, order.collateral, address, owner),
  };
}

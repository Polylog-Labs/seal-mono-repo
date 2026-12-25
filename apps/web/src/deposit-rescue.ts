/**
 * Recovering a token sent by mistake to one of the account's deposit addresses
 * (`SealDepositAddressFactory.rescue`, docs/hash-based/SPEC.md §4.12), on the network that issued
 * the address or on another network where the same address received funds.
 *
 * The words of the issuing network give everything: the terms, the address, which the SDK computes
 * from the terms without asking any chain, and the rescuer key, whose derivation names the issuing
 * chain. Only the signature names the network the rescue runs on, so it is valid there and nowhere
 * else. Before anything is signed for the wallet, the rescue is simulated where it will run: a
 * network without the factory, or an older factory that checks its registry during rescue, can't
 * recover funds there, and the person is told so.
 *
 * The asset the address was issued for is never rescued. On another network the person's own wallet
 * sweeps it (`factory.sweep(terms, 0)`) into that network's pool, where it takes the asset: the
 * note carries the issuing network's hint, which the account's wallet there reads too
 * (`depositDomains` of `PositionWallet`). The sweep is offered only when the factory there names a
 * pool of the app's catalog as its own (`factory.pool()`): any contract can sit at that address on a
 * network the app doesn't list, and only a listed pool is one the account can open.
 */
import { AbiCoder, getAddress, type BrowserProvider } from "ethers";
import {
  DEPOSIT_ADDRESS,
  DEPOSIT_ADDRESS_FACTORY,
  depositRescueAddressOf,
  encodeDepositRescue,
  encodeDepositSweep,
  signDepositRescue,
  type DepositAddress,
  type DepositRescue,
} from "@seal-pool/sdk";

/** Addresses searched at a time, across every asset's. */
export const RESCUE_SEARCHED = 500;
export class RescueNotFoundError extends Error {}

/** The account's addresses of one factory, position and fee schedule, by index. */
export interface RescueDeriver {
  factory: string;
  derive: (index: number) => Promise<DepositAddress>;
}

/**
 * The address `source` among the next `RESCUE_SEARCHED` addresses of every deriver from `from`.
 * Only the SDK computes it, from the terms (`depositRescueAddressOf`), so it is found the same way
 * whichever network received the funds.
 */
export async function findRescueAddress(
  derivers: readonly RescueDeriver[],
  source: string,
  from: number,
): Promise<{ factory: string; deposit: DepositAddress }> {
  const wanted = getAddress(source);
  for (let i = 0; i < RESCUE_SEARCHED * derivers.length; i++) {
    const index = from + Math.floor(i / derivers.length);
    const { factory, derive } = derivers[i % derivers.length];
    const deposit = await derive(index);
    if (depositRescueAddressOf({ factory, terms: deposit.terms }) === wanted)
      return { factory, deposit };
  }
  throw new RescueNotFoundError(
    `Not one of this account’s first ${from + RESCUE_SEARCHED} addresses for any asset. Check the address, or search further.`,
  );
}

/** What a rescue reads, on the network where it runs. */
export type RescueReader = Pick<
  BrowserProvider,
  "send" | "getBlock" | "getCode" | "call"
>;

/**
 * The chain `reader` is on now. After a wallet switches networks, the first `getNetwork()` of
 * ethers still answers with the previous one.
 */
export const currentChain = async (reader: Pick<BrowserProvider, "send">) =>
  BigInt(await reader.send("eth_chainId", []));

export interface RescuePlan {
  kind: "rescue";
  source: string;
  token: string;
  to: string;
  /** What the rescue moves, as the network simulates it now. */
  amount: bigint;
  nonce: bigint;
  /** The network it runs on: the chain the signature names. */
  chainId: bigint;
  factory: string;
  request: DepositRescue;
  /** `factory.rescue` calldata, signed with the issuing network's rescuer key. */
  data: string;
}

/** The address's own asset, on another network: swept into the account's note in the pool there. */
export interface SweepPlan {
  kind: "sweep";
  source: string;
  token: string;
  /** What the sweep moves into the pool, as the network simulates it now. */
  amount: bigint;
  chainId: bigint;
  factory: string;
  /** `factory.sweep(terms, 0)` calldata: sent from the person's own wallet, it pays no fee. */
  data: string;
}

/** A pool of the app's catalog, on its network. */
export interface CatalogPool {
  chainId: bigint;
  pool: string;
}

/** Errors of a factory that checks its registry during rescue: an older one, away from home. */
const REGISTRY_ERRORS = new Set([
  "PositionNotRegistered",
  "IdlePositionRequired",
  "BadPosition",
]);

/** The revert data an ethers call error carries, wherever a provider nested it. */
function revertData(error: unknown): string | undefined {
  const queue = [error];
  const seen = new Set<unknown>();
  while (queue.length) {
    const item = queue.shift();
    if (!item || typeof item !== "object" || seen.has(item)) continue;
    seen.add(item);
    const fields = item as Record<string, unknown>;
    if (typeof fields.data === "string" && /^0x[\da-f]{8}/i.test(fields.data))
      return fields.data;
    queue.push(fields.error, fields.info, fields.data, fields.cause);
  }
  return undefined;
}

/** The name of the deposit-address error `error` reverted with, if it is one. */
export function rescueRevert(error: unknown): string | undefined {
  const data = revertData(error);
  if (!data) return undefined;
  for (const abi of [DEPOSIT_ADDRESS_FACTORY, DEPOSIT_ADDRESS]) {
    try {
      const parsed = abi.parseError(data);
      if (parsed) return parsed.name;
    } catch {
      /* Not this contract's error. */
    }
  }
  return undefined;
}

/**
 * The rescue of `token` from the account's address `deposit` to `to`, signed for `chainId`, the
 * network `reader` serves, and simulated there. `home` is the chain that issued the address, whose
 * rescuer key `deposit` carries. The address's own asset on another network is a sweep instead,
 * with no destination, into the factory's pool there if `pools` lists it.
 */
export async function prepareRescue(options: {
  reader: RescueReader;
  chainId: bigint;
  home: bigint;
  homeName: string;
  factory: string;
  deposit: DepositAddress;
  token: string;
  to?: string;
  /** The app's catalog: a sweep goes only into one of these pools. */
  pools: readonly CatalogPool[];
}): Promise<RescuePlan | SweepPlan> {
  const { reader, chainId, factory, deposit, homeName } = options;
  const away = chainId !== options.home;
  const source = depositRescueAddressOf({ factory, terms: deposit.terms });
  const token = getAddress(options.token);
  const bound = token === getAddress(deposit.token);
  if (bound && !away)
    throw new Error(
      "Use Sweep for the asset assigned to this deposit address.",
    );
  if (!bound && !options.to)
    throw new Error("Choose a wallet address that can receive this asset.");
  const [block, current] = await Promise.all([
    reader.getBlock("latest"),
    currentChain(reader),
  ]);
  if (!block || current !== chainId)
    throw new Error("Could not verify the recovery network.");
  const [factoryCode, code] = await Promise.all([
    reader.getCode(factory, block.number),
    reader.getCode(source, block.number),
  ]);
  if (factoryCode === "0x") {
    if (away)
      throw new Error(
        `No deposit-address contract is at ${factory} on chain ${chainId}, so funds sent to this address on that chain can’t be recovered now.`,
      );
    throw new Error(
      `${homeName} has no deposit-address contract at ${factory}.`,
    );
  }
  if (bound) {
    // The factory sweeps into the pool it names. One the app doesn't list is a pool the account
    // can't open there, so nothing is offered.
    let pool: string;
    try {
      pool = DEPOSIT_ADDRESS_FACTORY.decodeFunctionResult(
        "pool",
        await reader.call({
          to: factory,
          data: DEPOSIT_ADDRESS_FACTORY.encodeFunctionData("pool"),
          blockTag: block.number,
        }),
      )[0] as string;
    } catch {
      throw new Error(
        `Could not read which pool the deposit-address contract on chain ${chainId} sweeps into.`,
      );
    }
    if (
      !options.pools.some(
        (listed) =>
          listed.chainId === chainId &&
          listed.pool.toLowerCase() === pool.toLowerCase(),
      )
    )
      throw new Error(
        `The deposit-address contract on chain ${chainId} sweeps into a pool this app doesn’t list, so the app can’t sweep there.`,
      );
    const data = encodeDepositSweep(deposit.terms, 0n);
    let swept: string;
    try {
      swept = await reader.call({ to: factory, data, blockTag: block.number });
    } catch (error) {
      const name = rescueRevert(error);
      if (name && REGISTRY_ERRORS.has(name))
        throw new Error(
          `The pool on chain ${chainId} doesn’t take the asset this address was issued for, so it can’t be recovered there now.`,
        );
      if (name) throw new Error(`The network refuses this recovery: ${name}.`);
      throw new Error("The network refuses this recovery.");
    }
    const [account, amount] = DEPOSIT_ADDRESS_FACTORY.decodeFunctionResult(
      "sweep",
      swept,
    ) as unknown as [string, bigint];
    if (getAddress(account) !== source)
      throw new Error("The factory derives a different deposit address.");
    if (amount === 0n)
      throw new Error("This deposit address holds none of the selected asset.");
    return { kind: "sweep", source, token, amount, chainId, factory, data };
  }
  const to = getAddress(options.to!);
  const nonce =
    code === "0x"
      ? 0n
      : (DEPOSIT_ADDRESS.decodeFunctionResult(
          "rescueNonce",
          await reader.call({
            to: source,
            data: DEPOSIT_ADDRESS.encodeFunctionData("rescueNonce"),
            blockTag: block.number,
          }),
        )[0] as bigint);
  const request: DepositRescue = {
    token,
    to,
    fee: 0n,
    nonce,
    deadline: BigInt(block.timestamp + 900),
  };
  // The issuing network's rescuer key, over this network's domain.
  const signature = signDepositRescue(
    deposit.rescuer.privateKey,
    chainId,
    source,
    request,
  );
  const data = encodeDepositRescue(deposit.terms, request, signature);
  let result: string;
  try {
    result = await reader.call({ to: factory, data, blockTag: block.number });
  } catch (error) {
    const name = rescueRevert(error);
    if (away && name && REGISTRY_ERRORS.has(name))
      throw new Error(
        `This address comes from an older deposit-address contract, which recovers funds only on ${homeName}. Funds sent to it on chain ${chainId} can’t be recovered now.`,
      );
    if (name === "NothingToRescue")
      throw new Error("This deposit address holds none of the selected asset.");
    if (name) throw new Error(`The network refuses this recovery: ${name}.`);
    throw new Error("The network refuses this recovery.");
  }
  const [account, amount] = AbiCoder.defaultAbiCoder().decode(
    ["address", "uint256"],
    result,
  ) as unknown as [string, bigint];
  if (getAddress(account) !== source)
    throw new Error("The factory derives a different deposit address.");
  if (amount === 0n)
    throw new Error("This deposit address holds none of the selected asset.");
  return {
    kind: "rescue",
    source,
    token,
    to,
    amount,
    nonce,
    chainId,
    factory,
    request,
    data,
  };
}

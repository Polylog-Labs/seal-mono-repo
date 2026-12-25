import { describe, expect, it } from "vitest";
import {
  AbiCoder,
  getAddress,
  getBytes,
  keccak256,
  recoverAddress,
  toBeHex,
  toQuantity,
  verifyTypedData,
} from "ethers";
import {
  DEPOSIT_ADDRESS,
  DEPOSIT_ADDRESS_FACTORY,
  DEPOSIT_RESCUE_TYPES,
  depositAddressRescuer,
  depositRescueDigest,
  depositRescueDomain,
  encodeDepositSweep,
  positionId,
  recoverDepositAddress,
} from "@seal-pool/sdk";
import {
  RescueNotFoundError,
  findRescueAddress,
  prepareRescue,
  rescueRevert,
  type RescuePlan,
  type RescueReader,
} from "./deposit-rescue";

/** The network that issued the address, and one where the same address got funds. */
const home = 11_155_111n;
const away = 42_161n;
const factory = getAddress(toBeHex(0xfac7, 20));
const usdc = getAddress(toBeHex(0x05dc, 20));
const other = getAddress(toBeHex(0x0bad, 20));
const to = getAddress(toBeHex(0x7e57, 20));
/** The catalog's pools: the issuing network's, and the other network's. */
const homePool = getAddress(toBeHex(0x9001, 20));
const awayPool = getAddress(toBeHex(0x9002, 20));
const pools = [
  { chainId: home, pool: homePool },
  { chainId: away, pool: awayPool },
];
const poolCall = DEPOSIT_ADDRESS_FACTORY.encodeFunctionData("pool");
const depositKey = new Uint8Array(32).fill(7);
const derive = (chainId: bigint) => (index: number) =>
  recoverDepositAddress({
    helpers: {
      accountPk: () => toBeHex(11, 32),
      noteSecret: (_words, _chain, _pool, _kind, nonce) =>
        Array.from(getBytes(nonce)),
      precommitment: (_pk, blind) => keccak256(Uint8Array.from(blind)),
    },
    words: "test words",
    depositKey,
    recoveryKey: new Uint8Array(32).fill(9),
    chainId,
    pool: homePool,
    factory,
    position: positionId(usdc, "idle"),
    index,
    fees: { maxFee: 3_000_000n, maxFeeBps: 200 },
  });
const deposit = derive(home)(3);
const nonceBytes = getBytes(`0x${deposit.nonce}`);

/**
 * A network as the rescue reads it: the factory's code, the address's, the pool the factory names
 * (the catalog's on that network unless `pool` says otherwise; null: the call reverts) and the
 * simulated rescue.
 */
function network(
  chainId: bigint,
  options: {
    factory?: boolean;
    deployed?: boolean;
    nonce?: bigint;
    refuse?: string;
    account?: string;
    pool?: string | null;
  } = {},
) {
  const calls: { to: string; data: string }[] = [];
  const reader = {
    send: async () => toQuantity(chainId),
    getBlock: async () => ({ number: 7, timestamp: 1_900_000_000 }),
    getCode: async (address: string) =>
      getAddress(address) === factory
        ? options.factory === false
          ? "0x"
          : "0x6080"
        : options.deployed
          ? "0x3d"
          : "0x",
    call: async ({ to, data }: { to: string; data: string }) => {
      calls.push({ to: getAddress(to), data });
      if (data === poolCall) {
        if (options.pool === null)
          throw Object.assign(new Error("execution reverted"), {
            code: "CALL_EXCEPTION",
            data: "0x",
          });
        return DEPOSIT_ADDRESS_FACTORY.encodeFunctionResult("pool", [
          options.pool ?? (chainId === away ? awayPool : homePool),
        ]);
      }
      if (data.startsWith(DEPOSIT_ADDRESS.getFunction("rescueNonce")!.selector))
        return AbiCoder.defaultAbiCoder().encode(
          ["uint256"],
          [options.nonce ?? 0n],
        );
      if (options.refuse)
        throw Object.assign(new Error("execution reverted"), {
          code: "CALL_EXCEPTION",
          data: options.refuse,
        });
      if (
        data.startsWith(DEPOSIT_ADDRESS_FACTORY.getFunction("sweep")!.selector)
      )
        return DEPOSIT_ADDRESS_FACTORY.encodeFunctionResult("sweep", [
          options.account ?? deposit.address,
          5n,
          toBeHex(0xc3, 32),
          5n,
        ]);
      return DEPOSIT_ADDRESS_FACTORY.encodeFunctionResult("rescue", [
        options.account ?? deposit.address,
        5n,
      ]);
    },
  };
  return { reader: reader as unknown as RescueReader, calls };
}
/** A rescue of another token to `to`. */
const rescue = async (reader: RescueReader, chainId: bigint, token = other) =>
  (await prepareRescue({
    reader,
    chainId,
    home,
    homeName: "Sepolia",
    factory,
    deposit,
    token,
    to,
    pools,
  })) as RescuePlan;
const signed = (data: string) => {
  const [terms, request, signature] =
    DEPOSIT_ADDRESS_FACTORY.decodeFunctionData("rescue", data);
  return {
    rescuer: terms.rescuer as string,
    request: request.toObject() as Parameters<typeof depositRescueDigest>[2],
    signature: signature as string,
  };
};
const notRegistered = DEPOSIT_ADDRESS_FACTORY.encodeErrorResult(
  "PositionNotRegistered",
  [deposit.terms.position],
);

describe("finding the address to recover from", () => {
  const derivers = (chainId: bigint) => [
    { factory, derive: async (index: number) => derive(chainId)(index) },
  ];

  it("computes it from the terms alone, whichever network the funds reached", async () => {
    const found = await findRescueAddress(derivers(home), deposit.address, 0);
    expect(found.factory).toBe(factory);
    expect(found.deposit.address).toBe(deposit.address);
    expect(found.deposit.terms.rescuer).toBe(deposit.terms.rescuer);
  });

  it("derives with the issuing network: the other network's derivation never reaches it", async () => {
    await expect(
      findRescueAddress(derivers(away), deposit.address, 0),
    ).rejects.toBeInstanceOf(RescueNotFoundError);
  });
});

describe("a rescue", () => {
  it("on another network signs for that network with the issuing network's rescuer key", async () => {
    const { reader, calls } = network(away, { deployed: true, nonce: 2n });
    const plan = await rescue(reader, away);
    expect(plan).toMatchObject({
      source: deposit.address,
      token: other,
      to,
      amount: 5n,
      nonce: 2n,
      chainId: away,
      factory,
    });
    const { rescuer, request, signature } = signed(plan.data);
    expect(rescuer).toBe(deposit.terms.rescuer);
    expect(request).toEqual(plan.request);
    expect(
      verifyTypedData(
        depositRescueDomain(away, deposit.address),
        DEPOSIT_RESCUE_TYPES,
        request,
        signature,
      ),
    ).toBe(deposit.terms.rescuer);
    // Not valid on the issuing network: the domain names the chain.
    expect(
      recoverAddress(
        depositRescueDigest(home, deposit.address, request),
        signature,
      ),
    ).not.toBe(deposit.terms.rescuer);
    // The key is the issuing network's: derived for the other network it is someone else.
    expect(
      depositAddressRescuer(depositKey, home, factory, nonceBytes).address,
    ).toBe(deposit.terms.rescuer);
    expect(
      depositAddressRescuer(depositKey, away, factory, nonceBytes).address,
    ).not.toBe(deposit.terms.rescuer);
    // Simulated where it runs, and the factory is never asked for the address (`addressOf` reverts
    // where the position isn't registered).
    expect(calls.at(-1)).toEqual({ to: factory, data: plan.data });
    const addressOf =
      DEPOSIT_ADDRESS_FACTORY.getFunction("addressOf")!.selector;
    expect(calls.some((call) => call.data.startsWith(addressOf))).toBe(false);
  });

  it("on the issuing network signs for it", async () => {
    const plan = await rescue(network(home).reader, home);
    expect(plan.chainId).toBe(home);
    expect(plan.nonce).toBe(0n);
    const { request, signature } = signed(plan.data);
    expect(
      recoverAddress(
        depositRescueDigest(home, deposit.address, request),
        signature,
      ),
    ).toBe(deposit.terms.rescuer);
  });

  it("says an older factory's address can't be recovered on another network", async () => {
    await expect(
      rescue(network(away, { refuse: notRegistered }).reader, away),
    ).rejects.toThrow(
      "This address comes from an older deposit-address contract, which recovers funds only on Sepolia. Funds sent to it on chain 42161 can’t be recovered now.",
    );
    // At home the same refusal isn't put down to the factory's age.
    await expect(
      rescue(network(home, { refuse: notRegistered }).reader, home),
    ).rejects.toThrow(
      "The network refuses this recovery: PositionNotRegistered.",
    );
  });

  it("says when the other network has no factory at the address", async () => {
    await expect(
      rescue(network(away, { factory: false }).reader, away),
    ).rejects.toThrow(
      `No deposit-address contract is at ${factory} on chain 42161, so funds sent to this address on that chain can’t be recovered now.`,
    );
  });

  it("sweeps the asset the address was issued for into the pool on another network", async () => {
    const { reader, calls } = network(away);
    const plan = await prepareRescue({
      reader,
      chainId: away,
      home,
      homeName: "Sepolia",
      factory,
      deposit,
      token: usdc,
      pools,
    });
    // No destination, and no fee: the person's own wallet sends `sweep(terms, 0)`, and the note
    // is the account's in that network's pool.
    expect(plan).toEqual({
      kind: "sweep",
      source: deposit.address,
      token: usdc,
      amount: 5n,
      chainId: away,
      factory,
      data: encodeDepositSweep(deposit.terms, 0n),
    });
    // The factory names the catalog's pool there before the sweep is simulated.
    expect(calls).toEqual([
      { to: factory, data: poolCall },
      { to: factory, data: plan.data },
    ]);
    // At home the ordinary sweep takes it.
    const atHome = network(home);
    await expect(rescue(atHome.reader, home, usdc)).rejects.toThrow(
      "Use Sweep for the asset assigned to this deposit address.",
    );
    expect(atHome.calls).toEqual([]);
  });

  it("says when the other network's pool doesn't take the address's asset", async () => {
    await expect(
      rescue(network(away, { refuse: notRegistered }).reader, away, usdc),
    ).rejects.toThrow(
      "The pool on chain 42161 doesn’t take the asset this address was issued for, so it can’t be recovered there now.",
    );
    const wrong = network(away, { account: to });
    await expect(rescue(wrong.reader, away, usdc)).rejects.toThrow(
      "The factory derives a different deposit address.",
    );
  });

  it("sweeps only into a pool of the app's catalog", async () => {
    const sweep = (reader: RescueReader, listed = pools) =>
      prepareRescue({
        reader,
        chainId: away,
        home,
        homeName: "Sepolia",
        factory,
        deposit,
        token: usdc,
        pools: listed,
      });
    const unlisted =
      "The deposit-address contract on chain 42161 sweeps into a pool this app doesn’t list, so the app can’t sweep there.";
    // A contract at the factory's address that names another pool is never asked to sweep.
    const elsewhere = network(away, { pool: other });
    await expect(sweep(elsewhere.reader)).rejects.toThrow(unlisted);
    expect(elsewhere.calls).toEqual([{ to: factory, data: poolCall }]);
    // The issuing network's pool, named on this one, is not this network's.
    await expect(
      sweep(network(away, { pool: homePool }).reader),
    ).rejects.toThrow(unlisted);
    // Nor is a catalog without this network.
    await expect(
      sweep(network(away).reader, [{ chainId: home, pool: awayPool }]),
    ).rejects.toThrow(unlisted);
    await expect(sweep(network(away, { pool: null }).reader)).rejects.toThrow(
      "Could not read which pool the deposit-address contract on chain 42161 sweeps into.",
    );
    // Addresses compare in any case.
    const lower = [{ chainId: away, pool: awayPool.toLowerCase() }];
    expect((await sweep(network(away).reader, lower)).kind).toBe("sweep");
    // Another token goes to a wallet, not a pool: its rescue doesn't ask.
    const rescued = network(away, { pool: null });
    expect((await rescue(rescued.reader, away)).kind).toBe("rescue");
    expect(rescued.calls.some(({ data }) => data === poolCall)).toBe(false);
  });

  it("asks where another token goes", async () => {
    await expect(
      prepareRescue({
        reader: network(away).reader,
        chainId: away,
        home,
        homeName: "Sepolia",
        factory,
        deposit,
        token: other,
        pools,
      }),
    ).rejects.toThrow("Choose a wallet address that can receive this asset.");
  });

  it("checks the network, the balance and the address the factory acts on", async () => {
    await expect(rescue(network(1n).reader, away)).rejects.toThrow(
      "Could not verify the recovery network.",
    );
    const empty = DEPOSIT_ADDRESS.encodeErrorResult("NothingToRescue", []);
    await expect(
      rescue(network(away, { refuse: empty }).reader, away),
    ).rejects.toThrow("This deposit address holds none of the selected asset.");
    await expect(
      rescue(network(away, { account: to }).reader, away),
    ).rejects.toThrow("The factory derives a different deposit address.");
  });

  it("reads the revert wherever the provider nested it", () => {
    expect(rescueRevert({ info: { error: { data: notRegistered } } })).toBe(
      "PositionNotRegistered",
    );
    expect(rescueRevert({ error: { data: "0x12345678" } })).toBeUndefined();
    expect(rescueRevert(new Error("offline"))).toBeUndefined();
  });
});

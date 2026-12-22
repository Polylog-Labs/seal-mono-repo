import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  ZeroAddress,
  ZeroHash,
  dataLength,
  getAddress,
  getBytes,
  hexlify,
  recoverAddress,
  toBeHex,
  verifyTypedData,
  Wallet,
} from "ethers";
import { DEPOSIT_ADDRESS_FACTORY as factoryAbi } from "./abi.js";
import {
  DEPOSIT_RESCUE_TYPES,
  decodeDepositQuote,
  depositAddressArgs,
  depositAddressImplementation,
  depositAddressNonce,
  depositAddressOf,
  depositAddressRescuer,
  depositAddressTermsOf,
  depositFeeCap,
  depositRescueDigest,
  depositRescueAddressOf,
  depositRescueDomain,
  deriveDepositAddress,
  encodeDepositQuote,
  encodeDepositRescue,
  encodeDepositSweep,
  recoverDepositAddress,
  signDepositRescue,
  validateDepositTerms,
} from "./depositAddress.js";
import {
  PERMIT_FIELDS,
  depositDigest,
  depositRequestTuple,
  signDeposit,
  signDepositPermit,
} from "./deposit.js";
import { openDepositHint, wordKeys } from "./memo.js";
import { positionId, positionOf } from "./position.js";
import { REPOSITORY, loadNodeProver } from "./testProver.js";

// seal-core writes these vectors from its independent implementation.
const vectors = JSON.parse(
  readFileSync(REPOSITORY + "crates/seal-core/testdata/keys.json", "utf8"),
);
const words: string = vectors.accounts[vectors.secretsOfAccount].phrase;
const keys = wordKeys(words);
const vector = vectors.depositAddresses[0];
const factory: string = vector.factory;
const chainId = BigInt(vectors.chainId);
// The Rust recovery vector is an address issued for an Aave position.
const legacy = {
  helpers: await loadNodeProver(),
  words,
  chainId,
  pool: vectors.pool as string,
  factory,
  depositKey: keys.depositAddressKey,
  recoveryKey: keys.recoveryKey,
  position: vector.position as string,
  index: vector.index as number,
  fees: { maxFee: BigInt(vector.maxFee), maxFeeBps: Number(vector.maxFeeBps) },
};
const options = {
  ...legacy,
  position: positionId(positionOf(legacy.position).token, "idle"),
};
const deposit = deriveDepositAddress(options);
const { terms, address, token } = deposit;
// All Solidity integers decode as bigint, including uint16.
const expectedTerms = {
  ...terms,
  position: BigInt(options.position),
  maxFeeBps: BigInt(vector.maxFeeBps),
};

describe("exchange deposits", () => {
  it("reads a deployed address's terms from its clone code, and nothing from other code", () => {
    const implementation = depositAddressImplementation(factory);
    // OpenZeppelin 5.2 `Clones`: the runtime its initcode returns (`cloneInitCode` past its
    // 10-byte constructor), the terms as immutable arguments.
    const clone = (target: string, args = depositAddressArgs(terms)) =>
      `0x363d3d373d3d3d363d73${target.slice(2)}5af43d82803e903d91602b57fd5bf3${args.slice(2)}`;
    const read = depositAddressTermsOf(clone(implementation), implementation);
    expect(read).toEqual({ ...terms, rescuer: getAddress(terms.rescuer) });
    expect(positionOf(read!.position).token).toBe(token);
    // Case doesn't matter; another implementation's clone, a cut one, an account or a 7702
    // delegation is not a deposit address of this deployment.
    expect(
      depositAddressTermsOf(
        clone(implementation).toUpperCase().replace("0X", "0x"),
        implementation,
      ),
    ).toEqual(read);
    for (const code of [
      clone(getAddress(`0x${"11".repeat(20)}`)),
      clone(implementation).slice(0, -2),
      `${clone(implementation)}00`,
      "0x",
      `0xef0100${implementation.slice(2)}`,
    ])
      expect(depositAddressTermsOf(code, implementation)).toBeUndefined();
  });

  it("recovers an older Aave address with the Rust nonce and recovery hint", () => {
    const previous = recoverDepositAddress(legacy);
    expect(previous.address).toBe("0x9Fb8CfA66f4Ce47d946d0126C7c720957456ab60");
    expect(previous.nonce).toBe(vector.nonce);
    expect(previous.terms.hint).toBe(vector.hint);
    const recovered = openDepositHint(
      keys.recoveryKey,
      chainId,
      options.pool,
      previous.terms.hint,
    )!;
    expect(hexlify(recovered)).toBe("0x" + vector.nonce);
    expect(
      depositAddressRescuer(keys.depositAddressKey, chainId, factory, recovered)
        .address,
    ).toBe(previous.terms.rescuer);
    const request = {
      token: ZeroAddress,
      to: previous.terms.rescuer,
      fee: 0n,
      nonce: 0n,
      deadline: 1_900_000_000n,
    };
    const signature = signDepositRescue(
      previous.rescuer.privateKey,
      chainId,
      previous.address,
      request,
    );
    for (const [method, data] of [
      ["quote", encodeDepositQuote(previous.terms)],
      ["sweep", encodeDepositSweep(previous.terms, 0n)],
      ["rescue", encodeDepositRescue(previous.terms, request, signature)],
    ]) {
      const [actual] = factoryAbi.decodeFunctionData(method, data);
      expect(actual.toObject()).toEqual({
        ...previous.terms,
        position: BigInt(legacy.position),
        maxFeeBps: BigInt(legacy.fees.maxFeeBps),
      });
    }
  });

  it("keeps existing idle addresses and separates fee schedules and indices", () => {
    expect(address).toBe("0x7eDf51015ee637313cE4D5C71746546C0Fd935CD");
    expect(
      depositAddressOf({
        factory,
        terms,
        implementation: depositAddressImplementation(factory),
      }),
    ).toBe(address);
    expect(
      deriveDepositAddress({ ...options, index: options.index + 1 }).address,
    ).not.toBe(address);
    expect(
      deriveDepositAddress({
        ...options,
        fees: { ...options.fees, maxFee: 1n },
      }).address,
    ).not.toBe(address);
  });

  it.each([1n, 8453n, chainId, 998877n])("requires idle on chain %s", (id) => {
    expect(() => deriveDepositAddress({ ...legacy, chainId: id })).toThrow(
      /idle position/,
    );
    const idle = deriveDepositAddress({ ...options, chainId: id });
    expect(idle.token).toBe(token);
    expect(idle.terms.position).toBe(positionId(token, "idle"));
    if (id !== chainId) {
      expect(idle.nonce).not.toBe(deposit.nonce);
      expect(idle.address).not.toBe(address);
    }
  });

  it("refuses raw Aave terms when predicting a new address", () => {
    const earning = { ...terms, position: legacy.position };
    expect(() => validateDepositTerms(earning)).toThrow(/idle position/);
    expect(() => depositAddressArgs(earning)).toThrow(/idle position/);
    expect(() => depositAddressOf({ factory, terms: earning })).toThrow(
      /idle position/,
    );
  });

  it("quotes and sweeps the same 192-byte terms with the lower of both fee limits", () => {
    expect(dataLength(depositAddressArgs(terms))).toBe(192);
    const encoded = encodeDepositQuote(terms);
    expect(encoded.slice(10)).toBe(depositAddressArgs(terms).slice(2));
    expect(
      factoryAbi.decodeFunctionData("quote", encoded)[0].toObject(),
    ).toEqual(expectedTerms);
    for (const [amount, cap] of [
      [199n, 0n],
      [200n, 1n],
      [399_999_999n, 1_999_999n],
      [400_000_000n, 2_000_000n],
      [500_000_000n, 2_000_000n],
    ]) {
      expect(depositFeeCap(amount, terms)).toBe(cap);
      const reply = factoryAbi.encodeFunctionResult("quote", [
        address,
        amount,
        cap,
      ]);
      expect(decodeDepositQuote(reply)).toEqual({
        account: address,
        amount,
        cap,
      });
      const [actual, fee] = factoryAbi.decodeFunctionData(
        "sweep",
        encodeDepositSweep(terms, cap),
      );
      expect(actual.toObject()).toEqual(expectedTerms);
      expect(fee).toBe(cap);
    }
  });

  it("encodes the owner's rescue for the signed token, address and deadline", () => {
    const request = {
      token: ZeroAddress,
      to: getAddress(toBeHex(123, 20)),
      fee: 1n,
      nonce: 4n,
      deadline: 1_900_000_000n,
    };
    const signature = signDepositRescue(
      deposit.rescuer.privateKey,
      chainId,
      address,
      request,
    );
    const digest = depositRescueDigest(chainId, address, request);
    expect(recoverAddress(digest, signature)).toBe(terms.rescuer);
    expect(
      verifyTypedData(
        depositRescueDomain(chainId, address),
        DEPOSIT_RESCUE_TYPES,
        request,
        signature,
      ),
    ).toBe(terms.rescuer);
    const [decoded, rescue, sig] = factoryAbi.decodeFunctionData(
      "rescue",
      encodeDepositRescue(terms, request, signature),
    );
    expect(decoded.toObject()).toEqual(expectedTerms);
    expect(rescue.toObject()).toEqual(request);
    expect(sig).toBe(signature);
  });

  it("enforces the integer widths of fees, nonces and address indexes", () => {
    const nonce = (key: Uint8Array, index: number) =>
      depositAddressNonce(key, chainId, factory, terms.position, terms, index);
    expect(() => nonce(new Uint8Array(31), 0)).toThrow(/32 bytes/);
    expect(() =>
      depositAddressRescuer(
        options.depositKey,
        chainId,
        factory,
        new Uint8Array(15),
      ),
    ).toThrow(/16 bytes/);
    for (const index of [-1, 1.5, 2 ** 31])
      expect(() => nonce(options.depositKey, index)).toThrow(/index/);
    expect(nonce(options.depositKey, 2 ** 31 - 1)).toHaveLength(16);
    for (const maxFee of [-1n, 1n << 128n])
      expect(() => validateDepositTerms({ ...terms, maxFee })).toThrow(/cap/);
    for (const maxFeeBps of [-1, 0.5, 1001])
      expect(() => validateDepositTerms({ ...terms, maxFeeBps })).toThrow(
        /rate/,
      );
    validateDepositTerms({
      ...terms,
      maxFee: (1n << 128n) - 1n,
      maxFeeBps: 1000,
    });
    for (const precommitment of ["0x12", ZeroHash])
      expect(() => validateDepositTerms({ ...terms, precommitment })).toThrow(
        /precommitment/,
      );
    expect(() => validateDepositTerms({ ...terms, hint: "0x00" })).toThrow(
      /hint/,
    );
    expect(() =>
      validateDepositTerms({ ...terms, rescuer: ZeroAddress }),
    ).toThrow(/rescuer/);
  });
});

describe("a rescue on another chain", () => {
  // The chain where the funds landed, which never issued the address.
  const away = 42_161n;
  const request = {
    token: getAddress(toBeHex(77, 20)),
    to: getAddress(toBeHex(123, 20)),
    fee: 0n,
    nonce: 0n,
    deadline: 1_900_000_000n,
  };

  it("computes the same address from the terms alone, as the factory's rescue does", () => {
    expect(away).not.toBe(chainId);
    expect(depositRescueAddressOf({ factory, terms })).toBe(address);
    expect(depositRescueAddressOf({ factory, terms })).toBe(
      depositAddressOf({ factory, terms }),
    );
    // An older factory's Aave terms, which predicting a new address refuses.
    const previous = recoverDepositAddress(legacy);
    expect(depositRescueAddressOf({ factory, terms: previous.terms })).toBe(
      previous.address,
    );
    expect(() =>
      depositRescueAddressOf({
        factory,
        terms: { ...terms, rescuer: ZeroAddress },
      }),
    ).toThrow(/rescuer/);
    // Derived for the other chain, the words give other terms and another address: only the
    // issuing chain's derivation finds the funds.
    const elsewhere = deriveDepositAddress({ ...options, chainId: away });
    expect(elsewhere.address).not.toBe(address);
    expect(elsewhere.terms.rescuer).not.toBe(terms.rescuer);
  });

  it("derives the rescuer key with the issuing chain and signs for the chain it runs on", () => {
    const nonce = getBytes(`0x${deposit.nonce}`);
    expect(
      depositAddressRescuer(keys.depositAddressKey, chainId, factory, nonce),
    ).toEqual(deposit.rescuer);
    expect(
      depositAddressRescuer(keys.depositAddressKey, away, factory, nonce)
        .address,
    ).not.toBe(terms.rescuer);
    const signature = signDepositRescue(
      deposit.rescuer.privateKey,
      away,
      address,
      request,
    );
    expect(
      verifyTypedData(
        depositRescueDomain(away, address),
        DEPOSIT_RESCUE_TYPES,
        request,
        signature,
      ),
    ).toBe(terms.rescuer);
    // The domain binds the chain: the same signature does not authorize the issuing chain's rescue.
    expect(
      recoverAddress(depositRescueDigest(chainId, address, request), signature),
    ).not.toBe(terms.rescuer);
    const [decoded, rescue, sig] = factoryAbi.decodeFunctionData(
      "rescue",
      encodeDepositRescue(terms, request, signature),
    );
    expect(decoded.toObject()).toEqual(expectedTerms);
    expect(rescue.toObject()).toEqual(request);
    expect(sig).toBe(signature);
  });
});

it("uses the adapter nonce for the sponsored deposit and the token nonce for its permit", async () => {
  const signer = Wallet.createRandom();
  const adapter = toBeHex(105, 20);
  const request = {
    owner: signer.address,
    position: terms.position,
    amount: "1000000",
    precommitment: terms.precommitment,
    minShares: "12",
    memoHash: ZeroHash,
    hint: terms.hint,
    executor: toBeHex(106, 20),
    maxFee: "500",
    nonce: "4",
    deadline: "1900000000",
  };
  expect(depositRequestTuple(request)).toEqual([
    signer.address,
    BigInt(terms.position),
    1_000_000n,
    terms.precommitment,
    12n,
    ZeroHash,
    terms.hint,
    request.executor,
    500n,
    4n,
    1_900_000_000n,
  ]);
  const signature = await signDeposit(signer, chainId, adapter, request);
  expect(
    recoverAddress(depositDigest(chainId, adapter, request), signature),
  ).toEqual(signer.address);
  const meta = { name: "Test Token", version: "1" };
  const permit = await signDepositPermit(
    signer,
    chainId,
    adapter,
    token,
    meta,
    request,
    32n,
  );
  expect(
    verifyTypedData(
      { ...meta, chainId, verifyingContract: token },
      { Permit: PERMIT_FIELDS },
      {
        owner: signer.address,
        spender: adapter,
        value: 1_000_000n,
        nonce: 32n,
        deadline: 1_900_000_000n,
      },
      permit,
    ),
  ).toEqual(signer.address);
});

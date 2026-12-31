import { expect, it, onTestFinished, vi } from "vitest";
import {
  Interface,
  JsonRpcProvider,
  Wallet,
  ZeroHash,
  ZeroAddress,
  keccak256,
  recoverAddress,
  toBeHex,
  toUtf8Bytes,
  TransactionReceipt,
  Mnemonic,
  randomBytes,
  type TransactionResponse,
} from "ethers";
import {
  DEPOSIT_ADAPTER,
  depositDigest,
  depositRequestTuple,
  positionId,
  type DepositRequest,
  PositionWallet,
  nodeProve,
} from "@seal-pool/sdk/stark";
import { loadNodeProver } from "../../../seal-pool/packages/sdk/src/stark/testProver";
import { accountRpc } from "./rpc";
import { SealAccountWallet } from "./seal-account";
import {
  depositSponsorshipUnavailable,
  executeSealSponsoredDeposit,
  reviewSealSponsoredDeposit,
} from "./seal-sponsored-deposit";
import type { Config, PoolPosition } from "./types";

vi.mock("./rpc", () => ({
  accountRpc: vi.fn(),
  latestBlock: async () => ({
    number: 33,
    timestamp: 100_000,
    baseFeePerGas: 8n,
  }),
}));

// Local signers for the owner, relayer and its certified quote signer.
const helpers = await loadNodeProver();
const words = Mnemonic.fromEntropy(randomBytes(32)).phrase;
const owner = Wallet.createRandom();
const executor = Wallet.createRandom();
const signer = Wallet.createRandom();
const domain = { name: "SEAL Relayer", version: "1" };
const certificate = await executor.signTypedData(
  domain,
  {
    QuoteSigner: [
      { name: "executor", type: "address" },
      { name: "signer", type: "address" },
    ],
  },
  { executor: executor.address, signer: signer.address },
);

const weth = toBeHex(41, 20);
const pool = toBeHex(42, 20);
const adapter = toBeHex(43, 20);
const position = {
  id: positionId(weth, "idle"),
  mode: "idle",
  symbol: "WETH",
  decimals: 18,
  underlying: weth,
} as const;
const listed = { ...position, token: weth };
const config: Config = {
  version: 1,
  local: true,
  deploymentId: "test",
  chainName: "Ethereum",
  rpcUrl: "http://127.0.0.1:1",
  pool,
  aavePool: toBeHex(44, 20),
  chainId: 1,
  relayerUrl: "https://relay.test/",
  relayerSubmissionKey: "pinned",
  tokens: [],
  sealPool: {
    chainId: 1,
    deploymentBlock: 0,
    pool,
    weth,
    depositAdapter: adapter,
    positions: [listed],
  },
};
// Next base fee 9 wei, tip 1 wei. Only the base doubles at signing.
const expected = (800_000n * 10n * 13n) / 10n;
const maximum = (800_000n * 19n * 13n) / 10n;

const reads = new Interface([
  "function balanceOf(address) view returns(uint256)",
  "function allowance(address,address) view returns(uint256)",
  "function totalShares(uint256) view returns(uint256)",
  "function nonces(address) view returns(uint256)",
]);

function openWallet() {
  const provider = new JsonRpcProvider(config.rpcUrl, 1, {
    staticNetwork: true,
  });
  onTestFinished(() => {
    provider.destroy();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });
  vi.mocked(accountRpc).mockReturnValue(provider);
  vi.spyOn(provider, "send").mockImplementation(async (method) => {
    expect(method).toBe("eth_feeHistory");
    return { reward: [["0x1"]], gasUsedRatio: [0.5] };
  });
  const funding = owner.connect(provider);
  const approve = vi.spyOn(funding, "signTypedData");
  const sdk = new PositionWallet({
    chainId: 1n,
    pool,
    deploymentBlock: 0,
    rpc: provider,
    positions: [listed],
    words,
    helpers,
    prove: nodeProve(helpers),
    save: async () => {},
  });
  const wallet = new SealAccountWallet(sdk, provider);
  const note = sdk.prepareDepositNote();
  vi.spyOn(sdk, "prepareDepositNote").mockReturnValue(note);

  return { provider, funding, approve, wallet, note };
}

async function signedQuote(
  amount: bigint,
  fee: bigint,
  cap: bigint,
  deadline: number,
) {
  const quote = {
    owner: owner.address,
    chainId: "1",
    adapter,
    executor: executor.address,
    position: position.id,
    amount: String(amount),
    maxFee: String(cap),
    nonce: "7",
    deadline: String(deadline),
    networkCost: {
      pricing: "network-budget-plus-service",
      feeTokenAmount: String(fee),
      totalWei: String(fee),
    },
    signature: "",
  };
  quote.signature = await signer.signTypedData(
    domain,
    { Quote: [{ name: "quote", type: "bytes32" }] },
    {
      quote: keccak256(toUtf8Bytes(JSON.stringify(quote))),
    },
  );
  return quote;
}

const hash = toBeHex(9, 32);
function sponsoredReceipt(
  provider: JsonRpcProvider,
  amount: bigint,
  fee: bigint,
) {
  const event = DEPOSIT_ADAPTER.encodeEventLog("SponsoredDeposit", [
    owner.address,
    position.id,
    executor.address,
    amount,
    fee,
    amount - fee,
    toBeHex(3, 32),
    ZeroHash,
  ]);
  const receipt = { status: 1, from: executor.address, waits: 0 };
  vi.spyOn(provider, "getTransactionReceipt").mockImplementation(
    async (sent) => {
      expect(sent).toBe(hash);
      if (receipt.waits > 0) {
        receipt.waits--;
        return null;
      }
      const block = { blockHash: toBeHex(10, 32), blockNumber: 34 };
      return new TransactionReceipt(
        {
          status: receipt.status,
          ...block,
          hash,
          from: receipt.from,
          to: adapter,
          index: 0,
          contractAddress: null,
          root: null,
          gasPrice: 10n,
          gasUsed: 800_000n,
          cumulativeGasUsed: 800_000n,
          type: 2,
          logsBloom: toBeHex(0, 256),
          logs: [
            {
              ...block,
              address: adapter,
              ...event,
              transactionHash: hash,
              transactionIndex: 0,
              index: 0,
              removed: false,
            },
          ],
        },
        provider,
      );
    },
  );
  return receipt;
}

function serveRelayer(
  provider: JsonRpcProvider,
  quote: Awaited<ReturnType<typeof signedQuote>>,
  request: DepositRequest,
  fee: bigint,
) {
  const id = depositDigest(1, adapter, request);
  const tuple = depositRequestTuple(request);
  const poll = vi.fn(() => Response.json({ status: "submitted" }));
  const submit = vi.fn(
    (body: {
      request: DepositRequest;
      signature: string;
      permitSignature: string;
    }) => {
      expect(body.request).toEqual(request);
      expect(recoverAddress(id, body.signature)).toBe(owner.address);
      expect(body.permitSignature).toBe("0x");
      const data = DEPOSIT_ADAPTER.encodeFunctionData("deposit", [
        tuple,
        fee,
        body.signature,
        "0x",
      ]);
      vi.spyOn(provider, "getTransaction").mockResolvedValue({
        to: adapter,
        data,
        value: 0n,
      } as TransactionResponse);
      return Response.json({ id, status: "submitted", transactionHash: hash });
    },
  );
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    switch (url) {
      case config.relayerUrl + "relay/info":
        return Response.json({
          stack: "hash-based",
          chainId: "1",
          pool,
          relayer: executor.address,
          submissionKey: "pinned",
          quoteSigner: { address: signer.address, certificate },
        });
      case config.relayerUrl + "relay/deposits/quote":
        expect(JSON.parse(String(init?.body))).toEqual({
          owner: owner.address,
          position: position.id,
          amount: quote.amount,
        });
        return Response.json(quote);
      case config.relayerUrl + "relay/deposits/" + id:
        return poll();
      case config.relayerUrl + "relay/deposits":
        return submit(JSON.parse(String(init?.body)));
      default:
        throw new Error("Unexpected relay request");
    }
  });
  return { submit, poll };
}

async function fixture(
  {
    fee = expected,
    cap = maximum,
    signedCap = maximum,
    amount = 10n * maximum,
    deadline = 100_300,
    balance = 10n * maximum,
    allowance = 10n * maximum,
  } = {},
  receiptFee?: bigint,
) {
  const { provider, funding, approve, wallet, note } = openWallet();
  const quote = await signedQuote(amount, fee, cap, deadline);
  const request: DepositRequest = {
    ...note,
    owner: owner.address,
    position: position.id,
    amount: String(amount),
    minShares: String(((amount - signedCap) * 995n) / 1000n),
    memoHash: ZeroHash,
    executor: executor.address,
    maxFee: String(signedCap),
    nonce: "7",
    deadline: String(deadline),
  };
  const id = depositDigest(1, adapter, request);
  const tuple = depositRequestTuple(request);
  const chain = { nonce: 7n, digest: id };
  vi.spyOn(provider, "call").mockImplementation(async ({ data, blockTag }) => {
    if (data === DEPOSIT_ADAPTER.encodeFunctionData("depositDigest", [tuple]))
      return chain.digest;
    const call = reads.parseTransaction({ data: data! });
    switch (call?.name) {
      case "balanceOf":
        return toBeHex(balance, 32);
      case "allowance":
        return toBeHex(allowance, 32);
      case "nonces":
        return toBeHex(chain.nonce, 32);
      case "totalShares":
        expect(blockTag).toBe(33);
        return ZeroHash;
      default:
        throw new Error("Unexpected contract read");
    }
  });
  const receipt = sponsoredReceipt(provider, amount, receiptFee ?? fee);
  const { submit, poll } = serveRelayer(provider, quote, request, fee);
  const review = (asset: PoolPosition = position) =>
    reviewSealSponsoredDeposit(config, wallet, funding, asset, amount);
  const progress = vi.fn();
  const execute = (
    terms: Awaited<ReturnType<typeof review>>,
    active = funding,
  ) => executeSealSponsoredDeposit(config, wallet, active, terms, progress);
  return { review, execute, approve, submit, poll, progress, chain, receipt };
}

it("directs native deposits to the wallet before requesting a quote", async () => {
  const { review } = await fixture();
  const network = vi.spyOn(globalThis, "fetch");
  await expect(
    review({
      ...position,
      underlying: ZeroAddress,
      symbol: "ETH",
      id: ZeroHash,
    }),
  ).rejects.toThrow(/wallet deposit/);
  expect(network).not.toHaveBeenCalled();
});

it("requires a fresh review after the funding wallet disconnects", async () => {
  const { review, execute, submit } = await fixture();
  const disconnected = owner.connect(null);
  const sign = vi.spyOn(disconnected, "signTypedData");
  await expect(execute(await review(), disconnected)).rejects.toThrow(
    /funding wallet changed/,
  );
  expect(sign).not.toHaveBeenCalled();
  expect(submit).not.toHaveBeenCalled();
});

it("reviews the maximum, signs those terms and accepts a receipt at the expected fee", async () => {
  const { review, execute, approve, submit, progress } = await fixture();
  const terms = await review();
  expect(terms).toMatchObject({
    expectedFee: expected,
    highFee: false,
    fee: maximum,
    credited: 9n * maximum,
    minShares: (9n * maximum * 995n) / 1000n,
  });
  expect(approve).not.toHaveBeenCalled();
  await expect(execute(terms)).resolves.toEqual({ transactionHash: hash });
  expect(approve).toHaveBeenCalledOnce();
  expect(submit).toHaveBeenCalledOnce();
  expect(progress.mock.calls.map(([, stage]) => stage)).toEqual([
    "sign",
    "submit",
    "pickup",
    "confirm",
    "balance",
  ]);
});

it.each([expected * 10n, 10n * maximum - 1n])(
  "caps gas headroom at a tenth of the deposit for amount %s",
  async (amount) => {
    const signedCap = amount / 10n;
    const { review, execute, submit } = await fixture({ amount, signedCap });
    const terms = await review();
    expect(terms.quote.maxFee).toBe(String(maximum));
    expect(terms).toMatchObject({
      expectedFee: expected,
      highFee: false,
      fee: signedCap,
      credited: amount - signedCap,
      minShares: ((amount - signedCap) * 995n) / 1000n,
    });
    await expect(execute(terms)).resolves.toEqual({ transactionHash: hash });
    expect(submit).toHaveBeenCalledOnce();
  },
);

it("requires confirmation above a tenth and never adds a gas buffer to that fee", async () => {
  const amount = expected * 10n - 1n;
  const { review, execute, submit } = await fixture({
    amount,
    signedCap: expected,
  });
  const terms = await review();
  expect(terms).toMatchObject({
    highFee: true,
    expectedFee: expected,
    fee: expected,
    credited: amount - expected,
  });
  await expect(execute(terms)).resolves.toEqual({ transactionHash: hash });
  expect(submit).toHaveBeenCalledOnce();
});

it("rejects a receipt above the owner's cap even inside the original quote", async () => {
  const { review, execute } = await fixture(
    { amount: expected * 10n, signedCap: expected },
    expected + 1n,
  );
  await expect(execute(await review())).rejects.toThrow(/does not match/);
});

it.each([
  [{ fee: expected + 1n }, /independently calculated limit/],
  [{ cap: maximum + 1n }, /independently calculated limit/],
  [{ cap: expected - 1n }, /invalid deposit costs/],
  [{ amount: maximum }, /invalid deposit costs/],
  [{ balance: maximum * 10n - 1n }, /wallet holds less/],
  [{ allowance: 0n }, /Permit not possible with WETH/],
  [{ deadline: 100_000 }, /expired deposit quote/],
  [{ deadline: 103_721 }, /invalid or expired/],
] as const)(
  "checks the signed quote before prompting the owner for %o",
  async (options, message) => {
    const { review, approve, submit } = await fixture(options);
    await expect(review()).rejects.toThrow(message);
    expect(approve).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
  },
);

it("requires a fresh review when only 30 seconds remain", async () => {
  const { review, execute, approve } = await fixture({ deadline: 100_030 });
  await expect(execute(await review())).rejects.toThrow(/quote expired/);
  expect(approve).not.toHaveBeenCalled();
});

it("checks the current deposit nonce again before signing", async () => {
  const { review, execute, chain, approve } = await fixture();
  const terms = await review();
  chain.nonce++;
  await expect(execute(terms)).rejects.toThrow(/nonce changed/);
  expect(approve).not.toHaveBeenCalled();
});

it("reports a reverted receipt even after a successful submission", async () => {
  const { review, execute, receipt, progress } = await fixture();
  receipt.status = 0;
  await expect(execute(await review())).rejects.toThrow(/reverted onchain/);
  expect(progress.mock.calls.at(-1)?.[1]).toBe("confirm");
});

it("offers a wallet deposit only for explicit unavailability", () => {
  for (const error of [
    "unsupported_position",
    "deposits_off",
    "deposits_unavailable",
  ]) {
    expect(depositSponsorshipUnavailable({ body: { error } })).toBe(true);
  }
  expect(depositSponsorshipUnavailable({ body: { error: "pending" } })).toBe(
    false,
  );
  expect(depositSponsorshipUnavailable(new Error("Timeout"))).toBe(false);
});

it("checks the adapter digest before asking the owner to sign", async () => {
  const { review, execute, approve, chain } = await fixture();
  const terms = await review();
  chain.digest = ZeroHash;
  await expect(execute(terms)).rejects.toThrow(/different terms/);
  expect(approve).not.toHaveBeenCalled();
});

it("distinguishes a different submission from a job that expired before broadcast", async () => {
  const { review, execute, submit } = await fixture();
  const terms = await review();
  submit.mockReturnValueOnce(Response.json({ id: ZeroHash }));
  await expect(execute(terms)).rejects.toThrow(/different deposit/);
  submit.mockImplementationOnce(({ request }) =>
    Response.json({
      id: depositDigest(1, adapter, request),
      status: "expired",
    }),
  );
  await expect(execute(terms)).rejects.toThrow(/could not complete/);
});

it("confirms only a receipt from the reviewed executor", async () => {
  const { review, execute, receipt } = await fixture();
  receipt.from = signer.address;
  await expect(execute(await review())).rejects.toThrow(/does not match/);
});

it("follows the submitted hash across a temporary status outage", async () => {
  const { review, execute, poll, submit, receipt } = await fixture();
  const terms = await review();
  receipt.waits = 1;
  poll.mockImplementationOnce(() => {
    throw new Error("Status unavailable");
  });
  vi.useFakeTimers();
  try {
    const result = execute(terms);
    await vi.advanceTimersByTimeAsync(2100);
    await expect(result).resolves.toEqual({ transactionHash: hash });
    expect(poll).toHaveBeenCalledOnce();
    expect(submit).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
});

it("leaves a broadcast deposit pending after the three-minute wait", async () => {
  const { review, execute, submit, receipt } = await fixture();
  const terms = await review();
  receipt.waits = 100;
  vi.useFakeTimers();
  try {
    const result = expect(execute(terms)).rejects.toThrow(/still pending/);
    await vi.advanceTimersByTimeAsync(181_000);
    await result;
    expect(submit).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
});

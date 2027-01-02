import {
  AbiCoder,
  Contract,
  Interface,
  Signature,
  TypedDataEncoder,
  dataLength,
  getAddress,
  isHexString,
  keccak256,
  type Provider,
  type Signer,
} from "ethers";
import {
  POOL_MARGIN,
  PUBLIC_MARGIN,
  marketClient,
  relayClient,
  type MarginGasRequest,
  type MarginGasQuote,
  type MarginSponsor,
} from "@seal-pool/sdk/stark";
import { readRelayQuote } from "../relayer-read.ts";
import { signedRelayerQuote } from "../relayer-quote.ts";
import { PaymentCancelledError } from "../wallet-errors.ts";
import type { MarginMarket } from "./quotes.ts";
import type {
  MarginDeployment,
  MarginNetwork,
} from "../../../shared/margin-markets.ts";

const tokenAbi = [
  "function name() view returns (string)",
  "function DOMAIN_SEPARATOR() view returns (bytes32)",
  "function balanceOf(address) view returns (uint256)",
];
export const MARGIN_SPONSOR = new Interface([
  "function USDC() view returns(address)",
  "function WALLET_ADAPTER() view returns(address)",
  "function POOL_ADAPTER() view returns(address)",
  "function open(bytes opening,address payer,uint256 fee,uint8 v,bytes32 r,bytes32 s)",
]);

const paymentTypes = {
  ReceiveWithAuthorization: [
    { name: "from", type: "address" },
    { name: "to", type: "address" },
    { name: "value", type: "uint256" },
    { name: "validAfter", type: "uint256" },
    { name: "validBefore", type: "uint256" },
    { name: "nonce", type: "bytes32" },
  ],
};

export function sponsoredCost(gasUsdc: bigint) {
  return (gasUsdc * 110n + 99n) / 100n;
}

/** Bind this one USDC payment to the exact adapter call and the executor.
 * EIP-3009 also binds token, chain, payer, recipient, amount and expiry. */
export function paymentNonce(executor: string, openingHash: string) {
  return keccak256(
    AbiCoder.defaultAbiCoder().encode(
      ["address", "bytes32"],
      [executor, openingHash],
    ),
  );
}

export async function checkSponsor(
  rpc: Provider,
  network: MarginNetwork,
  deployment: MarginDeployment,
) {
  const { sponsor, walletAdapter, poolAdapter, codeHashes } = deployment;
  const contract = new Contract(sponsor, MARGIN_SPONSOR, rpc);
  const [code, usdc, wallet, seal] = await Promise.all([
    rpc.getCode(sponsor),
    contract.USDC(),
    contract.WALLET_ADAPTER(),
    contract.POOL_ADAPTER(),
  ]);
  if (
    keccak256(code) !== codeHashes[sponsor] ||
    usdc !== network.USDC ||
    wallet !== walletAdapter ||
    seal !== poolAdapter
  )
    throw new Error("The margin sponsor does not match this deployment.");
}

/** Only the digest and gas estimate leave for the relayer before consent.
 * The estimator cannot consume an unsigned USDC authorization. Include its
 * transfer, nonce storage, reimbursement and wrapper overhead separately. */
export async function estimateOpening(
  rpc: Provider,
  deployment: MarginDeployment,
  payer: string,
  call: { to: string; data: string },
) {
  const wallet = call.to === deployment.walletAdapter;
  if (!wallet && call.to !== deployment.poolAdapter)
    throw new Error("Unknown margin adapter.");
  const [action] = (wallet ? PUBLIC_MARGIN : POOL_MARGIN).decodeFunctionData(
    wallet ? "execute" : "fund",
    call.data,
  );
  if (
    action.relayer !== deployment.sponsor ||
    action.relayerFee !== 0n ||
    (action.operation !== 0n && action.operation !== 7n) ||
    action.nonce !== 0n
  )
    throw new Error("Only new positions can use a USDC gas payment.");
  const estimate = await rpc.estimateGas({ ...call, from: deployment.sponsor });
  const request: MarginGasRequest = {
    payer: getAddress(payer),
    openingHash: keccak256(call.data),
    gas: Number((estimate * 1035n) / 1000n) + 100_000,
    size: dataLength(call.data),
  };
  return { request, deadline: Number(action.deadline) };
}

export async function signGasPayment(
  rpc: Provider,
  signer: Signer,
  network: MarginNetwork,
  deployment: MarginDeployment,
  request: MarginGasRequest,
  executor: string,
  fee: bigint,
  deadline: number,
) {
  const token = new Contract(network.USDC, tokenAbi, rpc);
  const [owner, balance, name, separator, chain, block] = await Promise.all([
    signer.getAddress(),
    token.balanceOf(request.payer),
    token.name(),
    token.DOMAIN_SEPARATOR(),
    rpc.getNetwork(),
    rpc.getBlock("latest"),
  ]);
  if (
    owner !== request.payer ||
    !block ||
    deadline <= block.timestamp ||
    fee <= 0n ||
    !isHexString(request.openingHash, 32)
  )
    throw new Error("Review the position again.");
  if (balance < fee) throw new Error("Insufficient wallet USDC for gas.");
  const domain = {
    name,
    version: "2",
    chainId: chain.chainId,
    verifyingContract: network.USDC,
  };
  if (TypedDataEncoder.hashDomain(domain) !== separator)
    throw new Error(
      "The USDC authorization domain does not match this network.",
    );
  return Signature.from(
    await signer.signTypedData(domain, paymentTypes, {
      from: owner,
      to: deployment.sponsor,
      value: fee,
      validAfter: 0,
      validBefore: deadline,
      nonce: paymentNonce(executor, request.openingHash),
    }),
  ).serialized;
}

export interface GasPayment {
  networkUsdc: bigint;
  fee: bigint;
  expiresAt: number;
}
export type ConfirmGas = (payment: GasPayment) => Promise<boolean>;

const uint = (value: unknown): value is string =>
  typeof value === "string" && /^[1-9][0-9]{0,76}$/.test(value);

export function checkGasQuote(
  q: MarginGasQuote,
  request: MarginGasRequest,
  chainId: number,
  deployment: MarginDeployment,
  market: MarginMarket,
  ceilingWei: bigint,
  now: number,
) {
  const { WETH, USDC } = market.reserves;
  if (
    q.chainId !== String(chainId) ||
    getAddress(q.sponsor) !== deployment.sponsor ||
    getAddress(q.usdc) !== market.network.USDC ||
    getAddress(q.payer) !== request.payer ||
    q.openingHash !== request.openingHash ||
    q.gas !== request.gas ||
    q.size !== request.size ||
    !Number.isSafeInteger(q.expiresAt) ||
    q.expiresAt <= now ||
    q.expiresAt > now + 180 ||
    !uint(q.networkUsdc) ||
    !uint(q.networkWei) ||
    !uint(q.fee) ||
    BigInt(q.networkWei) > ceilingWei ||
    !USDC.price ||
    !WETH.price
  )
    throw new Error("The relayer returned an invalid or expired gas quote.");
  const networkUsdc = BigInt(q.networkUsdc);
  // Allow up to 5% for timing differences between the two oracle snapshots,
  // plus one micro-USDC for rounding. Check the service markup exactly.
  if (
    networkUsdc >
      1n +
        (BigInt(q.networkWei) * WETH.price * 105n) /
          (USDC.price * 10n ** 14n) ||
    sponsoredCost(networkUsdc) !== BigInt(q.fee)
  )
    throw new Error("The relayer returned invalid USDC gas costs.");
  return { networkUsdc, fee: BigInt(q.fee), expiresAt: q.expiresAt };
}

async function gasCeiling(
  rpc: Provider,
  chainId: number,
  request: MarginGasRequest,
) {
  const fees = await rpc.getFeeData();
  const price = fees.maxFeePerGas ?? fees.gasPrice;
  if (!price) throw new Error("Could not check the current gas price.");
  let ceiling = price * BigInt(request.gas);
  if (chainId === 8453) {
    const oracle = new Contract(
      "0x420000000000000000000000000000000000000F",
      [
        "function getL1FeeUpperBound(uint256) view returns(uint256)",
        "function getOperatorFee(uint256) view returns(uint256)",
      ],
      rpc,
    );
    const size = 4 + 7 * 32 + Math.ceil(request.size / 32) * 32 + 256;
    const [data, operator] = await Promise.all([
      oracle.getL1FeeUpperBound(size),
      oracle.getOperatorFee(request.gas),
    ]);
    ceiling += data + operator;
  }
  return ceiling;
}

export async function marginSponsor(
  config: {
    pool: string;
    chainId: number;
    relayerUrl?: string;
    relayerSubmissionKey?: string;
  },
  rpc: Provider,
  market: MarginMarket,
  deployment: MarginDeployment,
  owner: string,
  signer: () => Promise<Signer>,
  confirm: ConfirmGas,
): Promise<MarginSponsor> {
  const url = config.relayerUrl;
  if (!url || !config.relayerSubmissionKey || !deployment.open)
    throw new Error(
      "The intent service does not sponsor positions on this network.",
    );
  await checkSponsor(rpc, market.network, deployment);
  const request: typeof fetch = (input, init) =>
    fetch(input, {
      ...init,
      credentials: "omit",
      redirect: "error",
      referrerPolicy: "no-referrer",
      signal: init?.signal ?? AbortSignal.timeout(45_000),
    });
  const service = marketClient({ url, fetch: request });
  const relay = relayClient({
    url,
    fetch: request,
    pool: config.pool,
    chainId: BigInt(config.chainId),
  });
  return {
    address: deployment.sponsor,
    async prepare(call) {
      const { request, deadline } = await estimateOpening(
        rpc,
        deployment,
        owner,
        call,
      );
      const [info, quote, ceiling] = await Promise.all([
        relay.info(),
        readRelayQuote(() => service.marginGasQuote(request)),
        gasCeiling(rpc, config.chainId, request),
      ]);
      if (!signedRelayerQuote(info, config.relayerSubmissionKey, quote))
        throw new Error("The intent service returned an invalid gas quote.");
      const now = () => Math.floor(Date.now() / 1000);
      const cost = checkGasQuote(
        quote,
        request,
        config.chainId,
        deployment,
        market,
        ceiling,
        now(),
      );
      const expiresAt = Math.min(cost.expiresAt, deadline);
      const accepted = await confirm({ ...cost, expiresAt });
      if (now() >= expiresAt)
        throw new Error("This quote expired. Review the position again.");
      if (!accepted)
        throw new PaymentCancelledError("USDC gas payment cancelled.");
      const authorization = await signGasPayment(
        rpc,
        await signer(),
        market.network,
        deployment,
        request,
        quote.executor,
        cost.fee,
        deadline,
      );
      return async () => {
        if (now() >= expiresAt)
          throw new Error("This quote expired. Review the position again.");
        const result = await service.submitMargin({
          quote,
          opening: call.data,
          authorization,
        });
        if (!isHexString(result.transactionHash, 32))
          throw new Error("The relayer did not return a transaction hash.");
        return result;
      };
    },
  };
}

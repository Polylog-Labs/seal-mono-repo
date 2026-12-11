import {
  Contract,
  Signature,
  ZeroHash,
  isAddress,
  keccak256,
  toUtf8Bytes,
  verifyTypedData,
  type Signer,
} from "ethers";
import {
  DEPOSIT_ADAPTER,
  depositDigest,
  depositRequestTuple,
  marketClient,
  relayClient,
  signDeposit,
  signDepositPermit,
  type DepositRequest,
} from "@seal-pool/sdk/stark";
import type { PoolPosition } from "./types";
import { checkMainnetFee } from "./relay-fee-ceiling";
import { en } from "../../shared/i18n/core";
import type { SponsoredDepositStage } from "./deposit-stages";
import { viaRelayer } from "./errors";
import { detectPermit, PERMIT_DETECTION } from "./permit-detection";
import { accountRpc, latestBlock } from "./rpc";
import type { SealAccountWallet } from "./seal-account";
import {
  depositMinimumShares,
  sponsoredDepositAmounts,
} from "./sponsored-deposit";
import type { Config } from "./types";
import { previewDeposit } from "./vault-math";

const tokenAbi = [
  "function balanceOf(address) view returns(uint256)",
  "function allowance(address,address) view returns(uint256)",
];
const quoteDomain = { name: "SEAL Relayer", version: "1" };
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const uint = (value: unknown): value is string =>
  typeof value === "string" && /^(?:0|[1-9]\d{0,77})$/.test(value);

/**
 * A deposit quote's cap against the fee it expects to charge. The relayer prices the cap at the
 * gas price it signs with, at most twice the next block's, so a cap is never below the fee nor
 * above twice it: anything else asks the owner to sign more than gas can cost.
 */
export function depositFeeCapAccepted(expected: bigint, cap: bigint) {
  return expected > 0n && expected <= cap && cap <= 2n * expected;
}

export function depositSponsorshipUnavailable(failure: unknown) {
  const code = (failure as { body?: { error?: string } } | null)?.body?.error;
  return (
    code === "unsupported_position" ||
    code === "deposits_off" ||
    code === "deposits_unavailable"
  );
}

function depositMarket(config: Config) {
  if (!config.relayerUrl || !config.sealPool?.depositAdapter)
    throw new Error(
      "The intent service does not sponsor deposits on this network.",
    );
  return marketClient({
    url: config.relayerUrl,
    fetch: (input, init) =>
      fetch(input, {
        ...init,
        credentials: "omit",
        redirect: "error",
        referrerPolicy: "no-referrer",
        signal: AbortSignal.timeout(20_000),
      }),
  });
}

export async function reviewSealSponsoredDeposit(
  config: Config,
  wallet: SealAccountWallet,
  signer: Signer,
  position: PoolPosition,
  amount: bigint,
) {
  const adapter = config.sealPool?.depositAdapter;
  const ownerReader = signer.provider;
  if (
    !adapter ||
    !config.relayerUrl ||
    !ownerReader ||
    BigInt(position.underlying) === 0n
  )
    throw new Error("This asset requires a wallet deposit.");
  const owner = await signer.getAddress();
  const market = depositMarket(config);
  const rpc = accountRpc(config);
  const token = new Contract(position.underlying, tokenAbi, ownerReader);
  const contract = new Contract(adapter, DEPOSIT_ADAPTER, ownerReader);
  const relay = relayClient({
    url: config.relayerUrl,
    pool: wallet.options.pool,
    chainId: BigInt(config.chainId),
  });
  const [info, quote, balance, allowance, nonce, block] = await Promise.all([
    viaRelayer(() => relay.info()),
    viaRelayer(() =>
      market.depositQuote({ owner, position: position.id, amount }),
    ),
    token.balanceOf(owner) as Promise<bigint>,
    token.allowance(owner, adapter) as Promise<bigint>,
    contract.nonces(owner) as Promise<bigint>,
    latestBlock(rpc),
  ]);
  const attestation = (
    info as typeof info & {
      quoteSigner?: { address: string; certificate: string };
    }
  ).quoteSigner;
  if (
    info.submissionKey !== config.relayerSubmissionKey ||
    !isAddress(quote.executor) ||
    !same(quote.executor, info.relayer) ||
    !same(quote.adapter, adapter) ||
    !same(String(quote.owner), owner) ||
    !same(quote.position, position.id) ||
    quote.chainId !== String(config.chainId) ||
    quote.amount !== String(amount) ||
    quote.nonce !== String(nonce) ||
    !uint(quote.maxFee) ||
    !uint(quote.deadline) ||
    BigInt(quote.deadline) <= BigInt(block.timestamp) ||
    BigInt(quote.deadline) > BigInt(block.timestamp) + 3720n ||
    !attestation ||
    !quote.signature ||
    !same(
      verifyTypedData(
        quoteDomain,
        {
          QuoteSigner: [
            { name: "executor", type: "address" },
            { name: "signer", type: "address" },
          ],
        },
        { executor: quote.executor, signer: attestation.address },
        attestation.certificate,
      ),
      quote.executor,
    ) ||
    !same(
      verifyTypedData(
        quoteDomain,
        { Quote: [{ name: "quote", type: "bytes32" }] },
        {
          quote: keccak256(
            toUtf8Bytes(JSON.stringify({ ...quote, signature: "" })),
          ),
        },
        quote.signature,
      ),
      attestation.address,
    )
  )
    throw new Error(
      "The intent service returned an invalid or expired deposit quote.",
    );
  const networkCost = quote.networkCost as
    | { pricing?: unknown; feeTokenAmount?: unknown; totalWei?: unknown }
    | undefined;
  if (
    networkCost?.pricing !== "network-budget-plus-service" ||
    !uint(networkCost.feeTokenAmount) ||
    !uint(networkCost.totalWei) ||
    !depositFeeCapAccepted(
      BigInt(networkCost.feeTokenAmount),
      BigInt(quote.maxFee),
    )
  )
    throw new Error("The intent service returned invalid deposit costs.");
  if (balance < amount)
    throw new Error(
      `Your wallet holds less than this amount of ${position.symbol}.`,
    );
  // The cap the owner signs. The relayer charges the fee of the moment it sends the deposit,
  // never more than this; `expectedFee` is that fee if gas holds.
  const fee = BigInt(quote.maxFee);
  const expectedFee = BigInt(networkCost.feeTokenAmount);
  await checkMainnetFee(config, "deposit", position.id, {
    expected: expectedFee,
    maximum: fee,
  });
  const { credited } = sponsoredDepositAmounts(amount, fee);
  if (fee * 10n > amount)
    throw new Error(
      "The intent service fee is more than 10% of this deposit. Deposit more, or pay gas from your wallet.",
    );
  const permit =
    allowance < amount
      ? await detectPermit(
          ownerReader,
          config.chainId,
          position.underlying,
          owner,
          config.tokens.find((token) =>
            same(token.address, position.underlying),
          )?.permit,
        )
      : undefined;
  if (allowance < amount && !permit)
    throw new Error(
      position.symbol === "WETH"
        ? en("Permit not possible with WETH")
        : en`${position.symbol} requires an existing approval or a wallet deposit.`,
    );
  const minShares = depositMinimumShares(
    await previewDeposit(wallet, position.id, credited, {
      blockTag: block.number,
    }),
  );
  return {
    quote,
    position,
    owner,
    amount,
    fee,
    expectedFee,
    credited,
    minShares,
    permit,
  };
}

export async function executeSealSponsoredDeposit(
  config: Config,
  wallet: SealAccountWallet,
  signer: Signer,
  review: Awaited<ReturnType<typeof reviewSealSponsoredDeposit>>,
  progress: (message: string, stage: SponsoredDepositStage) => void,
) {
  const { quote, position, owner, amount, minShares, permit } = review;
  const rpc = accountRpc(config);
  const funding = signer.provider;
  if (!funding || !same(await signer.getAddress(), owner))
    throw new Error("Your funding wallet changed. Review the deposit again.");
  const block = await latestBlock(rpc);
  if (BigInt(quote.deadline) <= BigInt(block.timestamp) + 30n)
    throw new Error("The deposit quote expired. Review the deposit again.");
  const adapter = new Contract(quote.adapter, DEPOSIT_ADAPTER, funding);
  if (String(await adapter.nonces(owner)) !== quote.nonce)
    throw new Error("Your deposit nonce changed. Review the deposit again.");
  const note = wallet.sdk.prepareDepositNote();
  if (note.hint === ZeroHash)
    throw new Error("The deposit recovery hint is missing.");
  const request: DepositRequest = {
    owner,
    position: position.id,
    amount: String(amount),
    ...note,
    minShares: String(minShares),
    memoHash: ZeroHash,
    executor: quote.executor,
    maxFee: quote.maxFee,
    nonce: quote.nonce,
    deadline: quote.deadline,
  };
  const tuple = depositRequestTuple(request);
  const id = depositDigest(config.chainId, quote.adapter, request);
  if ((await adapter.depositDigest(tuple)) !== id)
    throw new Error("The deposit adapter signs different terms. Reload SEAL.");
  progress(en("Sign the deposit in your wallet. Signing uses no gas."), "sign");
  const signature = Signature.from(
    await signDeposit(signer, config.chainId, quote.adapter, request),
  ).serialized;
  let permitSignature = "0x";
  if (permit) {
    progress(
      en`Sign the ${position.symbol} spending permit. This signature uses no gas.`,
      "sign",
    );
    const permitNonce = await new Contract(
      position.underlying,
      PERMIT_DETECTION,
      funding,
    ).nonces(owner);
    permitSignature = Signature.from(
      await signDepositPermit(
        signer,
        config.chainId,
        quote.adapter,
        position.underlying,
        permit,
        request,
        permitNonce,
      ),
    ).serialized;
  }
  const market = depositMarket(config);
  progress(en("Handing the signed deposit to the intent service."), "submit");
  let job = await viaRelayer(() =>
    market.submitDeposit({ request, signature, permitSignature }),
  );
  if (!same(job.id, id))
    throw new Error("The intent service returned a different deposit.");
  progress(en("The intent service accepted your signed deposit."), "pickup");
  const until = Date.now() + 180_000;
  // A deposit once sent is judged by its own receipt: a status the relayer reports later can lag
  // behind the chain, or lose the hash it gave.
  let sent: string | undefined;
  while (Date.now() < until) {
    sent = job.transactionHash || sent;
    const receipt = sent ? await funding.getTransactionReceipt(sent) : null;
    if (!receipt && (job.status === "failed" || job.status === "expired"))
      throw new Error(
        "The intent service could not complete this deposit. Review a new quote.",
      );
    if (sent) {
      progress(en("Waiting for the sponsored deposit to confirm."), "confirm");
      if (receipt?.status === 0)
        throw new Error("The sponsored deposit reverted onchain.");
      if (receipt?.status === 1) {
        const approved = receipt.logs.some((log) => {
          if (!same(log.address, quote.adapter)) return false;
          const event = DEPOSIT_ADAPTER.parseLog(log);
          return (
            event?.name === "SponsoredDeposit" &&
            same(event.args.owner, owner) &&
            same(event.args.executor, quote.executor) &&
            event.args.position === BigInt(position.id) &&
            event.args.amount === amount &&
            event.args.fee <= BigInt(quote.maxFee) &&
            event.args.shares >= minShares
          );
        });
        const transaction = await funding.getTransaction(receipt.hash);
        const call =
          transaction && DEPOSIT_ADAPTER.parseTransaction(transaction);
        if (
          !approved ||
          !transaction?.to ||
          !same(transaction.to, quote.adapter) ||
          !same(receipt.from, quote.executor) ||
          call?.name !== "deposit" ||
          call.args[0].precommitment !== note.precommitment ||
          call.args[0].nonce !== BigInt(quote.nonce)
        )
          throw new Error(
            "The intent service transaction does not match your signed deposit.",
          );
        progress(
          en("Your deposit confirmed. Updating your private balance."),
          "balance",
        );
        return { transactionHash: receipt.hash };
      }
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 2000));
    const next = await market.deposit(id).catch(() => undefined);
    if (next) job = { ...job, ...next };
  }
  throw new Error(
    "The sponsored deposit is still pending. Check its status before retrying.",
  );
}

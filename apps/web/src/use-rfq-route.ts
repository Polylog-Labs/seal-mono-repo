import { checkMainnetRfqFee } from "./relay-fee-ceiling";
import { useEffect, useMemo, useRef, useState } from "react";
import { FetchRequest, JsonRpcProvider, type Signer } from "ethers";
import type { RfqStage } from "./rfq-route";
import {
  InsufficientSharesError,
  NeedsConsolidationError,
  rfqTakerLeg,
  checkRfqLeg,
  type RfqQuote,
} from "@seal-pool/sdk/stark";
import { previewDeposit, previewRedeem } from "./vault-math";
import { checkHostedQuote, finishRfqTrade, readMakerLeg } from "./hosted-rfq";
import {
  chosenMakers,
  makerFit,
  makerPair,
  offerLive,
  pickMakers,
  pickedOffer,
  readMakerChoice,
  saveMakerChoice,
  refusalCounts,
  rfqReference,
  rfqSizeBucket,
  RFQ_QUOTE_TIMEOUT_MS,
  usableUntil,
  type ListedMaker,
  type MakerChoice,
  type MakerOffer,
  type QuoteDisplay,
} from "./rfq-route";
import {
  advanceRfqProgress,
  failRfqProgress,
  setRfqProgress,
  rfqProgressRunning,
  startRfqProgress,
  updateRfqProgress,
  useRfqProgress,
} from "./rfq-progress";
import { quoteIntent } from "./ethereum-intent-routing";
import { quoteBestOutput, swapQuoter } from "./position-swap-quote";
import { sealMarketClient } from "./seal-market";
import { accountRpc } from "./rpc";
import { RFQ_STALL_MS, relayerEndpoints } from "./relayer-pool";
import type { SealAccountWallet } from "./seal-account";
import type { Config, Session } from "./types";

/** What the Private quotes tab asks makers for: the ticket's amount, as it stands. */
export type DarkPoolSale = {
  sellPosition: string;
  /** Preferred first: the ticket's choice, then the token's other position. */
  buyPositions: string[];
  /** Units of the sold token. */
  assets: bigint;
};

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/**
 * The Swap tab's market quote for the asked size, in buy-token units: what max slippage is
 * measured against. Undefined without a quoter, when the pool can't answer, or after the makers'
 * own timeout, so a slow node never holds up the quotes.
 */
function marketQuote(
  config: Config,
  asked: DarkPoolSale,
): Promise<bigint | undefined> {
  const positions = config.walletDeployment?.positions ?? [];
  const token = (id: string) =>
    positions.find((p) => same(p.id, id))?.underlying;
  const sell = token(asked.sellPosition);
  const buy = token(asked.buyPositions[0]);
  const quoter = swapQuoter(config, sell, buy);
  if (!quoter || !sell || !buy) return Promise.resolve(undefined);
  const read = async () => {
    const fork = config.local ? config.fork : undefined;
    if (!fork?.marketRpcUrl)
      // Compare gross output before the separately disclosed network charge.
      return quoteIntent(
        accountRpc(config),
        quoter,
        sell,
        buy,
        asked.assets,
        () => 0n,
      );
    const request = new FetchRequest(fork.marketRpcUrl);
    request.timeout = RFQ_QUOTE_TIMEOUT_MS;
    const rpc = new JsonRpcProvider(request, fork.chainId, {
      staticNetwork: true,
      batchMaxCount: 1,
    });
    try {
      return await quoteBestOutput(
        {
          provider: rpc,
          call: (tx) => rpc.call({ ...tx, blockTag: fork.blockNumber }),
        },
        quoter,
        sell,
        buy,
        asked.assets,
      );
    } finally {
      rpc.destroy();
    }
  };
  return Promise.race([
    read().then(
      (best) => best?.amountOut,
      () => undefined,
    ),
    new Promise<undefined>((done) =>
      setTimeout(() => done(undefined), RFQ_QUOTE_TIMEOUT_MS),
    ),
  ]);
}

type Desk = ListedMaker & { url: string };
/** `notes`: what the leg spends, named when it was asked (`rfqReceive`). */
type Answer = {
  offer: MakerOffer;
  quote: RfqQuote;
  desk: Desk;
  notes: readonly string[];
};
type Round = {
  key: string;
  sold?: bigint;
  answers: Answer[];
  asked: Desk[];
  display: QuoteDisplay;
};

export function useRfqRoute({
  config,
  wallet,
  session,
  enabled,
  sale,
}: {
  config: Config;
  wallet?: SealAccountWallet;
  session?: Session;
  enabled: boolean;
  sale?: DarkPoolSale;
}) {
  const adapter = config.sealPool?.rfqAdapter;
  const endpoints = useMemo(() => relayerEndpoints(config), [config]);
  const [directory, setDirectory] = useState({
    loaded: false,
    desks: [] as Desk[],
  });
  useEffect(() => {
    let live = true;
    setDirectory({ loaded: false, desks: [] });
    if (!enabled || !adapter) return;
    async function refresh() {
      const results = await Promise.allSettled(
        endpoints.map(async ({ url }) => {
          const market = sealMarketClient(
            url,
            AbortSignal.timeout(RFQ_QUOTE_TIMEOUT_MS),
          );
          const { makers } = await market.rfqMakers();
          // The hosted quote endpoint selects its own maker. Only a single-desk endpoint can
          // honor a choice of maker before the amount and pair are disclosed.
          if (makers.length !== 1) return;
          const [m] = makers;
          if (!/^[a-z\d_-]{1,32}$/i.test(m.id)) return;
          return {
            url,
            maker: m.id,
            pairs: m.pairs,
            minShares: BigInt(m.minShares),
            maxShares: BigInt(m.maxShares),
          };
        }),
      );
      const unique = new Map<string, Desk>();
      for (const r of results) {
        if (
          r.status === "fulfilled" &&
          r.value &&
          !unique.has(r.value.maker.toLowerCase())
        )
          unique.set(r.value.maker.toLowerCase(), r.value);
      }
      if (live) setDirectory({ loaded: true, desks: [...unique.values()] });
    }
    void refresh();
    const timer = setInterval(refresh, 60_000);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, [endpoints, enabled, adapter]);
  const [choice, select] = useState<MakerChoice>(() => readMakerChoice(config));
  const setChoice = (c: MakerChoice) => {
    saveMakerChoice(config, c);
    select(c);
  };
  const refusals = refusalCounts(session?.vault.rfqRefusals);
  const [makersOpen, setMakersOpen] = useState(false);
  const [walletFallback, setWalletFallback] = useState(false);
  const [picked, pick] = useState<string>();
  const [round, setRound] = useState<Round>();
  const [asking, setAsking] = useState(false);
  const serial = useRef(0);
  const key =
    sale &&
    JSON.stringify([
      config.chainId,
      adapter,
      config.relayerUrl,
      wallet?.paymentAddress(),
      sale.sellPosition,
      sale.buyPositions,
      String(rfqSizeBucket(sale.assets)),
      choice,
    ]);
  useEffect(() => {
    setRound(undefined);
    setAsking(false);
    pick(undefined);
    setWalletFallback(false);
    return () => {
      serial.current++;
    };
  }, [key]);
  const current = round?.key === key ? round : undefined;
  const offers =
    current?.display.phase === "quoted" ? current.display.offers : [];
  const selected = pickedOffer(offers, picked);
  const [, refreshTime] = useState(0);
  const nextExpiry = Math.min(
    ...offers.map((o) => usableUntil(o) * 1000).filter((t) => t > Date.now()),
  );
  useEffect(() => {
    if (!Number.isFinite(nextExpiry)) return;
    const timer = setTimeout(
      () => refreshTime((t) => t + 1),
      Math.max(0, nextExpiry - Date.now() + 1),
    );
    return () => clearTimeout(timer);
  }, [nextExpiry]);

  function askAgain(renew = false) {
    if (!sale || !wallet || !key || !adapter) return;
    const asked = { ...sale, assets: rfqSizeBucket(sale.assets) };
    const previous = renew ? current : undefined;
    const generation = ++serial.current;
    const publish = (
      display: QuoteDisplay,
      answers: Answer[] = [],
      desks: Desk[] = [],
      sold?: bigint,
    ) => {
      if (serial.current === generation)
        setRound({ key, answers, asked: desks, sold, display });
    };
    setAsking(true);
    pick(undefined);
    setWalletFallback(false);
    setRound(undefined);
    void (async () => {
      const at = { blockTag: await wallet.options.provider.getBlockNumber() };
      const sold = await previewDeposit(
        wallet,
        asked.sellPosition,
        asked.assets,
        at,
      );
      const allowed =
        previous?.asked ?? chosenMakers(directory.desks, choice, refusals);
      if (!allowed.length) return publish({ phase: "none", why: "chosen" });
      const pair = makerPair(
        allowed,
        asked.sellPosition,
        asked.buyPositions,
        sold,
      );
      if (!pair) {
        const why = makerFit(
          allowed,
          asked.sellPosition,
          asked.buyPositions,
          sold,
        );
        return publish({
          phase: "none",
          why: why === "ok" ? "unanswered" : why,
        });
      }
      const desks = pickMakers(pair.makers);
      const reference =
        previous?.display.phase === "quoted"
          ? previous.display.reference
          : undefined;
      const benchmark = reference ? undefined : marketQuote(config, asked);
      // The leg's notes are picked now: desk `i` pays the owner of index `i` its first note's
      // nullifier derives (`credit.rho`), so the words rebuild what it buys and no two desks see
      // one precommitment.
      let picked: { precommitments: string[]; notes: string[] };
      try {
        picked = await wallet.sdk.rfqReceive(
          asked.sellPosition,
          sold,
          Math.max(desks.length, 1),
        );
      } catch (error) {
        if (
          error instanceof NeedsConsolidationError ||
          error instanceof InsufficientSharesError
        )
          return publish({ phase: "none", why: "notes" });
        throw error;
      }
      if (serial.current !== generation) return;
      const requests = desks.map((desk, i) => ({
        desk,
        receive: picked.precommitments[i],
      }));
      let feeRejected = false;
      const replies = await Promise.allSettled(
        requests.map(async ({ desk, receive }) => {
          const market = sealMarketClient(
            desk.url,
            AbortSignal.timeout(RFQ_QUOTE_TIMEOUT_MS),
          );
          const quote = await market.rfqQuote({
            sellPosition: asked.sellPosition,
            buyPosition: pair.buyPosition,
            sellShares: sold,
            takerPrecommitment: receive,
          });
          checkHostedQuote(
            quote,
            {
              maker: desk.maker,
              chainId: wallet.options.chainId,
              adapter,
              sellPosition: asked.sellPosition,
              buyPosition: pair.buyPosition,
              sellShares: sold,
              receive,
            },
            wallet.sdk.options.helpers,
            Math.floor(Date.now() / 1000),
          );
          try {
            await checkMainnetRfqFee(
              config,
              pair.buyPosition,
              quote.costs?.networkShares,
            );
          } catch (error) {
            feeRejected = true;
            throw error;
          }
          const buyShares = BigInt(quote.buyShares);
          const costInAssets = (shares: string) => {
            if (typeof shares !== "string" || !/^\d{1,39}$/.test(shares))
              throw new Error("Invalid maker quote costs");
            return BigInt(shares) === 0n
              ? 0n
              : previewRedeem(wallet, pair.buyPosition, BigInt(shares), at);
          };
          const [buyAssets, network, spread] = await Promise.all([
            previewRedeem(wallet, pair.buyPosition, buyShares, at),
            quote.costs && costInAssets(quote.costs.networkShares),
            quote.costs && costInAssets(quote.costs.spreadShares),
          ]);
          const offer: MakerOffer = {
            maker: desk.maker,
            buyPosition: pair.buyPosition,
            buyShares,
            buyAssets,
            feeShares: 0n,
            costs:
              network !== undefined && spread !== undefined
                ? { network, spread }
                : undefined,
            validUntil: Number(quote.validUntil),
          };
          return { quote, desk, offer, notes: picked.notes };
        }),
      );
      const answers = replies.flatMap((r) =>
        r.status === "fulfilled" && offerLive(r.value.offer) ? [r.value] : [],
      );
      if (!answers.length)
        return publish({
          phase: "none",
          why: feeRejected ? "networkFee" : "unanswered",
        });
      answers.sort((a, b) =>
        a.offer.buyAssets > b.offer.buyAssets
          ? -1
          : a.offer.buyAssets < b.offer.buyAssets
            ? 1
            : 0,
      );
      const offers = answers.map((a) => a.offer);
      publish(
        {
          phase: "quoted",
          offers,
          reference: reference ?? rfqReference(offers, await benchmark),
        },
        answers,
        desks,
        sold,
      );
    })()
      .catch(() => publish({ phase: "none", why: "unreachable" }))
      .finally(() => {
        if (serial.current === generation) setAsking(false);
      });
    return asked.assets;
  }

  const progress = useRfqProgress();
  const find = (offer: MakerOffer) =>
    current?.answers.find((a) => a.offer === offer);
  async function accept(
    offer: MakerOffer,
    onProgress: (stage: RfqStage) => void,
    fallback?: Signer,
  ) {
    const answer = find(offer);
    if (!answer || !wallet || !adapter || !offerLive(offer))
      throw new Error("This quote expired. Ask again.");
    const { quote, desk, notes } = answer;
    const deadline = Number(quote.deadline);
    setRfqProgress(
      startRfqProgress({
        ...offer,
        requestId: quote.quoteId,
        chainId: config.chainId,
      }),
    );
    const advance = (stage: RfqStage, transactionHash?: string) => {
      updateRfqProgress(quote.quoteId, (p) =>
        advanceRfqProgress(p, stage, { transactionHash }),
      );
      onProgress(stage);
    };
    try {
      advance("proving");
      const proven = await wallet.sdk.proveRfqLeg(rfqTakerLeg(quote, notes));
      if (
        !same(proven.tradeHash, quote.tradeHash) ||
        Number(quote.validUntil) <= Date.now() / 1000
      )
        throw new Error("The quote changed or expired before submission.");
      const remaining = (deadline + 1) * 1000 - Date.now();
      if (remaining <= 0) throw new Error("The trade expired.");
      const market = sealMarketClient(desk.url, AbortSignal.timeout(remaining));
      const start = Date.now();
      // Enter the non-cancellable phase synchronously before the first network write.
      advance("proved");
      let state = await market.rfqAccept(quote.quoteId, proven.leg);
      advance("accepted");
      let hash: string | undefined;
      for (;;) {
        if (!same(state.tradeHash, proven.tradeHash))
          throw new Error("The relayer returned another trade.");
        if (state.state === "settled") {
          hash = state.transactionHash;
          break;
        }
        if (state.state !== "proving" && state.state !== "settling")
          throw new Error(
            state.reason ?? "The maker did not settle the trade.",
          );
        if (state.state === "settling") advance("settling");
        if (
          walletFallback &&
          fallback &&
          !state.transactionHash &&
          state.makerLeg &&
          Date.now() - start >= RFQ_STALL_MS
        ) {
          const maker = readMakerLeg(state.makerLeg);
          checkRfqLeg(maker, { pays: proven.receives });
          advance("submitting");
          hash = await wallet.sdk.settleRfq(
            fallback,
            maker,
            proven.leg,
            proven.terms,
          );
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 1000));
        state = await market.rfqTrade(proven.tradeHash);
      }
      if (!hash) throw new Error("Missing settlement receipt.");
      const receipt = await wallet.options.provider.waitForTransaction(
        hash,
        1,
        30_000,
      );
      const result = await finishRfqTrade(
        receipt,
        adapter,
        proven.tradeHash,
        () => {
          advance("confirmed", hash);
          return wallet.sync();
        },
      );
      if (result.balancePending)
        updateRfqProgress(quote.quoteId, () => undefined);
      else advance("settled", hash);
      setRound(undefined);
      return { transactionHash: hash, ...result };
    } catch (error) {
      updateRfqProgress(quote.quoteId, failRfqProgress);
      throw error;
    }
  }
  function release(offer: MakerOffer, aborted: boolean) {
    const quote = find(offer)?.quote;
    const held = wallet?.sdk.state.legs.find(
      (l) => quote && same(l.tradeHash, quote.tradeHash),
    );
    if (!aborted || held) setRound(undefined);
    return { reserved: !!held, deadline: held?.deadline };
  }
  return {
    offered: !!adapter,
    loaded: directory.loaded,
    makers: directory.desks,
    choice,
    setChoice,
    refusals,
    makersOpen,
    setMakersOpen,
    asking,
    result: current?.display,
    selected,
    sellShares: current?.sold,
    pick,
    askAgain,
    walletFallback,
    setWalletFallback,
    accept,
    release,
    progress,
    running: rfqProgressRunning(progress) ? progress : undefined,
  };
}

import { checkDepositAddresses } from "../deposit-screening";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { ArrowUpRight, LockKeyhole } from "lucide-react";
import type { Signer } from "ethers";
import { positionOf, type DepositAddress } from "@seal-pool/sdk";
import type { PoolPosition } from "../types";
import { depositGate } from "../account-root";
import { contractError } from "../contract-errors";
import { DepositRescue } from "./DepositRescue";
import { RelayerDownNotice } from "./RelayerDownNotice";
import { CopyButton } from "./CopyButton";
import { ReviewSteps } from "./ReviewSteps";
import { SwapDetail } from "./SwapDetail";
import { depositRiskNotices } from "../deposit-risk";
import { networkName } from "../network";
import {
  depositAddressSlot,
  depositFactories,
  depositSweeper,
  depositSweepStatus,
  depositSweepText,
  exchangeDepositDeriver,
  exchangeDepositFees,
  exchangeDepositGate,
  exchangeDepositGateText,
  findExchangeDepositAddress,
  readDepositAddress,
  saveShownDepositAddress,
  shownDepositAddress,
  sweepFromWallet,
  takesEth,
  tokenAmount,
  tokenName,
  watchDepositAddress,
  type DepositAddressCache,
  type DepositAddressState,
  type DepositSweeper,
  type DepositSweepStatus,
} from "../exchange-deposit";
import { accountRpc } from "../rpc";
import { formatEth, formatUsd } from "../gas-station/gas-station";
import { usePublicGas } from "../public-gas";
import { safeErrorMessage } from "../wallet-errors";
import { transactionLink } from "../transaction-explorer";
import type { AccountVault, Config } from "../types";
import "../exchange-deposit.css";
import { en, say, t } from "../../../shared/i18n/core";
import { Rich } from "../../../shared/i18n/Rich";

const ADDRESS_POLL_MS = 5_000;
const STATUS_POLL_MS = 3_000;

/** A plain address QR code: exchange apps read a bare address. */
function PlainQr({ address }: { address: string }) {
  const [url, setUrl] = useState<{ address: string; url: string }>();
  useEffect(() => {
    let active = true;
    void import("qrcode")
      .then((qr) =>
        qr.toDataURL(address, {
          width: 480,
          margin: 2,
          errorCorrectionLevel: "M",
          color: { dark: "#102b26", light: "#ffffff" },
        }),
      )
      .then((next) => {
        if (active) setUrl({ address, url: next });
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [address]);
  return url?.address === address ? (
    <img
      className="exchange-deposit-qr"
      src={url.url}
      width={184}
      height={184}
      alt={t("QR code of the deposit address")}
    />
  ) : (
    <div className="exchange-deposit-qr" role="status">
      {t("Preparing the QR code…")}
    </div>
  );
}

/** Where the relayer stands with one address: its status, or why it can't be asked. */
export interface SweepView {
  address: DepositAddress;
  status?: DepositSweepStatus;
  /** The relayer couldn't be asked, or refused: the app's own words. */
  problem?: string;
  /** The sweeps the relayer had counted when this view first asked. An address is sent to more
   * than once, so a sweep from before the view opened is not news. */
  since?: number;
}

/** The view after the relayer's `status`: what it had already swept before stays the baseline. */
const sweepView = (
  address: DepositAddress,
  status: DepositSweepStatus,
  before?: SweepView,
): SweepView => ({
  address,
  status,
  since: Math.min(before?.since ?? status.sweeps, status.sweeps),
});
/** The relayer last swept the address before this view opened: nothing of this view's yet. */
const sweptBefore = (view: SweepView | undefined) =>
  view?.status?.state === "swept" &&
  view.since !== undefined &&
  view.status.sweeps <= view.since;

/** The on-chain balance can show a transfer before the relayer's next read. */
function sweepState(
  view: SweepView | undefined,
  observed: bigint,
  unavailable: boolean,
) {
  const status = view?.status;
  // The previous balance can linger until the next RPC poll after our sweep confirms.
  const oldReceipt =
    status?.state === "swept" &&
    (view?.since === undefined || sweptBefore(view));
  if (observed > 0n && (!status || status.state === "watching" || oldReceipt))
    return "received";
  return view?.problem || unavailable
    ? "problem"
    : (status?.state ?? "checking");
}

const statusStep = {
  checking: 0,
  watching: 0,
  problem: 0,
  expired: 0,
  received: 1,
  failed: 1,
  sweeping: 2,
  swept: 3,
};
// A quick sweep can advance several stages between polls. Give each visible step time to render.
const minimumStepMs = [1000, 400, 400];

function useDepositSweepStep(
  address: string | undefined,
  view: SweepView | undefined,
  state: ReturnType<typeof sweepState>,
  unavailable: boolean,
) {
  const target = statusStep[state];
  const [display, setDisplay] = useState<{
    address: string;
    step: number;
    since: number;
  }>();
  const current =
    display && display.address === address && display.step <= target
      ? display
      : undefined;
  const animate = Boolean(
    address &&
      target > 0 &&
      state !== "failed" &&
      !unavailable &&
      !view?.problem &&
      (current || !sweptBefore(view)),
  );
  useEffect(() => {
    if (!animate || !address) {
      if (display) setDisplay(undefined);
      return;
    }
    if (!current) {
      setDisplay({ address, step: 0, since: performance.now() });
      return;
    }
    if (current.step >= target) return;
    const delay = Math.max(
      0,
      Math.ceil(
        minimumStepMs[current.step] - (performance.now() - current.since),
      ),
    );
    const timer = setTimeout(() => {
      setDisplay({ address, step: current.step + 1, since: performance.now() });
    }, delay);
    return () => clearTimeout(timer);
  }, [address, animate, current, display, target]);
  return animate ? (current?.step ?? 0) : target;
}

/** A live status for the address, with the relayer's transaction when submitted. */
export function DepositAddressProgress({
  view,
  position,
  chainId,
  observed = 0n,
  unavailable = false,
  previous = false,
  presentedStep,
}: {
  view: SweepView | undefined;
  position: Pick<PoolPosition, "symbol" | "decimals">;
  chainId?: number;
  observed?: bigint;
  unavailable?: boolean;
  previous?: boolean;
  presentedStep?: number;
}) {
  const status = view?.status;
  const state = sweepState(view, observed, unavailable);
  const unavailableDetail = view?.problem
    ? say(view.problem)
    : unavailable
      ? t(
          "Automatic sweeping is unavailable. You can sweep a received deposit from a wallet.",
        )
      : undefined;
  const failed =
    state === "failed" || state === "expired" || Boolean(unavailableDetail);
  const target = statusStep[state];
  const active = presentedStep ?? target;
  const transferDetected = t("Transfer Detected");
  const waitingForTransfer = t("Waiting for transfer");
  const transferTitle = {
    checking: waitingForTransfer,
    watching: waitingForTransfer,
    expired: t("Address watch expired"),
    problem: t("Automatic sweeping unavailable"),
    received: transferDetected,
    failed: transferDetected,
    sweeping: transferDetected,
    swept: transferDetected,
  }[state];
  const amount =
    state === "received" && status?.state !== "received"
      ? observed
      : status?.amount;
  const formatAmount = (
    value: bigint,
    rounding: "up" | "nearest" = "nearest",
  ) => `${tokenAmount(value, position, rounding)} ${tokenName(position)}`;
  const received =
    amount !== undefined && amount > 0n
      ? t("Received {amount}.", { amount: formatAmount(amount) })
      : undefined;
  const exception =
    unavailableDetail ??
    (status && (status.reason || state === "failed" || state === "expired")
      ? depositSweepText({ ...status, amount: undefined }, position)
      : undefined);
  const fee = status?.fee;
  const receipt =
    active === 3 &&
    status?.sweptBy === "relayer" &&
    amount !== undefined &&
    fee !== undefined &&
    amount >= fee
      ? t("{amount} credited · {fee} relay fee", {
          amount: formatAmount(amount - fee),
          fee: formatAmount(fee, "up"),
        })
      : active === 3
        ? t("Credited to your private balance")
        : undefined;
  const steps = [
    {
      title: transferTitle,
      detail:
        target > 0
          ? received
          : (exception ??
            (state === "checking"
              ? t("Registering deposit address…")
              : undefined)),
    },
    {
      title:
        active >= 2
          ? t("Sweep submitted")
          : failed && active === 1
            ? state === "failed"
              ? t("Sweep failed")
              : t("Automatic sweeping unavailable")
            : t("Relayer sweep"),
      detail: active === 1 ? exception : undefined,
    },
    {
      title:
        active === 3 ? t("Sweep confirmed") : t("Waiting for confirmation"),
      detail: receipt,
    },
  ];
  const hash =
    active >= 2 &&
    (state === "sweeping" ||
      (state === "swept" && status?.sweptBy === "relayer"))
      ? status?.transactionHash
      : undefined;
  const link = transactionLink(chainId, hash, t("Sweep"));
  const shortHash = hash && `${hash.slice(0, 10)}…${hash.slice(-8)}`;
  const announcement = steps[Math.min(active, steps.length - 1)];
  const idle = target === 0 && !failed;
  if (previous)
    return (
      <div className="exchange-deposit-sweep" data-state={state}>
        <p className="visually-hidden" role="status">
          {t("Previous deposit")} {announcement.title} {announcement.detail}
        </p>
        <ReviewSteps
          steps={[
            {
              title: t("Previous deposit"),
              detail:
                receipt ??
                (received
                  ? `${announcement.title} · ${received}`
                  : announcement.title),
            },
          ]}
          active={state === "swept" ? 1 : 0}
          failed={failed}
        />
      </div>
    );
  return (
    <div className="exchange-deposit-sweep" data-state={state}>
      <h4>{t("Deposit progress")}</h4>
      <p className="visually-hidden" role="status">
        {active === 1 && received} {announcement.title} {announcement.detail}
      </p>
      <ReviewSteps steps={steps} active={idle ? -1 : active} failed={failed} />
      {hash && (
        <p className="submission-transaction exchange-deposit-transaction">
          <span>{t("Sweep transaction")}</span>{" "}
          {link ? (
            <a
              href={link.href}
              target="_blank"
              rel="noreferrer"
              aria-label={link.label}
              title={hash}
            >
              <code>{shortHash}</code>
              <ArrowUpRight size={14} aria-hidden="true" />
            </a>
          ) : (
            <code title={hash}>{shortHash}</code>
          )}
        </p>
      )}
    </div>
  );
}

function DepositAddressCosts({ position }: { position: PoolPosition }) {
  const { gas, ethUsd, loading, stale } = usePublicGas(1);
  const native = takesEth(position);
  // Direct sends and first sweeps measured by the ETH and USDC address flows on an Ethereum
  // fork. ETH sweeps vary with the tree insertion, so use the high end of the measured samples.
  const sendingGas = native ? 21_000n : 62_248n;
  const sweepGas = native ? 333_428n : 273_795n;
  const cost = (units: bigint) => {
    if (!gas)
      return loading ? t("Loading gas price…") : t("Gas price unavailable");
    const wei = units * BigInt(gas.gasPriceWei);
    const usd =
      ethUsd === undefined
        ? undefined
        : formatUsd((Number(wei) / 1e18) * ethUsd);
    return (
      <>
        {formatEth(wei)} {usd && <small>· {usd}</small>}
      </>
    );
  };
  return (
    <div className="relay-quote exchange-deposit-costs">
      <div className="relay-quote-heading">
        <strong>{t("Ethereum mainnet gas")}</strong>
        <span className="tag">
          {stale ? t("Saved gas price") : t("Planning estimate")}
        </span>
      </div>
      {!native && position.symbol !== "USDC" && (
        <p className="fine-print">{t("USDC gas reference for this token.")}</p>
      )}
      <dl className="swap-summary">
        <SwapDetail label={t("Sending gas")}>{cost(sendingGas)}</SwapDetail>
        <SwapDetail label={t("Sweep gas")}>{cost(sweepGas)}</SwapDetail>
      </dl>
    </div>
  );
}

export function depositNetwork(config: Config) {
  if (
    config.local ||
    config.fork ||
    config.chainId === 11155111 ||
    config.chainId === 84532
  )
    return "test";
  return config.chainId === 1 &&
    config.walletDeployment?.mainnetExchangeDeposits === true
    ? "exchange"
    : "wallet";
}

/** Prefer idle. For an Aave-only asset the gate explains how to deposit from a wallet. */
export function depositAddressPosition(config: Config, symbol: string) {
  const positions = config.walletDeployment!.positions.filter(
    (p) => p.symbol === symbol,
  );
  return positions.find((p) => p.mode === "idle") ?? positions[0];
}

export function ExchangeDepositAddress({
  address,
  config,
  position,
  children,
  recovery,
  costs,
  canSend = true,
  nextDeposit,
}: {
  address: string;
  config: Config;
  position: Pick<PoolPosition, "symbol">;
  /** What the relayer is doing with this address. */
  children?: ReactNode;
  recovery?: ReactNode;
  costs?: ReactNode;
  canSend?: boolean;
  nextDeposit?: ReactNode;
}) {
  const mode = depositNetwork(config);
  const notices = canSend ? depositRiskNotices(config, position) : [];
  const token = tokenName(position);
  const asset =
    position.symbol === "WETH" ? t("{token} or WETH", { token }) : token;
  const network = say(networkName(config));
  const sentence = {
    values: {
      asset,
      network: config.local
        ? t("{network} (chain ID {chainId})", {
            network,
            chainId: config.chainId,
          })
        : network,
    },
    tags: { strong: (text: string) => <strong>{text}</strong> },
  };
  return (
    <div className="exchange-deposit-address">
      {canSend && (
        <p className="exchange-deposit-label">
          {mode === "exchange" ? (
            <Rich
              text="Send or withdraw <strong>{asset}</strong> on <strong>{network}</strong> to this address"
              {...sentence}
            />
          ) : mode === "test" ? (
            <Rich
              text="Send <strong>test {asset}</strong> on <strong>{network}</strong> to this address"
              {...sentence}
            />
          ) : (
            <Rich
              text="Send <strong>{asset}</strong> on <strong>{network}</strong> to this address"
              {...sentence}
            />
          )}
        </p>
      )}
      {children}
      {notices.map((notice) => (
        <p className="fine-print" role="note" key={notice}>
          {say(notice)}
        </p>
      ))}
      {canSend && <PlainQr address={address} />}
      <code className="exchange-deposit-code">{address}</code>
      {canSend || nextDeposit ? (
        <div
          className={`exchange-deposit-controls${recovery ? " with-recovery" : ""}`}
        >
          {nextDeposit || (
            <CopyButton
              text={address}
              label={t("Copy address")}
              className="button primary full-width"
            />
          )}
          {recovery}
        </div>
      ) : (
        recovery
      )}
      {costs}
    </div>
  );
}

/**
 * The account's own address for the chosen position, which any wallet or exchange can send to. It
 * is the same on every device, because it derives from the recovery words: a token address takes
 * deposit after deposit, and a fresh ETH address is issued on request. This browser paints
 * the address it last showed at once (`cache`), then reads the chain. The configured relayer is
 * told of the address shown and sweeps it into a private note each time funds arrive, for a capped
 * fee; anyone else may too, and the user from any wallet for gas only. Where the deployment can't
 * give the position an address, it says why instead of leaving the option out.
 */
export function DepositFromExchange({
  config,
  position,
  vault,
  cache,
  signer,
  openAccount,
  connect,
  onSwept,
}: {
  config: Config;
  position: PoolPosition;
  /** The unlocked account; the address derives from its recovery words. */
  vault?: AccountVault;
  /** The open account's storage name and key: where this browser keeps the address it shows. */
  cache?: DepositAddressCache;
  /** The connected wallet, which can sweep for no fee. */
  signer?: Signer;
  /** Opens or unlocks the account, when none is open. */
  openAccount?: () => void;
  /** Connects a wallet, to sweep a waiting deposit for gas only. */
  connect?: () => void;
  onSwept?: () => void;
}) {
  // Keep the fee schedule stable between polls so a completed search cannot start another one.
  const gate = useMemo(
    () => exchangeDepositGate(config, position),
    [config, position],
  );
  const factory = config.walletDeployment?.depositAddresses;
  const native = takesEth(position);
  const supported = "fees" in gate;
  // Keep scans and recovery available for money already sent. A new funding
  // address needs the same recovery check as a wallet deposit.
  const recoveryRequired = depositGate(vault);
  const fees = supported ? gate.fees : undefined;
  const storageKey = cache?.storageKey;
  const encryptionKey = cache?.encryptionKey;
  const account = useMemo(
    () => (storageKey && encryptionKey ? { storageKey, encryptionKey } : null),
    [storageKey, encryptionKey],
  );
  /** The address this browser last showed, until the chain has been read. */
  const [cached, setCached] = useState<string>();
  const [shown, setShown] = useState<DepositAddressState>();
  const [observedTransfer, setObservedTransfer] = useState<{
    address: string;
    amount: bigint;
  }>();
  const [previous, setPrevious] = useState<DepositAddress>();
  const [startingDeposit, setStartingDeposit] = useState(false);
  const advanceRequested = useRef(false);
  const [acknowledgedSweep, setAcknowledgedSweep] = useState<number>();
  const [awaitingFinality, setAwaitingFinality] = useState(false);
  const [waiting, setWaiting] = useState<DepositAddressState[]>([]);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState("");
  const [round, setRound] = useState(0);
  /** The relayer's sweeping: `undefined` while asked, `null` when it doesn't sweep. */
  const [sweeper, setSweeper] = useState<DepositSweeper | null>();
  /** The addresses the relayer was told of in this view, by address. */
  const [sweeps, setSweeps] = useState<Record<string, SweepView>>({});
  /** The same, for the poll, and the addresses already asked about. */
  const tracked = useRef(sweeps);
  const asked = useRef(new Set<string>());
  const notified = useRef(new Set<string>());
  /** Each position's derivations, made once per view, and the addresses a poll reads again. */
  const derivers = useRef(
    new Map<string, ReturnType<typeof exchangeDepositDeriver>>(),
  );
  const polled = useRef(new Map<string, number[]>());
  /** The index this view shows of each address slot, should the browser not keep it. */
  const indices = useRef(new Map<string, number>());
  useEffect(() => {
    tracked.current = sweeps;
  }, [sweeps]);
  useEffect(() => {
    for (const view of Object.values(sweeps)) {
      const hash = view.status?.transactionHash;
      if (view.status?.state !== "swept" || !hash || notified.current.has(hash))
        continue;
      notified.current.add(hash);
      if (!sweptBefore(view)) onSwept?.();
    }
  }, [onSwept, sweeps]);
  const token = tokenName(position);
  // The previous factory can have deposits even in the same idle position.
  const unsupported = useRef(new Set<string>());
  const others = useMemo(
    () =>
      depositFactories(config).flatMap((issuer) =>
        (config.walletDeployment?.positions ?? [])
          .filter(
            (p) =>
              p.symbol === position.symbol &&
              (issuer !== factory || p.id !== position.id) &&
              exchangeDepositFees(p),
          )
          .map((other) => ({ issuer, other, key: `${issuer}:${other.id}` })),
      ),
    [config, factory, position],
  );

  // The address this browser showed last time, at once: the factory confirmed it then, and the
  // search below confirms it again.
  useEffect(() => {
    if (!account || !factory || !fees || recoveryRequired) return;
    let active = true;
    void shownDepositAddress(
      account,
      depositAddressSlot(factory, position, fees),
    ).then((saved) => {
      // ETH must check for code before offering its cached address for a send.
      if (active && saved && !native && saved.index === 0) {
        setAcknowledgedSweep((seen) => seen ?? saved.acknowledgedSweep);
        setCached(saved.address);
      }
    });
    return () => {
      active = false;
    };
  }, [account, factory, fees, native, position, recoveryRequired]);

  /** Opening reads every address through the gap, a poll the ones with funds and the one shown. */
  const search = useCallback(
    async (
      mode: "open" | "poll",
      publish: (state: DepositAddressState) => void,
    ) => {
      if (!factory || !fees || !vault) return;
      const deriver = (of: PoolPosition, issuer: string) => {
        const key = `${issuer}:${of.id}:${vault.keys.spendKeyHash}`;
        let derive = derivers.current.get(key);
        if (!derive) {
          derive = exchangeDepositDeriver(
            config,
            vault,
            of,
            exchangeDepositFees(of)!,
            issuer === factory && of.id === position.id
              ? "issue"
              : { recover: issuer },
          );
          derivers.current.set(key, derive);
          void derive.catch(() => derivers.current.delete(key));
        }
        return derive;
      };
      const derive = await deriver(position, factory);
      const rpc = accountRpc(config);
      const read = (address: DepositAddress) =>
        readDepositAddress(rpc, factory, address);
      // Pin every confirmation read for this scan to the same finalized Ethereum block.
      // A newly deployed factory may still be absent at that height.
      let anchor: Promise<number | undefined> | undefined;
      const readFinalized =
        config.chainId === 1
          ? async (address: DepositAddress) => {
              anchor ??= (async () => {
                const block = await rpc.getBlock("finalized");
                if (!block?.hash)
                  throw new Error(
                    "The RPC did not return a finalized Ethereum block.",
                  );
                return (await rpc.getCode(factory, block.number)) === "0x"
                  ? undefined
                  : block.number;
              })();
              const block = await anchor;
              return block === undefined
                ? undefined
                : readDepositAddress(rpc, factory, address, block);
            }
          : undefined;
      const slot = depositAddressSlot(factory, position, fees);
      const saved = account ? await shownDepositAddress(account, slot) : null;
      // A saved address the words don't derive is not shown: the search finds the right one.
      const verified =
        saved && (await derive(saved.index)).address === saved.address;
      if (saved && !verified) setCached(undefined);
      const only = (key: string) =>
        mode === "poll" ? (polled.current.get(key) ?? []) : undefined;
      const found = await findExchangeDepositAddress({
        derive,
        read,
        readFinalized,
        current: native
          ? (indices.current.get(slot) ?? (verified ? saved.index : undefined))
          : 0,
        rotate: native,
        advance: advanceRequested.current,
        only: only(slot),
        onShown: async (state, index) => {
          if (recoveryRequired) return;
          await checkDepositAddresses(state.address.address);
          // Persist rotating ETH indices before giving out the address.
          if (account && native)
            await saveShownDepositAddress(account, slot, {
              index,
              address: state.address.address,
            });
          indices.current.set(
            slot,
            Math.max(indices.current.get(slot) ?? 0, index),
          );
          publish(state);
          if (account && !native)
            void saveShownDepositAddress(account, slot, {
              index,
              address: state.address.address,
            }).catch(() => {});
        },
      });
      polled.current.set(
        slot,
        found.waiting.map((state) => state.address.index),
      );
      const elsewhere = await Promise.all(
        others.map(async ({ issuer, other, key }) => {
          if (unsupported.current.has(key)) return [];
          try {
            const { waiting } = await findExchangeDepositAddress({
              derive: await deriver(other, issuer),
              read: (address) => readDepositAddress(rpc, issuer, address),
              only: only(key),
            });
            polled.current.set(
              key,
              waiting.map((state) => state.address.index),
            );
            return waiting;
          } catch (error) {
            // A factory's mode policy is immutable. Retry transient RPC failures.
            if (contractError(error)?.name === "IdlePositionRequired")
              unsupported.current.add(key);
            return [];
          }
        }),
      );
      return { ...found, waiting: [...found.waiting, ...elsewhere.flat()] };
    },
    [
      account,
      config,
      factory,
      fees,
      native,
      others,
      position,
      recoveryRequired,
      vault,
    ],
  );

  useEffect(() => {
    let active = true;
    let published = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    setError("");
    search(round === 0 ? "open" : "poll", (state) => {
      if (!active) return;
      published = true;
      if (advanceRequested.current) {
        advanceRequested.current = false;
        setStartingDeposit(false);
      }
      setAwaitingFinality(false);
      setShown(state);
      // A sweep can empty the address before the relayer reports its transaction.
      if (state.amount > 0n)
        setObservedTransfer({
          address: state.address.address,
          amount: state.amount,
        });
      setCached(undefined);
    })
      .then((found) => {
        if (!active || !found) return;
        // onShown controls publication, even when this scan found an address.
        setAwaitingFinality(!found.shown);
        setCached(undefined);
        setWaiting(found.waiting);
        if (found.previous) setPrevious(found.previous);
      })
      .catch((reason: unknown) => {
        if (active && !published) {
          if (advanceRequested.current) {
            advanceRequested.current = false;
            setStartingDeposit(false);
            setAwaitingFinality(false);
          } else {
            setShown(undefined);
          }
          setCached(undefined);
          setError(
            safeErrorMessage(
              reason instanceof Error ? reason.message : undefined,
              en(
                "Could not verify your deposit address. Try again in a moment.",
              ),
            ),
          );
        }
      })
      .finally(() => {
        if (active)
          timer = setTimeout(
            () => setRound((value) => value + 1),
            ADDRESS_POLL_MS,
          );
      });
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [search, round]);

  // Whether the configured relayer sweeps this deployment's addresses, asked once per view.
  useEffect(() => {
    if (!vault || !supported || sweeper !== undefined) return;
    const abort = new AbortController();
    depositSweeper(config, fetch, abort.signal)
      .then((found) => setSweeper(found ?? null))
      .catch(() => undefined);
    return () => abort.abort();
  }, [config, supported, sweeper, vault]);

  /** Tells the relayer of `address`, or reads its status when it was told lately. */
  const watch = useCallback(
    (address: DepositAddress, expireDays: number) => {
      asked.current.add(address.address);
      setSweeps((all) => ({
        ...all,
        [address.address]: { address },
      }));
      watchDepositAddress(config, address, expireDays)
        .then((status) =>
          setSweeps((all) => ({
            ...all,
            [address.address]: sweepView(address, status),
          })),
        )
        .catch((reason: unknown) => {
          setSweeps((all) => ({
            ...all,
            [address.address]: {
              address,
              problem:
                reason instanceof Error
                  ? reason.message
                  : en("The relayer couldn’t be asked to watch this address."),
            },
          }));
        });
    },
    [config],
  );

  // The address shown is the one the relayer is told of: once per view, as it appears, which also
  // renews its watch. The request runs to its end even if the view closes, so a registration is
  // never left half-made.
  const told = recoveryRequired ? undefined : shown?.address;
  useEffect(() => {
    if (!sweeper || !told || asked.current.has(told.address)) return;
    watch(told, sweeper.expireDays);
  }, [told, sweeper, watch]);

  // After reopening, read the last ETH address so its sweep is still visible beside the new one.
  useEffect(() => {
    if (!sweeper || !previous || asked.current.has(previous.address)) return;
    const abort = new AbortController();
    void depositSweepStatus(config, previous.address, fetch, abort.signal)
      .then((status) => {
        if (!status || abort.signal.aborted) return;
        setSweeps((all) =>
          all[previous.address]
            ? all
            : {
                ...all,
                [previous.address]: sweepView(previous, status),
              },
        );
      })
      .catch(() => undefined);
    return () => abort.abort();
  }, [config, previous, sweeper]);

  // Read relayer progress independently of the chain scan. Slow status requests finish before
  // the next poll so all of the steps can be shown even when a chain read is still in progress.
  useEffect(() => {
    if (!sweeper) return;
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const poll = async () => {
      const views = Object.values(tracked.current).filter(
        (view) => view.status && view.status.state !== "expired",
      );
      await Promise.all(
        views.map(async ({ address }) => {
          try {
            const status = await depositSweepStatus(
              config,
              address.address,
              fetch,
              abort.signal,
            );
            if (!status || abort.signal.aborted) return;
            setSweeps((all) => ({
              ...all,
              [address.address]: sweepView(
                address,
                status,
                all[address.address],
              ),
            }));
          } catch {
            // The last confirmed status stays visible through a temporary connection failure.
          }
        }),
      );
      if (!abort.signal.aborted) timer = setTimeout(poll, STATUS_POLL_MS);
    };
    void poll();
    return () => {
      abort.abort();
      clearTimeout(timer);
    };
  }, [sweeper, config]);

  const address = recoveryRequired
    ? undefined
    : (shown?.address.address ?? cached);
  const currentSweep = address ? sweeps[address] : undefined;
  const status = currentSweep?.status;
  const amount = shown?.amount ?? 0n;
  const receiptCleared =
    !native && status?.state === "swept" && status.sweeps === acknowledgedSweep;
  const progress =
    receiptCleared && currentSweep && status
      ? {
          ...currentSweep,
          status: {
            address: status.address,
            sweeps: status.sweeps,
            expiresAt: status.expiresAt,
            state: "watching" as const,
          },
        }
      : currentSweep;
  const relayerWaiting =
    !progress?.status || progress.status.state === "watching";
  const observed =
    sweeper &&
    !progress?.problem &&
    relayerWaiting &&
    observedTransfer &&
    observedTransfer.address === address
      ? observedTransfer.amount
      : amount;
  const state = sweepState(progress, observed, sweeper === null);
  const presentedStep = useDepositSweepStep(
    address,
    progress,
    state,
    sweeper === null,
  );

  if (!supported)
    return (
      <div
        className="exchange-deposit"
        aria-label={t("Deposit address")}
        role="group"
      >
        <p className="fine-print exchange-deposit-unavailable" role="note">
          {say(exchangeDepositGateText(gate))}
        </p>
      </div>
    );

  const completed = state === "swept";
  const usedEthAddress =
    native && (Boolean(shown?.deployed) || status?.state === "swept");
  const showUsedAddress =
    usedEthAddress &&
    amount === 0n &&
    state !== "received" &&
    (status?.state === undefined ||
      status.state === "watching" ||
      status.state === "expired");
  const nextDeposit = address &&
    ((completed && presentedStep === statusStep.swept) ||
      showUsedAddress ||
      (usedEthAddress && amount === 0n && status?.state === "failed")) && (
      <button
        type="button"
        className="button primary full-width"
        disabled={startingDeposit}
        onClick={() => {
          if (native && shown) {
            advanceRequested.current = true;
            setStartingDeposit(true);
            setRound((value) => value + 1);
          } else if (status?.state === "swept") {
            setAcknowledgedSweep(status.sweeps);
            setObservedTransfer(undefined);
            if (account && factory && fees)
              void saveShownDepositAddress(
                account,
                depositAddressSlot(factory, position, fees),
                {
                  index: 0,
                  address,
                  acknowledgedSweep: status.sweeps,
                },
              ).catch(() => {});
          }
        }}
      >
        {startingDeposit ? t("Finding your address…") : t("New deposit")}
      </button>
    );
  const held = new Set(waiting.map((state) => state.address.address));
  // Once the owner advances, keep the last sweep in view beside the new address.
  const lastSweep = Object.values(sweeps).reduce<SweepView | undefined>(
    (latest, view) => {
      if (view.address.address === address || held.has(view.address.address))
        return latest;
      const state = view.status?.state;
      if (
        state !== "sweeping" &&
        !(
          state === "swept" &&
          ((view.address.address === previous?.address &&
            view.status?.sweptBy === "relayer") ||
            !sweptBefore(view))
        )
      )
        return latest;
      return !latest || view.address.index > latest.address.index
        ? view
        : latest;
    },
    undefined,
  );
  const previousProgress = lastSweep && (
    <DepositAddressProgress
      view={lastSweep}
      position={position}
      chainId={config.chainId}
      previous
    />
  );
  const recovery = vault && fees && (
    <DepositRescue
      key={position.id + factory + vault.keys.spendKeyHash.toString()}
      config={config}
      vault={vault}
      position={position}
      address={address}
      signer={signer}
      connect={connect}
    >
      {waiting.length > 0 && (
        <div className="exchange-deposit-waiting">
          {waiting.map((state) => {
            const view = sweeps[state.address.address];
            const idle =
              positionOf(state.address.terms.position).mode === "idle";
            return (
              <div
                key={state.address.address}
                className="exchange-deposit-pending"
              >
                <p>
                  <Rich
                    text="{amount} {token} at <code>{address}</code>"
                    values={{
                      amount: tokenAmount(state.amount, position, "nearest"),
                      token,
                      address: state.address.address,
                    }}
                    tags={{ code: (text) => <code>{text}</code> }}
                  />
                </p>
                {/* The relayer sweeps it, but didn't answer: a wallet can, or it later. */}
                {!sweeper && !signer && <RelayerDownNotice />}
                <div className="exchange-deposit-actions">
                  {idle && sweeper && state.factory === factory && !view && (
                    <button
                      type="button"
                      className="button secondary"
                      onClick={() => watch(state.address, sweeper.expireDays)}
                    >
                      {t("Ask the relayer to sweep it")}
                    </button>
                  )}
                  {signer ? (
                    <button
                      type="button"
                      className="button secondary"
                      disabled={Boolean(busy)}
                      onClick={() => {
                        setBusy(state.address.address);
                        setError("");
                        sweepFromWallet(signer, config, state)
                          .then(() => setRound((value) => value + 1))
                          .catch((reason: unknown) =>
                            setError(
                              reason instanceof Error
                                ? reason.message
                                : String(reason),
                            ),
                          )
                          .finally(() => setBusy(""));
                      }}
                    >
                      {busy === state.address.address
                        ? t("Sweeping…")
                        : t("Sweep it from my wallet")}
                    </button>
                  ) : connect ? (
                    <button
                      type="button"
                      className="button secondary"
                      onClick={connect}
                    >
                      {t("Connect a wallet to sweep it")}
                    </button>
                  ) : (
                    <p className="fine-print">
                      {t("Connect a wallet to sweep it yourself.")}
                    </p>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </DepositRescue>
  );
  return (
    <section className="exchange-deposit" aria-label={t("Deposit address")}>
      {!vault ? (
        <div className="exchange-deposit-account">
          <p className="fine-print">
            {t("Open your account to get a deposit address.")}
          </p>
          {openAccount && (
            <button
              type="button"
              className="button primary"
              onClick={openAccount}
            >
              {t("Open account")}
            </button>
          )}
        </div>
      ) : recoveryRequired ? (
        <>
          <p className="exchange-deposit-locked" role="status">
            <LockKeyhole size={17} aria-hidden="true" />
            {t("Your deposit address will appear after you check your backup.")}
          </p>
          {recovery}
        </>
      ) : error && !address ? (
        <p className="error" role="alert">
          {say(error)}
        </p>
      ) : !address ? (
        <>
          <p className="fine-print" role="status">
            {awaitingFinality
              ? t(
                  "Waiting for a deposit to finalize before issuing another address.",
                )
              : t("Finding your address…")}
          </p>
          {previousProgress}
          {recovery}
        </>
      ) : (
        <>
          <ExchangeDepositAddress
            address={address}
            config={config}
            position={position}
            recovery={recovery}
            costs={<DepositAddressCosts position={position} />}
            canSend={!usedEthAddress && !completed}
            nextDeposit={nextDeposit}
          >
            {showUsedAddress ? (
              <p className="fine-print" role="status">
                {t("This ETH deposit address has been used.")}
              </p>
            ) : (
              <DepositAddressProgress
                view={progress}
                position={position}
                chainId={config.chainId}
                observed={observed}
                unavailable={sweeper === null}
                presentedStep={presentedStep}
              />
            )}
            {awaitingFinality && (
              <p className="fine-print" role="status">
                {t(
                  "Waiting for a deposit to finalize before issuing another address.",
                )}
              </p>
            )}
            {error && (
              <p className="error" role="alert">
                {say(error)}
              </p>
            )}
            {!completed && previousProgress}
          </ExchangeDepositAddress>
        </>
      )}
    </section>
  );
}

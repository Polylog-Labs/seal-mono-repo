import { LifeBuoy } from "lucide-react";
import { useState, type ReactNode } from "react";
import {
  ZeroAddress,
  getAddress,
  type BrowserProvider,
  type Signer,
} from "ethers";
import type { PoolPosition } from "../types";
import {
  depositFactories,
  exchangeDepositDeriver,
  exchangeDepositFees,
} from "../exchange-deposit";
import {
  RESCUE_SEARCHED,
  RescueNotFoundError,
  currentChain,
  findRescueAddress,
  prepareRescue,
  type RescuePlan,
  type SweepPlan,
} from "../deposit-rescue";
import { useDeployments } from "../deployment-context";
import { appShell } from "../platform/shell";
import { accountRpc } from "../rpc";
import type { AccountVault, Config } from "../types";
import { en, say, t } from "../../../shared/i18n/core";

type Props = {
  config: Config;
  vault: AccountVault;
  position: PoolPosition;
  /** The address on screen, the likeliest one to recover from. */
  address?: string;
  signer?: Signer;
  connect?: () => void;
  children?: ReactNode;
  /** The app's catalog (the account's deployment alone when unset): a sweep goes only into one of
   * its pools. */
  deployments?: readonly Config[];
};

/**
 * Where the funds arrived: the network that issued the address (the account's), or another one, which
 * the connected wallet must be on. The app reads and simulates there through the wallet.
 */
export type RescueNetwork = "home" | "wallet";

type Fields = {
  /** Unset until typed: the address on screen. */
  source?: string;
  token: string;
  destination: string;
  network: RescueNetwork;
};

const providerOf = (signer?: Signer) =>
  (signer?.provider ?? undefined) as BrowserProvider | undefined;

async function review(props: Props, fields: Fields, from: number) {
  const { config, vault } = props;
  const home = BigInt(config.chainId);
  // On another network the app has no RPC of its own: it reads through the connected wallet.
  const wallet =
    fields.network === "wallet" ? providerOf(props.signer) : undefined;
  if (fields.network === "wallet" && !wallet)
    throw new Error("Connect a wallet on the network where the funds arrived.");
  const chainId = wallet ? await currentChain(wallet) : home;
  if (wallet && chainId === home)
    throw new Error(
      `Your wallet is on ${config.chainName}. Switch it to the network where the funds arrived, or choose ${config.chainName}.`,
    );
  // The account's addresses for every asset, the one on screen first: an address alone doesn't
  // say which it was issued for.
  const positions = [
    props.position,
    ...(config.walletDeployment?.positions ?? []).filter(
      (item) => item.id !== props.position.id,
    ),
  ].flatMap((position) => {
    const fees = exchangeDepositFees(position);
    return fees ? [{ position, fees }] : [];
  });
  const factories = depositFactories(config);
  const source = getAddress((fields.source ?? props.address ?? "").trim());
  const asset = fields.token.trim();
  const token = asset.toUpperCase() === "ETH" ? ZeroAddress : getAddress(asset);
  // None for a sweep of the address's own asset: it goes into the pool.
  const destination = fields.destination.trim();
  const to = destination ? getAddress(destination) : undefined;
  if (
    to &&
    [ZeroAddress, source, ...factories, token].some(
      (address) => address.toLowerCase() === to.toLowerCase(),
    )
  )
    throw new Error("Choose a wallet address that can receive this asset.");
  // Derived with the account's network, which issued every address, wherever the funds arrived.
  const derivers = await Promise.all(
    factories.flatMap((factory) =>
      positions.map(async ({ position, fees }) => ({
        factory,
        derive: await exchangeDepositDeriver(config, vault, position, fees, {
          recover: factory,
        }),
      })),
    ),
  );
  const { factory, deposit } = await findRescueAddress(derivers, source, from);
  const pools = (props.deployments ?? [config]).flatMap((listed) =>
    listed.sealPool
      ? [{ chainId: BigInt(listed.chainId), pool: listed.sealPool.pool }]
      : [],
  );
  return prepareRescue({
    reader: wallet ?? accountRpc(config),
    chainId,
    home,
    homeName: config.chainName,
    factory,
    deposit,
    token,
    to,
    pools,
  });
}

type Quote = Pick<
  RescuePlan | SweepPlan,
  "kind" | "source" | "token" | "amount" | "chainId"
> &
  Partial<Pick<RescuePlan, "to" | "nonce">>;
const quoteOf = (plan: RescuePlan | SweepPlan): Quote => {
  const { kind, source, token, amount, chainId } = plan;
  return plan.kind === "rescue"
    ? { kind, source, token, amount, chainId, to: plan.to, nonce: plan.nonce }
    : { kind, source, token, amount, chainId };
};
const sameQuote = (quote: Quote, next: Quote) =>
  quote.kind === next.kind &&
  quote.source === next.source &&
  quote.to === next.to &&
  quote.token === next.token &&
  quote.amount === next.amount &&
  quote.nonce === next.nonce &&
  quote.chainId === next.chainId;

/**
 * One press of the button: reviews the rescue again and, only if it is still the `quote` on screen,
 * sends it. Otherwise it returns what to show instead.
 */
export async function reviewOrSend(
  props: Props,
  fields: Fields,
  from: number,
  quote?: Quote,
): Promise<{ quote: Quote } | { hash: string; kind: Quote["kind"] }> {
  const next = await review(props, fields, from);
  if (!quote || !props.signer || !sameQuote(quote, quoteOf(next)))
    return { quote: quoteOf(next) };
  const wallet = providerOf(props.signer);
  if (!wallet || (await currentChain(wallet)) !== next.chainId)
    throw new Error("Switch the connected wallet to the recovery network.");
  const response = await props.signer.sendTransaction({
    chainId: next.chainId,
    to: next.factory,
    data: next.data,
  });
  await response.wait();
  return { hash: response.hash, kind: next.kind };
}

export function DepositRescue(props: Props) {
  const [fields, setFields] = useState<Fields>({
    token: "",
    destination: "",
    network: "home",
  });
  const [quote, setQuote] = useState<Quote>();
  const [busy, setBusy] = useState(false);
  /** Where the next search starts, after one that found nothing. */
  const [from, setFrom] = useState(0);
  const [message, setMessage] = useState("");
  const catalog = useDeployments()?.catalog.deployments;
  const home = props.config.chainName;
  function change<Field extends keyof Fields>(
    field: Field,
    value: Fields[Field],
  ) {
    setFields((all) => ({ ...all, [field]: value }));
    setQuote(undefined);
    setFrom(0);
    setMessage("");
  }
  async function submit() {
    setBusy(true);
    setMessage("");
    try {
      const result = await reviewOrSend(
        { ...props, deployments: props.deployments ?? catalog },
        fields,
        from,
        quote,
      );
      if ("quote" in result) {
        setQuote(result.quote);
        return;
      }
      setQuote(undefined);
      setMessage(
        result.kind === "sweep"
          ? en`Sweep confirmed. Open your account on that network to see it. Transaction ${result.hash}`
          : en`Recovery confirmed. Transaction ${result.hash}`,
      );
    } catch (error) {
      setQuote(undefined);
      if (error instanceof RescueNotFoundError) setFrom(from + RESCUE_SEARCHED);
      setMessage(
        error instanceof Error ? error.message : en("Recovery failed."),
      );
    } finally {
      setBusy(false);
    }
  }
  // Another network is read through the wallet, so it is connected before the review.
  const needsWallet =
    !props.signer && (Boolean(quote) || fields.network === "wallet");
  return (
    <details className="deposit-rescue">
      <summary
        className="button secondary"
        aria-label={t("Recover a stuck deposit")}
        title={t("Recover a stuck deposit")}
      >
        <LifeBuoy size={17} aria-hidden="true" />
        <span>{t("Recover a stuck deposit")}</span>
      </summary>
      {props.children}
      <fieldset
        disabled={busy}
        onKeyDown={(event) => {
          if (
            event.key === "Enter" &&
            event.target instanceof HTMLInputElement
          ) {
            event.preventDefault();
            void submit();
          }
        }}
      >
        <label>
          {t("Deposit address")}
          <input
            value={fields.source ?? props.address ?? ""}
            placeholder="0x…"
            spellCheck={false}
            onChange={(event) => change("source", event.target.value)}
          />
        </label>
        {/* The app's own wallet stays on the account's network (app-wallet.ts). */}
        {!appShell && (
          <>
            <label>
              {t("Network where it arrived")}
              <select
                value={fields.network}
                onChange={(event) =>
                  change(
                    "network",
                    event.currentTarget.value === "wallet" ? "wallet" : "home",
                  )
                }
              >
                <option value="home">
                  {t("{network}, where this address was issued", {
                    network: home,
                  })}
                </option>
                <option value="wallet">
                  {t("Another network: the one your wallet is on")}
                </option>
              </select>
            </label>
            <p className="fine-print">
              {t(
                "On another network, recovery needs the deposit-address contract at the same address there. The asset the address was issued for goes into your private balance on that network when its pool takes that asset, and needs no destination. Other tokens can be recovered only from addresses of the newer contract. The app checks before you confirm.",
              )}
            </p>
          </>
        )}
        <label>
          {t("Token sent")}
          <input
            value={fields.token}
            placeholder={t("Contract address, or ETH")}
            spellCheck={false}
            onChange={(event) => change("token", event.target.value)}
          />
        </label>
        <label>
          {t("Send it to")}
          <input
            value={fields.destination}
            placeholder="0x…"
            spellCheck={false}
            onChange={(event) => change("destination", event.target.value)}
          />
        </label>
        {quote && (
          <p>
            {quote.kind === "sweep"
              ? t(
                  "Sweep the full balance of {amount} base units of {token} into your private balance on {network}. No fee; your wallet pays gas. Open your account on that network to see it.",
                  {
                    amount: quote.amount.toString(),
                    token: quote.token === ZeroAddress ? "ETH" : quote.token,
                    network: t("chain {id}", {
                      id: quote.chainId.toString(),
                    }),
                  },
                )
              : t(
                  "Recover the full balance of {amount} base units of {token} on {network} to {address}. No fee; your wallet pays gas.",
                  {
                    amount: quote.amount.toString(),
                    token: quote.token === ZeroAddress ? "ETH" : quote.token,
                    network:
                      quote.chainId === BigInt(props.config.chainId)
                        ? home
                        : t("chain {id}", { id: quote.chainId.toString() }),
                    address: quote.to ?? "",
                  },
                )}
          </p>
        )}
        {needsWallet ? (
          <button
            type="button"
            className="button secondary full-width"
            onClick={props.connect}
          >
            {t("Connect wallet")}
          </button>
        ) : (
          <button
            type="button"
            className="button secondary full-width"
            onClick={() => void submit()}
          >
            {busy
              ? t("Working…")
              : quote
                ? t("Confirm recovery")
                : from > 0
                  ? t("Search further")
                  : t("Review recovery")}
          </button>
        )}
      </fieldset>
      {message && <p role="status">{say(message)}</p>}
    </details>
  );
}

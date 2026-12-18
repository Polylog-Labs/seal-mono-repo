import { LifeBuoy } from "lucide-react";
import { useState, type ReactNode } from "react";
import { Contract, ZeroAddress, getAddress, type Signer } from "ethers";
import { DEPOSIT_ADDRESS_ABI,
  DEPOSIT_ADDRESS_FACTORY_ABI,
  encodeDepositRescue,
  signDepositRescue } from "@seal-pool/sdk";
import type { PoolPosition } from "../types";
import {
  depositFactories,
  exchangeDepositDeriver,
  exchangeDepositFees,
} from "../exchange-deposit";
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
};

type Fields = {
  /** Unset until typed: the address on screen. */
  source?: string;
  token: string;
  destination: string;
};

/** Addresses searched at a time, across every asset's. */
const SEARCHED = 500;
class NotFoundError extends Error {}

async function review(props: Props, fields: Fields, from: number) {
  const { config, vault } = props;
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
  const to = getAddress(fields.destination.trim());
  if (
    [ZeroAddress, source, ...factories, token].some(
      (address) => address.toLowerCase() === to.toLowerCase(),
    )
  )
    throw new Error("Choose a wallet address that can receive this asset.");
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
  for (let i = 0; i < SEARCHED * derivers.length; i++) {
    const index = from + Math.floor(i / derivers.length);
    const { factory, derive } = derivers[i % derivers.length];
    const deposit = await derive(index);
    if (getAddress(deposit.address) !== source) continue;
    const rpc = accountRpc(config);
    const contract = new Contract(factory, DEPOSIT_ADDRESS_FACTORY_ABI, rpc);
    const block = await rpc.getBlock("latest");
    if (!block || Number((await rpc.getNetwork()).chainId) !== config.chainId)
      throw new Error("Could not verify the recovery network.");
    const at = { blockTag: block.number };
    if (getAddress(await contract.addressOf(deposit.terms, at)) !== source)
      throw new Error("The factory derives a different deposit address.");
    if (token === getAddress(deposit.token))
      throw new Error(
        "Use Sweep for the asset assigned to this deposit address.",
      );
    const amount: bigint =
      token === ZeroAddress
        ? await rpc.getBalance(source, block.number)
        : await new Contract(
            token,
            ["function balanceOf(address) view returns(uint256)"],
            rpc,
          ).balanceOf(source, at);
    if (amount === 0n)
      throw new Error("This deposit address holds none of the selected asset.");
    const nonce: bigint =
      (await rpc.getCode(source, block.number)) === "0x"
        ? 0n
        : await new Contract(source, DEPOSIT_ADDRESS_ABI, rpc).rescueNonce(at);
    return {
      deposit,
      source,
      token,
      to,
      amount,
      nonce,
      timestamp: block.timestamp,
      factory,
    };
  }
  throw new NotFoundError(
    `Not one of this account’s first ${from + SEARCHED} addresses for any asset. Check the address, or search further.`,
  );
}

export function DepositRescue(props: Props) {
  const [fields, setFields] = useState<Fields>({
    token: "",
    destination: "",
  });
  const [quote, setQuote] =
    useState<
      Pick<
        Awaited<ReturnType<typeof review>>,
        "source" | "token" | "to" | "amount" | "nonce"
      >
    >();
  const [busy, setBusy] = useState(false);
  /** Where the next search starts, after one that found nothing. */
  const [from, setFrom] = useState(0);
  const [message, setMessage] = useState("");
  function change(field: keyof Fields, value: string) {
    setFields((all) => ({ ...all, [field]: value }));
    setQuote(undefined);
    setFrom(0);
    setMessage("");
  }
  async function submit() {
    setBusy(true);
    setMessage("");
    try {
      const next = await review(props, fields, from);
      if (
        !quote ||
        !props.signer ||
        quote.source !== next.source ||
        quote.to !== next.to ||
        quote.token !== next.token ||
        quote.amount !== next.amount ||
        quote.nonce !== next.nonce
      ) {
        const { source, token, to, amount, nonce } = next;
        setQuote({ source, token, to, amount, nonce });
        return;
      }
      const chainId = BigInt(props.config.chainId);
      if ((await props.signer.provider?.getNetwork())?.chainId !== chainId)
        throw new Error("Switch the connected wallet to the recovery network.");
      const request = {
        token: next.token,
        to: next.to,
        fee: 0n,
        nonce: next.nonce,
        deadline: BigInt(next.timestamp + 900),
      };
      const signature = signDepositRescue(
        next.deposit.rescuer.privateKey,
        chainId,
        next.source,
        request,
      );
      const response = await props.signer.sendTransaction({
        chainId,
        to: next.factory,
        data: encodeDepositRescue(next.deposit.terms, request, signature),
      });
      await response.wait();
      setQuote(undefined);
      setMessage(en`Recovery confirmed. Transaction ${response.hash}`);
    } catch (error) {
      setQuote(undefined);
      if (error instanceof NotFoundError) setFrom(from + SEARCHED);
      setMessage(
        error instanceof Error ? error.message : en("Recovery failed."),
      );
    } finally {
      setBusy(false);
    }
  }
  return (
    <details className="deposit-rescue">
      <summary
        className="button secondary"
        aria-label={t("Deposit recovery")}
        title={t("Deposit recovery")}
      >
        <LifeBuoy size={17} aria-hidden="true" />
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
            {t(
              "Recover the full balance of {amount} base units of {token} on {network} to {address}. No fee; your wallet pays gas.",
              {
                amount: quote.amount.toString(),
                token: quote.token === ZeroAddress ? "ETH" : quote.token,
                network: props.config.chainName,
                address: quote.to,
              },
            )}
          </p>
        )}
        {quote && !props.signer ? (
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

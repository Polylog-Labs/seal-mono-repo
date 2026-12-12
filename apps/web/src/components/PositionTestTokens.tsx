import {
  Contract,
  MaxUint256,
  ZeroAddress,
  getAddress,
  isAddress,
  type Signer,
} from "ethers";
import { useEffect, useState } from "react";
import { normalizeAmountInput, parseAmount } from "../math";
import { accountRpc } from "../rpc";
import type { Config, TokenSymbol } from "../types";
import { TokenSelect } from "./TokenSelect";

const minterAbi = [
  "function GUARDIAN() view returns (address)",
  "function mint(address recipient, uint256 amount)",
];

export function PositionTestTokens({
  config,
  walletAddress,
  busy,
  connect,
  signer,
  run,
  progress,
}: {
  config: Config;
  walletAddress?: string;
  busy: boolean;
  connect: () => void;
  signer: () => Promise<Signer>;
  run: (action: () => Promise<void>, title: string) => Promise<void>;
  progress: (message: string) => void;
}) {
  const [symbol, setSymbol] = useState<TokenSymbol>("USDC");
  const [amount, setAmount] = useState("");
  const [recipient, setRecipient] = useState("");
  const [permission, setPermission] = useState<{
    token: string;
    guardian?: string;
  }>();
  const [result, setResult] = useState("");
  const [permissionAttempt, setPermissionAttempt] = useState(0);
  const token = config.tokens.find((asset) => asset.symbol === symbol)!;
  const wrap = token.symbol === "WETH";
  const checked = permission?.token === token.address;
  const guardian = checked ? permission.guardian : undefined;
  const canMint =
    guardian?.toLowerCase() === walletAddress?.toLowerCase() && !!guardian;
  const destination = recipient.trim() || walletAddress || "";
  const validDestination =
    isAddress(destination) && destination !== ZeroAddress;
  let units = 0n;
  try {
    units = parseAmount(amount, token.decimals);
  } catch {
    // The draft needs a positive amount with the token's precision.
  }

  const canSubmit =
    !busy &&
    !!walletAddress &&
    units > 0n &&
    units <= MaxUint256 &&
    (wrap || (canMint && validDestination));

  useEffect(() => {
    if (!walletAddress || wrap) return;
    let active = true;
    const contract = new Contract(token.address, minterAbi, accountRpc(config));
    void contract.GUARDIAN().then(
      (address: string) => {
        if (active) setPermission({ token: token.address, guardian: address });
      },
      () => {
        if (active) setPermission({ token: token.address });
      },
    );
    return () => {
      active = false;
    };
  }, [config, token.address, walletAddress, wrap, permissionAttempt]);

  function submit() {
    if (!canSubmit) return;
    setResult("");
    void run(
      async () => {
        const actor = await signer();
        progress(
          wrap
            ? "Confirm the ETH wrap in your wallet…"
            : "Confirm the test token mint in your wallet…",
        );
        const contract = new Contract(
          token.address,
          wrap ? ["function deposit() payable"] : minterAbi,
          actor,
        );
        const transaction = wrap
          ? await contract.deposit({ value: units })
          : await contract.mint(getAddress(destination), units);
        progress("Waiting for Sepolia confirmation…");
        const receipt = await transaction.wait();
        if (receipt?.status !== 1)
          throw new Error("The test token transaction did not confirm.");
        setResult(
          `${amount} test ${symbol} added to ${wrap || !recipient.trim() ? "your wallet" : "the recipient’s wallet"}.`,
        );
        setAmount("");
      },
      wrap ? "Wrapping Sepolia ETH" : `Minting test ${symbol}`,
    );
  }

  return (
    <section
      className="panel settings-panel position-test-tokens"
      aria-labelledby="position-test-tokens"
    >
      <h2 id="position-test-tokens">Test tokens</h2>
      {!walletAddress ? (
        <>
          <p>
            Connect a wallet to mint test assets or wrap Sepolia ETH.
            Transactions require Sepolia ETH for gas.
          </p>
          <button
            type="button"
            className="button secondary"
            onClick={connect}
            disabled={busy}
          >
            Connect wallet
          </button>
        </>
      ) : (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            submit();
          }}
        >
          <div className="position-test-token-amount">
            <label>
              {wrap ? "Sepolia ETH to wrap" : "Amount to mint"}
              <input
                value={amount}
                onChange={(event) => {
                  setAmount(normalizeAmountInput(event.target.value));
                  setResult("");
                }}
                inputMode="decimal"
                autoComplete="off"
                placeholder="0"
                disabled={busy || (!wrap && !canMint)}
              />
            </label>
            <TokenSelect
              label="Select test token"
              value={symbol}
              options={config.tokens.map((asset) => asset.symbol)}
              network="Sepolia"
              disabled={busy}
              onChange={(value) => {
                if (value === symbol) return;
                setSymbol(value);
                setAmount("");
                setResult("");
                setPermission(undefined);
              }}
            />
          </div>
          {wrap ? (
            <p>Wrap Sepolia ETH 1:1 into test WETH for this deployment.</p>
          ) : canMint ? (
            <label>
              Recipient (optional)
              <input
                value={recipient}
                onChange={(event) => {
                  setRecipient(event.target.value);
                  setResult("");
                }}
                placeholder={walletAddress}
                autoComplete="off"
                disabled={busy}
              />
            </label>
          ) : (
            <p role="status">
              {!checked
                ? "Checking mint permissions…"
                : guardian
                  ? "Only the Sepolia test-token guardian can mint this asset. You can still select WETH to wrap Sepolia ETH."
                  : "Could not verify mint permissions."}
            </p>
          )}
          {!wrap && checked && !guardian && (
            <button
              type="button"
              className="text-button"
              disabled={busy}
              onClick={() => {
                setPermission(undefined);
                setPermissionAttempt((attempt) => attempt + 1);
              }}
            >
              Retry permission check
            </button>
          )}
          <button
            type="submit"
            className="button primary"
            disabled={!canSubmit}
          >
            {wrap ? "Wrap Sepolia ETH" : `Mint test ${symbol}`}
          </button>
          {result && <p role="status">{result}</p>}
        </form>
      )}
    </section>
  );
}

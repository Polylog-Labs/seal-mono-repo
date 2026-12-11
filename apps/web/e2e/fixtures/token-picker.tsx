import { createRoot } from "react-dom/client";
import { useState } from "react";
import type { TokenSymbol } from "../../src/types";
import { SwapAmountCards } from "../../src/components/SwapForm";
import "../../src/components/token-select.css";

/**
 * The swap ticket's token cards, holding three tokens of different values and none of the rest:
 * 0.5 WETH ($1,500), 25 USDC ($25) and 30 DAI ($30); no USDT, WBTC or wstETH.
 */
export async function mountTokenPicker() {
  for (const part of document.querySelectorAll<HTMLElement>(
    ".app-shell .topbar, .app-shell main",
  ))
    part.style.display = "none";
  const element = document.createElement("div");
  element.className = "swap-page-ticket";
  element.style.cssText =
    "max-width: 480px; margin: 24px auto; padding: 0 16px";
  document.body.append(element);
  const tokens: TokenSymbol[] = [
    "USDC",
    "USDT",
    "WETH",
    "DAI",
    "WBTC",
    "wstETH",
  ];
  function Page() {
    const [source, setSource] = useState<TokenSymbol>("USDC");
    const [destination, setDestination] = useState<TokenSymbol>("USDT");
    return (
      <SwapAmountCards
        network="Sepolia"
        source={source}
        destination={destination}
        sources={tokens}
        destinations={tokens.filter((t) => t !== source)}
        amount=""
        onAmount={() => {}}
        onSource={setSource}
        onDestination={setDestination}
        onReverse={() => {}}
        balances={{
          USDC: "25.0",
          USDT: "0.0",
          WETH: "0.5",
          DAI: "30.0",
          WBTC: "0.0",
          wstETH: "0.0",
        }}
        prices={{
          USDC: { usd: 1 },
          USDT: { usd: 1 },
          WETH: { usd: 3000 },
          DAI: { usd: 1 },
          WBTC: { usd: 60000 },
          wstETH: { usd: 3500 },
        }}
      />
    );
  }
  createRoot(element).render(<Page />);
}

import type { V3Quote } from "../quote";

/** Demo estimates deliberately lack the block and deployment fields of a live quote. */
export type SandboxSwapQuote =
  | (V3Quote & { source: "market" })
  | (Pick<
      V3Quote,
      | "chainId"
      | "tokenIn"
      | "tokenOut"
      | "amountIn"
      | "path"
      | "slippageBps"
      | "assetsOut"
      | "minAssetsOut"
      | "expiresAt"
      | "priceImpactBps"
    > & { source: "demo-estimate" });

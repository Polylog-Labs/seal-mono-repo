import type { TokenSymbol } from "../assets";
import type { MarginClose } from "@seal-pool/sdk/stark";
import type {
  MarginDeployment,
  MarginFunding,
  MarginToken,
} from "../../../shared/margin-markets";
import type {
  Adjustment,
  AdjustmentQuote,
  OpenQuote,
  PositionDetails,
} from "./quotes";

export interface Source {
  id: string;
  funding: MarginFunding;
  symbol: MarginToken | "ETH";
  mode?: "idle" | "aave";
  balance: bigint;
  sharesFor?: (margin: bigint) => bigint;
}

export type Position = PositionDetails & { deployment?: MarginDeployment };
export type Review =
  | {
      kind: "open";
      source: Source;
      shares?: bigint;
      quote: OpenQuote;
      closingBps: bigint;
    }
  | {
      kind: "close";
      position: Position;
      order: MarginClose;
      closingBps: bigint;
    };

export type EditReview = AdjustmentQuote & {
  kind: "edit";
  adjustment: Adjustment;
  position: Position;
  source?: Source;
  shares?: bigint;
};
export type MarginReview = Review | EditReview;

export interface Execution {
  hash?: string;
  /** Exact receipt amount of a wallet close, eligible for a separate deposit. */
  proceeds?: bigint;
}

export type DepositProceeds = (token: TokenSymbol, amount: string) => void;

import { createRoot } from "react-dom/client";
import sepolia from "../../test-support/fork-deployment.ts";
import {
  DepositFromExchange,
  ExchangeDepositAddress,
} from "../../src/components/DepositFromExchange";
import { validateConfig } from "../../src/config";

const query = new URLSearchParams(location.search);
const config = validateConfig(sepolia);
const mainnet = { ...config, chainId: 1, local: false, fork: undefined };
const position = config.walletDeployment!.positions.find(
  (p) => p.symbol === "USDC" && p.mode === "idle",
)!;
const root = createRoot(document.getElementById("root")!);
if (query.has("existing")) {
  const { accountAccessFixture } = await import("./account-access");
  const existing = {
    ...config,
    chainId: 1,
    rpcUrl: "https://position-rpc.example.test/",
    relayerUrl: undefined,
  };
  const account = await accountAccessFixture(existing);
  await account.enroll();
  root.render(
    <DepositFromExchange
      config={existing}
      vault={account.session()!.vault}
      position={
        config.walletDeployment!.positions.find(
          (p) => p.symbol === "USDC" && p.mode === "aave",
        )!
      }
    />,
  );
} else if (query.has("review")) {
  const { ActionReview } = await import("../../src/components/FundsReview");
  const { depositRiskNotices } = await import("../../src/deposit-risk");
  root.render(
    <ActionReview
      review={{
        title: "Review deposit",
        symbol: "USDC",
        amount: "20 USDC",
        network: "Ethereum",
        summaryTitle: "Deposit terms",
        details: [],
        terms: [],
        note: "",
        noticesBeforeConfirm: depositRiskNotices(mainnet, position),
        confirmLabel: "Confirm deposit",
      }}
      busy={false}
      confirm={() => {}}
    />,
  );
} else
  root.render(
    <ExchangeDepositAddress
      address="0x1234567890123456789012345678901234567890"
      config={query.has("mainnet") ? mainnet : config}
      position={position}
    />,
  );

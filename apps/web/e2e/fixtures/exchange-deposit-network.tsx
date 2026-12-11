import { createRoot } from "react-dom/client";
import sepolia from "../../test-support/fork-deployment.ts";
import {
  DepositFromExchange,
  ExchangeDepositAddress,
} from "../../src/components/DepositFromExchange";
import { validateConfig } from "../../src/config";

const config = validateConfig(sepolia);
const position = config.walletDeployment!.positions[0];
const root = createRoot(document.getElementById("root")!);
if (new URLSearchParams(location.search).has("existing")) {
  const { accountAccessFixture } = await import("./account-access");
  const mainnet = {
    ...config,
    chainId: 1,
    rpcUrl: "https://position-rpc.example.test/",
    relayerUrl: undefined,
  };
  const account = await accountAccessFixture(mainnet);
  await account.enroll();
  root.render(
    <DepositFromExchange
      config={mainnet}
      vault={account.session()!.vault}
      position={
        config.walletDeployment!.positions.find(
          (p) => p.symbol === "USDC" && p.mode === "aave",
        )!
      }
    />,
  );
} else
  root.render(
    <ExchangeDepositAddress
      address="0x1234567890123456789012345678901234567890"
      config={config}
      position={position}
    />,
  );

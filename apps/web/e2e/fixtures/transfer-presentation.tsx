import { createRoot } from "react-dom/client";
import { Modal } from "../../src/components/Modal";
import { TransactionSuccess } from "../../src/components/TransactionSuccess";
import { TransfersPage } from "../../src/components/transfers/TransfersPage";
import "../../src/styles.css";
import "../../src/transaction-layout.css";
import "../../src/account-polish.css";
import "../../src/shell.css";

const mode = new URLSearchParams(location.search).get("mode");
const paymentLink = new URLSearchParams(location.search).has("compact")
  ? `https://app.sealpool.app/#${mode}=Ew${"A".repeat(224)}`
  : `${location.origin}/?deployment=sepolia#${mode}=${"Aa9_-".repeat(900)}`;
const quote = (usd: number) => ({ usd, updatedAt: Date.now() });

const receipt = (
  <Modal
    title="Payment sent"
    compact
    className="account-dialog transaction-modal position-action-modal transfer-panel transaction-complete"
    close={() => {}}
  >
    <TransactionSuccess
      amount="10 USDC"
      amountLabel="Sent"
      description="Share the link with your recipient."
      // `file`: a payment no link carries, offered as its file instead.
      paymentLink={mode === "file" ? undefined : paymentLink}
      paymentFile={
        mode === "claim"
          ? undefined
          : {
              name: "seal-transfer-Payment-2026-12-04.sealpayment",
              text: JSON.stringify({ version: 1, payload: "0x01" }),
            }
      }
      autoCloseMs={0}
      close={() => {}}
    />
  </Modal>
);
const transfers = (
  <TransfersPage
    tokens={["USDC", "WETH", "WBTC", "DAI"]}
    balances={{ USDC: 1000, WETH: 0, WBTC: 0.1, DAI: 2000 }}
    balancesLoaded
    prices={{ USDC: quote(1), WBTC: quote(90_000) }}
    recipient={{ kind: "choices", options: ["Recipient"] }}
    transfers={[]}
    receive={null}
    onSend={() => {}}
  />
);

createRoot(document.getElementById("root")!).render(
  mode === "docked" ? (
    <>
      {transfers}
      {receipt}
    </>
  ) : mode ? (
    receipt
  ) : (
    transfers
  ),
);

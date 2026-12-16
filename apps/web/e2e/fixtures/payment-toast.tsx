import { createRoot } from "react-dom/client";
import { PaymentNotice } from "../../src/components/PaymentNotice";
import type { ArrivedPayment } from "../../src/payment-arrivals";
import "../../src/styles.css";
import "../../src/ui-polish.css";
import "../../src/shell.css";
import "../../src/mobile-improvements.css";

const query = new URLSearchParams(location.search);
if (query.has("dark")) document.documentElement.dataset.theme = "blue";
const payment = (symbol: "USDC" | "WETH", amount: string): ArrivedPayment => ({
  commitment: amount,
  symbol,
  amount,
  refundable: false,
  address: 0,
});
const payments = query.has("many")
  ? [payment("USDC", "25 USDC"), payment("WETH", "0.5 WETH")]
  : [payment("USDC", "1,000.000182 USDC")];

const root = createRoot(document.getElementById("root")!);
root.render(
  <main style={{ height: "200vh", transform: "translateY(24px)" }}>
    <PaymentNotice
      payments={payments}
      openActivity={() => {
        location.hash = "activity";
        root.unmount();
      }}
      dismiss={() => root.unmount()}
    />
  </main>,
);

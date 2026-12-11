import { createRoot } from "react-dom/client";
import { AccountNotification } from "../../src/components/AccountNotification";
import {
  paymentsDetail,
  paymentsTitle,
  type ArrivedPayment,
} from "../../src/payment-arrivals";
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

createRoot(document.getElementById("root")!).render(
  <AccountNotification
    message={paymentsTitle(payments)}
    detail={paymentsDetail(payments)}
    payments={payments}
    dismiss={() => {}}
  />,
);

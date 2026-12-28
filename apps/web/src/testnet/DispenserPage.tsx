import { ArrowDownToLine, ArrowUpRight, Gift } from "lucide-react";
import { useState } from "react";
import { t } from "../../../shared/i18n/core";
import { AppBrand } from "../components/AppBrand";
import { LanguageMenu } from "../components/LanguageMenu";
import { DonatePayment } from "./DonatePayment";
import { GetPayment } from "./GetPayment";
import "./dispenser.css";

export default function DispenserPage() {
  const [giving, select] = useState(false);
  return (
    <div className="test-payment-page">
      <header>
        <AppBrand
          navigate={() => location.assign("/?network=sepolia")}
          celebration={0}
        />
        <LanguageMenu />
        <a className="button secondary" href="/?network=sepolia">
          {t("Open wallet")} <ArrowUpRight size={17} />
        </a>
      </header>
      <main>
        <div className="test-payment-hero">
          <span className="test-payment-network">
            <img src="/tokens/weth.png" alt="" />
            {t("Sepolia testnet")}
          </span>
          <h1>{t("Test payments")}</h1>
          <p>
            {t(
              "Try SEAL with test USDC or USDT. These tokens have no real value.",
            )}
          </p>
          <img src="/illustrations/seal-transfer.webp" alt="" />
        </div>
        <div className="test-payment-card">
          <div className="test-payment-switch">
            <button aria-pressed={!giving} onClick={() => select(false)}>
              <ArrowDownToLine size={17} />
              {t("Receive")}
            </button>
            <button aria-pressed={giving} onClick={() => select(true)}>
              <Gift size={17} />
              {t("Donate")}
            </button>
          </div>
          {giving ? <DonatePayment /> : <GetPayment />}
        </div>
      </main>
    </div>
  );
}

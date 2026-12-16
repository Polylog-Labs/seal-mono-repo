import { useEffect, useState } from "react";
import { Send } from "lucide-react";
import { t } from "../../../shared/i18n/core";
import { useMacApp } from "../platform/use-mac-app";

/** An opt-in local compose action. Never send the code to a web share URL. */
export function TelegramPayment({ link }: { link: string }) {
  const mac = useMacApp();
  const [available, setAvailable] = useState(false);
  const [status, setStatus] = useState<"idle" | "opening" | "failed">("idle");
  const code = /^https:\/\/app\.sealpool\.app\/#payment=([A-Za-z0-9_-]+)$/.exec(
    link,
  )?.[1];
  useEffect(() => {
    if (import.meta.env.VITE_SHELL !== "app" || !mac || !code) return;
    let active = true;
    void import("../platform/native")
      .then((native) => native.telegramPayment(null))
      .then((installed) => {
        if (active) setAvailable(installed);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [mac, code]);

  if (!mac || !available || !code) return null;

  const share = async () => {
    if (import.meta.env.VITE_SHELL !== "app") return;
    setStatus("opening");
    try {
      const native = await import("../platform/native");
      setStatus((await native.telegramPayment(code)) ? "idle" : "failed");
    } catch {
      setStatus("failed");
    }
  };
  return (
    <>
      <button
        type="button"
        className="button secondary full-width"
        disabled={status === "opening"}
        onClick={() => void share()}
      >
        <Send size={16} aria-hidden="true" /> Telegram
      </button>
      {status === "failed" && (
        <p role="alert" className="form-error">
          {t("Couldn’t open Telegram. Copy the payment link instead.")}
        </p>
      )}
    </>
  );
}

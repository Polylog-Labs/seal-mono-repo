import { say, t } from "../../../shared/i18n/core";

/** A wallet is optional when committed notes can fund the order as-is. */
export function LimitHoldNote({
  text,
  connect,
}: {
  text: string;
  connect: () => void;
}) {
  return (
    <>
      {say(text)}{" "}
      <button type="button" className="text-button" onClick={connect}>
        {t("Connect wallet")}
      </button>
    </>
  );
}

import { Contract, formatEther, type Signer } from "ethers";
import { Info } from "lucide-react";
import { useEffect, useState } from "react";
import { SEAL_POOL } from "@seal-pool/sdk/stark";
import { t } from "../../../shared/i18n/core";
import "./account-sync-notice.css";

/** ETH the connected wallet refused when the pool paid it. Only that wallet can claim it. */
export function DeferredEth({
  signer,
  address,
  pool,
  busy,
  claim,
}: {
  signer: Signer;
  address: string;
  pool: string;
  busy: boolean;
  claim: () => void;
}) {
  const [owed, setOwed] = useState(0n);
  // Read again after each action, since a claim or a withdrawal changes it.
  useEffect(() => {
    if (busy) return;
    let current = true;
    void new Contract(pool, SEAL_POOL, signer.provider)
      .pending(address)
      .catch(() => 0n)
      .then((amount: bigint) => current && setOwed(amount));
    return () => {
      current = false;
    };
  }, [signer, address, pool, busy]);
  if (!owed) return null;
  return (
    <aside
      className="account-sync-notice account-sync-compact"
      role="status"
      aria-label={t("ETH to claim")}
    >
      <Info size={16} aria-hidden="true" />
      <span>
        {t(
          "The pool holds {amount} ETH that your connected wallet refused when it was paid.",
          { amount: formatEther(owed) },
        )}
      </span>
      <button
        type="button"
        className="text-button"
        disabled={busy}
        onClick={claim}
      >
        {t("Claim ETH")}
      </button>
    </aside>
  );
}

import { PendingContent } from "./PendingContent";
import { lazy, Suspense, useState, type ReactNode } from "react";
import { ChevronDown } from "lucide-react";
import { t } from "../../../shared/i18n/core";
const Benchmarks = lazy(() =>
  import("../ProofBenchmarks").then((module) => ({
    default: module.ProofBenchmarks,
  })),
);

/** Settings → Advanced: rarely needed controls, then the proof benchmark. */
export function AdvancedProofBenchmarks({
  disabled = false,
  children,
}: {
  disabled?: boolean;
  children?: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  return (
    <details
      className="panel settings-panel advanced-settings"
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary>
        {t("Advanced")} <ChevronDown size={18} />
      </summary>
      {open && (
        <div className="advanced-content">
          {children}
          <Suspense
            fallback={<PendingContent label={t("Loading proof benchmarks…")} />}
          >
            <Benchmarks disabled={disabled} />
          </Suspense>
        </div>
      )}
    </details>
  );
}

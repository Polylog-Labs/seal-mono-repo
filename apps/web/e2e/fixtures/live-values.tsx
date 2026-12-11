import { createRoot } from "react-dom/client";
import { BalanceCard } from "../../src/components/BalanceCard";
import type { ComponentProps } from "react";

// Mounted only by browser tests against Vite; never imported by the application.
export function mountLiveValues() {
  document.querySelector<HTMLElement>(".app-shell")!.style.display = "none";
  const container = document.createElement("div");
  container.id = "live-values-fixture";
  document.body.append(container);
  const root = createRoot(container);
  return (props: Partial<ComponentProps<typeof BalanceCard>>) =>
    root.render(
      <BalanceCard
        balance={12500}
        holdingsKey="confirmed-account"
        fetchedAt={Date.now()}
        status="Earning yield"
        fresh
        {...props}
      />,
    );
}

import { createRoot } from "react-dom/client";
import { AccountSyncNotice } from "../../src/components/AccountSyncNotice";
import { TransferSyncStatus } from "../../src/components/TransferSyncStatus";
import {
  SyncProgressStore,
  type SyncProgress,
  type TransferSyncSource,
} from "../../src/sync-progress";

export function mountTransferSync() {
  document.querySelector<HTMLElement>(".app-shell")!.style.display = "none";
  const element = document.createElement("div");
  document.body.append(element);
  const store = new SyncProgressStore();
  let retries = 0;
  createRoot(element).render(
    <TransferSyncStatus
      protocol={
        {
          syncProgress: store,
          config: { recoveryMode: "local" },
        } as TransferSyncSource
      }
      retry={() => {
        retries++;
      }}
    />,
  );
  return {
    show: (state: Partial<SyncProgress>) => store.update(state),
    retries: () => retries,
  };
}

export function mountAccountSyncNotice() {
  document.querySelector<HTMLElement>(".app-shell")!.style.display = "none";
  const element = document.createElement("div");
  element.style.padding = "24px";
  document.body.append(element);
  const root = createRoot(element);
  const syncProgress = new SyncProgressStore();
  let retries = 0;
  const show = (
    error = "",
    started = 1000,
    now = 1000,
    progress?: Partial<SyncProgress>,
  ) => {
    if (progress) syncProgress.update(progress);
    root.render(
      <>
        <h1>Overview</h1>
        <AccountSyncNotice
          error={error}
          started={started}
          now={now}
          hasSavedState
          syncProgress={progress ? syncProgress : undefined}
          retry={() => {
            retries++;
          }}
        />
        <section className="panel" aria-label="Saved account">
          <h2>Private balance</h2>
          <p>100 USDC</p>
        </section>
      </>,
    );
  };
  show();
  return { show, retries: () => retries };
}

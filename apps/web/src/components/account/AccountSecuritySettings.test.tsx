import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import type { Session } from "../../types";
import { AccountSecuritySettings } from "./AccountSecuritySettings";

// The browser's stores this row doesn't read.
vi.mock("../../account-auto-backup", async (original) => ({
  ...(await original<typeof import("../../account-auto-backup")>()),
  usePersistentStorage: () => true,
}));
vi.mock("../../saved-accounts", async (original) => ({
  ...(await original<typeof import("../../saved-accounts")>()),
  useSavedAccounts: () => ({ accounts: [] }),
}));
vi.mock("../../weak-device-password", () => ({
  useWeakDevicePassword: () => false,
}));
vi.mock("../../account-backup-status", async (original) => ({
  ...(await original<typeof import("../../account-backup-status")>()),
  useBackupState: () => ({ state: { kind: "none" } }),
}));
vi.mock("./AutoBackupSettings", () => ({ AutoBackupSettings: () => null }));
vi.mock("./PasskeyUnlock", async (original) => ({
  ...(await original<typeof import("./PasskeyUnlock")>()),
  PasskeySettingRow: () => null,
}));

const session = {
  address: "0x0000000000000000000000000000000000005ea1",
  vault: { access: {}, recoveryVerifiedAt: 1_900_000_000_000 },
} as unknown as Session;

const render = (findMissing?: () => Promise<unknown>) =>
  renderToStaticMarkup(
    <AccountSecuritySettings
      session={session}
      hasAccounts
      openPanel={() => {}}
      lock={() => {}}
      findMissing={findMissing}
    />,
  );

it("offers to read the pool and its payment messages again for a missing payment", () => {
  const html = render(async () => {});
  expect(html).toContain("Missing payments");
  expect(html).toContain(
    "If a payment sent to you hasn’t shown up, read the pool and its payment messages again from the start.",
  );
  expect(html).toContain("Look for missing payments");
  expect(render()).not.toContain("Look for missing payments");
});

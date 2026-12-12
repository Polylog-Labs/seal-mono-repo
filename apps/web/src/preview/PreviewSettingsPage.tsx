import type { ComponentProps } from "react";
import { AccountPreferences } from "../components/AccountSurfaces";
import { AdvancedProofBenchmarks } from "../components/AdvancedProofBenchmarks";
import { DevSettings } from "../components/DevSettings";
import { PriceSettings } from "../components/PriceSettings";
import { ProtocolFeesPanel } from "../components/ProtocolFeesPanel";
import { SettingsPage } from "../components/SettingsPage";
import { SandboxAbout } from "./PreviewSettings";
import type { Config } from "../types";

/** Load the settings sections together so lower cards never jump past a
 * temporary placeholder for a section above them. */
export function PreviewSettingsPage({
  config,
  preferences,
  sandbox,
  pool,
}: {
  config: Config;
  preferences: ComponentProps<typeof AccountPreferences>;
  sandbox: ComponentProps<typeof SandboxAbout>;
  /** Opens the Pool page. */
  pool: () => void;
}) {
  return (
    <SettingsPage>
      <AccountPreferences {...preferences} />
      <SandboxAbout {...sandbox} />
      <ProtocolFeesPanel config={config} onViewPool={pool} />
      <PriceSettings />
      <AdvancedProofBenchmarks />
      <DevSettings config={config} uiStates />
    </SettingsPage>
  );
}

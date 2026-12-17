import {
  Activity,
  ArrowLeftRight,
  Network,
  FileCheck,
  Fuel,
  History,
  House,
  Layers3,
  Settings2,
  Shield,
  ShieldCheck,
} from "lucide-react";
import { en } from "../../../shared/i18n/core";
export const navigation = [
  {
    page: "overview",
    label: en("Overview"),
    description: en("Balance and positions"),
    icon: House,
  },
  {
    page: "shield",
    label: en("Shield"),
    description: en("Deposit and withdraw"),
    icon: Shield,
  },
  {
    page: "swap",
    label: en("Swap"),
    description: en("Swaps and limit orders"),
    icon: ArrowLeftRight,
  },
  {
    page: "notes",
    label: en("Shielded transfers"),
    navLabel: en("Transfers"),
    mobileLabel: en("Transfers"),
    description: en("Send and receive privately"),
    icon: ShieldCheck,
  },
  {
    page: "activity",
    label: en("Activity"),
    description: en("Your history and the pool’s"),
    icon: History,
  },
  {
    page: "pool",
    label: en("Pool"),
    description: en("Vault balances and rates"),
    icon: Layers3,
  },
  {
    page: "settings",
    label: en("Settings"),
    description: en("Preferences"),
    icon: Settings2,
  },
  {
    page: "gas",
    label: en("Gas"),
    description: en("What actions cost now"),
    icon: Fuel,
  },
  {
    page: "aml",
    label: en("Proof of funds"),
    navLabel: en("Proof of funds", "navigation"),
    description: en("Source of funds report"),
    icon: FileCheck,
  },
  {
    page: "status",
    label: en("Status"),
    description: en("Service health"),
    icon: Activity,
  },
  {
    page: "relayers",
    label: en("Relayers"),
    description: en("Relay endpoints"),
    icon: Network,
  },
] as const;
export type Page = (typeof navigation)[number]["page"];

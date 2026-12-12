import { en } from "../../../shared/i18n/core";
import type { Destination } from "../components/WithdrawDestination";

/** Example wallets a sandbox withdrawal can go to. No real address is used. */
export const DEMO_WALLETS: readonly Destination[] = [
  {
    address: "0x5EA15EA15EA15EA15EA15EA15EA15EA15EA15EA1",
    label: en("Example wallet"),
  },
  {
    address: "0xC0FFEEC0FFEEC0FFEEC0FFEEC0FFEEC0FFEE5EA1",
    label: en("Example hardware wallet"),
  },
];

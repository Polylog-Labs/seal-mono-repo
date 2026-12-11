import type { Config } from "./types";

export const transferDeliveryEnabled = (config: Config) =>
  config.transferDelivery === "relayer" &&
  Boolean(config.relayerUrl) &&
  !config.preview;

import deployment from "./sepolia-config.json" with { type: "json" };
import { sealAppConfig } from "../src/seal-config";
import type { Config } from "../src/types";

export default sealAppConfig(deployment as unknown as Config);

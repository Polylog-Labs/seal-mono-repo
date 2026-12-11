import { checkProductionToolchain } from "../../lib/production-toolchain.ts";

const identity = await checkProductionToolchain();
console.log(`Production compiler policy verified (${identity.policySha256}).`);
